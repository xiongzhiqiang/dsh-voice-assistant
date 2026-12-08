#!/usr/bin/env node
/**
 * 任务状态回报 CLI（V2.5，需求变更）—— **专家半**的写入口。
 *
 * ## 为什么专家需要一个命令行，而不是调 HTTP
 *
 * 用户裁定「环境检测/安装由专家填写和更新状态」之后，立刻冒出一个实现问题：
 * **专家怎么把状态写回去**。候选是宿主已有的 `POST /tasks/<id>/status`，
 * 但它有三个现实的坑：
 *
 * | 坑 | 后果 |
 * |---|---|
 * | 端口不确定 | 宿主 `webServer` 的监听端口随配置/部署形态变化，专家无从得知 |
 * | 沙箱可能不放行 | 后台专家跑在受限环境里，对 `127.0.0.1` 的连接不保证成功 |
 * | 拿不到凭据 | 端点若要鉴权，还得把令牌塞进任务正文（明文暴露在会话记录里）|
 *
 * 而宿主**确定知道**两件事实：自己的 Node 可执行文件路径、任务库的绝对路径。
 * 于是最稳的通道是**直连同一个 SQLite 文件**：不需要端口、不需要网络、
 * 不需要凭据 —— 专家的工作目录、操作系统、网络策略都不影响它。
 *
 * ## 为什么它必须走**同一套判据**
 *
 * 这个 CLI 绝不去"自己判断状态合不合法"。它把参数交给
 * `lib/task-status.js` 的迁移表与 `lib/task-store.js` 的 `setStatus()`
 * —— 与宿主自己推进状态时**完全相同的那一条路**。这样两边的行为不可能
 * 漂移：迁移表收紧时，专家的上报会**同时**被收紧。
 *
 * ## 退出码是给专家看的（很重要）
 *
 * 专家是 LLM agent，它读的是**命令输出**。所以：
 * - 成功 → 退出码 0，stdout 一行人话（"任务 X 已更新为 Y"）；
 * - 失败 → **非零退出码** + stderr 说明原因（例如"状态迁移不合法"）。
 *
 * 若失败也退出 0，专家会以为报上去了继续干活，而用户界面上状态从没变过 ——
 * 这正是本项目最忌讳的静默失败。非零退出码让专家**能自己发现**没报成，
 * 从而把这件事说出来（"我环境准备好了，但状态没报上去"）。
 *
 * ## 用法
 *
 * ```
 * node --no-warnings lib/task-status-cli.mjs --db <tasks.db> \
 *      set --task <taskId> --status env_ok --note "torch 已就绪"
 * node --no-warnings lib/task-status-cli.mjs --db <tasks.db> show --task <taskId>
 * node --no-warnings lib/task-status-cli.mjs --db <tasks.db> list
 * ```
 *
 * `--db` 也可用环境变量 `DSH_VOICE_TASKS_DB` 给出（与宿主共用同一个变量名，
 * 排障时不必记两套）。
 */
import fs from "node:fs";
import { createTaskStore, defaultTaskDbFile } from "./task-store.js";
import { TASK_STATUS, TASK_STATUS_LABEL, isKnownStatus } from "./task-status.js";
import { isReportableEnvStatus, normalizeEnvSpec, runEnvPreparation } from "./env-check.js";
import { createExpertRegistry } from "./expert-registry.js";
import { defaultExpertDir } from "./expert-manager.js";

/** 出错了就退出 1（专家据此判定"没报上去"）。 */
function fail(message) {
	process.stderr.write(`task-status: ${message}\n`);
	process.exit(1);
}

/** 解析 `--key value` 形式的参数（也接受 `--key=value`）。 */
function parseArgs(argv) {
	const out = { action: "", options: {} };
	const rest = [];
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (token.startsWith("--")) {
			const body = token.slice(2);
			const eq = body.indexOf("=");
			if (eq >= 0) {
				out.options[body.slice(0, eq)] = body.slice(eq + 1);
				continue;
						}
			const next = argv[i + 1];
			// 布尔开关（`--json`）后面跟的不是值时不吞掉下一个参数。
			if (next !== undefined && !next.startsWith("--")) {
				out.options[body] = next;
				i += 1;
			} else {
				out.options[body] = "true";
			}
			continue;
		}
		rest.push(token);
	}
	out.action = rest[0] ?? "";
	return out;
}

/**
 * 打印一条任务的人话摘要（专家读它确认"我报的是哪一件"）。
 * @param task - 任务对象。
 * @returns 一行文本。
 */
function describeTask(task) {
	if (task === null || task === undefined) return "（任务不存在）";
	const code = Number(task.short ?? 0) > 0 ? `任务${task.short}` : task.id;
	const label = TASK_STATUS_LABEL[task.status] ?? task.status;
	return `${code}（id: ${task.id}）—— ${String(task.task ?? "").replace(/\n/g, " ").slice(0, 80)} → ${label}`;
}

const parsed = parseArgs(process.argv.slice(2));
const explicitDb = String(parsed.options.db ?? "").trim();
const dbFile = explicitDb !== "" ? explicitDb : defaultTaskDbFile();

/**
 * 显式指了路径却不存在 → **直接失败**，不新建空库。
 *
 * ## 为什么这条检查不能省（一次真实的静默失败模式）
 *
 * `createTaskStore` 会 `mkdirSync` 出目录并新建库（对首次运行是对的）。
 * 但专家是通过任务书里的路径调过来的 —— 如果那条路径因为转义/空格/盘符
 * 拼错了一个字符，就会**新建一个空的 `tasks.db`**，然后报告"更新成功"。
 * 而宿主读的是另一份文件：用户界面上的状态**永远不会变**，专家却以为
 * 自己报上去了、继续干活。全程没有任何一处报错。
 *
 * 显式路径必须是**已存在**的库：拼错就报错、退出码非零，专家立刻能发现。
 * 默认路径（专家没带 `--db` 时）仍允许新建 —— 那是"宿主没建过任务库"的
 * 正常情形，此时新建空库是合理兜底。
 */
if (explicitDb !== "" && !fs.existsSync(dbFile)) {
	fail(
		[
			`任务库文件不存在：${dbFile}`,
			"（路径拼错时会走到这里，而不是悄悄新建一个空库 —— 那样宿主永远读不到你的汇报）",
		].join("\n"),
	);
}

let store;
try {
	store = createTaskStore({ file: dbFile });
} catch (error) {
	fail(`打不开任务库 ${dbFile} —— ${String(error?.message ?? error)}`);
}

/**
 * `set`：把一个任务的**环境/运行**状态推进到指定值。
 *
 * ## 为什么只放行专家真正该报的那几个状态
 *
 * 专家该报的是"我这边环境的状况"与"我开始动手了"（`env_ok` / `env_failed`
 * / `running`）。**不该由它报**的：
 * - `announced`（结果播报完成）—— 那是客户端念完之后的事，专家不知道用户听没听；
 * - `user_confirmed`（**终态**）—— 只有用户点头才能到，专家报它等于替用户确认；
 * - `run_done` / `run_failed` —— 宿主会按"有没有抓到产出"自己写（专家口头说
 *   "我干完了"不算数：它可能只说了半句就停了，而"产出为空"正是失败判据）。
 *
 * 放行 `running` 而不是禁止，是因为需求 4 要的状态序列里"正在运行"紧跟在
 * 环境通过之后，由专家报告最准确（宿主只能知道"投递成功"，那早于真正开跑）。
 */
function runSet() {
	const taskId = String(parsed.options.task ?? "").trim();
	const status = String(parsed.options.status ?? "").trim();
	if (taskId === "") fail("缺少 --task（要更新哪个任务）");
	if (status === "") fail("缺少 --status（要更新成什么状态）");
	if (!isKnownStatus(status)) fail(`未知状态 ${status}（可用：${Object.values(TASK_STATUS).join(" / ")}）`);

	// 判据来自 `env-check.js` 的 `isReportableEnvStatus`，**不在这里另写一份
	// 黑名单** —— 两份判据必然漂移，而漂移的方向是"专家偷偷获得了越权能力"
	// 或"该报的报不上"，两种都不会报错。
	//
	// 白名单比黑名单严格，这里正需要严格：`env_checking` 是宿主派单时落的
	// **初始态**，专家报它等于把"我刚接手"谎报成"我在检测"。
	if (isReportableEnvStatus(status) !== true) {
		fail(`状态 ${status} 不由专家上报（它由宿主或用户在相应环节自行推进）`);
	}

	const patch = {};
	const note = String(parsed.options.note ?? "").trim();
	if (note !== "") patch.detail = note;
	const moved = store.setStatus(taskId, status, patch);
	if (moved.ok !== true) {
		// 如实报错：迁移不合法、任务不存在、并发冲突都要让专家看得见。
		fail(`更新失败（${moved.reason ?? "unknown"}）—— ${moved.task ? describeTask(moved.task) : taskId}`);
	}
	// 幂等（状态本来就一样）也是成功：专家重复报不该被当成错误。
	const verb = moved.changed === true ? "已更新为" : "已经是";
	process.stdout.write(`${describeTask(moved.task)}（${verb}${TASK_STATUS_LABEL[status] ?? status}）\n`);
	process.exit(0);
}

/** `show`：读任务当前状态（专家确认自己报对了没有）。 */
function runShow() {
	const taskId = String(parsed.options.task ?? "").trim();
	if (taskId === "") fail("缺少 --task");
	const task = store.getTask(taskId);
	if (task === null) fail(`任务不存在：${taskId}`);
	const timeline = store.timeline(taskId);
	process.stdout.write(`${describeTask(task)}\n`);
	// 流水也打出来：专家据此判断"是不是我漏报了某一步"（最常见的自检需求）。
	for (const event of timeline) {
		process.stdout.write(`  ${event.at} ${event.from ?? "-"} → ${event.to}${event.detail !== "" ? `  ${event.detail}` : ""}\n`);
	}
	process.exit(0);
}

/** `list`：列在途任务（专家判断"我该报的是哪一件"）。 */
function runList() {
	const rows = store.listTasks({ limit: 50 });
	if (rows.length === 0) {
		process.stdout.write("当前没有在途任务。\n");
		process.exit(0);
	}
	for (const task of rows) process.stdout.write(`${describeTask(task)}\n`);
	process.exit(0);
}

/**
 * `prepare`：**真跑**一遍环境准备（检测 → 装 → 复检），并如实回报状态。
 *
 * ## 为什么这个动作必须存在（不是"顺手多做一步"）
 *
 * 用户裁定「环境检测/安装由专家填写和更新状态」之后，专家（一个 LLM agent）
 * 手上只有任务书里的**两条命令文本**。它可以：
 * - 照着自己跑 `check`、看到非零就装、装完**忘了复检**；
 * - 或者装了以后看到 install 退出码 0 就认为环境好了，直接报 `env_ok`。
 *
 * 这两条都是**静默**的：状态报上去了、看起来正常，但环境其实没好（"装到了
 * 另一个 Python"是最常见的真实情形）。于是任务带着坏环境开跑，用户最后
 * 听到的是"任务出错了"——而真正原因在环境那一步，早已无从追溯。
 *
 * `lib/env-check.js` 的 `runEnvPreparation` 把这条纪律写成了代码
 * （复检是唯一判据，`install` 的退出码不作数）。但**判据写得再好，没有人
 * 执行它等于零**。这个动作就是把那份判据接到专家真正会敲的那条命令上：
 * 专家只需要敲一句 `prepare`，流程与判据都由宿主侧代码保证。
 *
 * ## 为什么它同时把状态写进库
 *
 * 检测完顺便落状态，专家就不必"判完再敲一条 set"（两步之间它可能漏第二步，
 * 而漏掉的表现正是用户界面上进度不动）。检测结论 ↔ 状态写入在这里是**一次
 * 原子动作**：报告"环境就绪"的同时，状态必然已经是 `env_ok`。
 *
 * 以 `--check-only` 调用时可以只检测不写库（专家想先看看环境如何）。
 */
async function runPrepare() {
	const taskId = String(parsed.options.task ?? "").trim();
	if (taskId === "") fail("缺少 --task（要准备哪个任务的环境）");
	const task = store.getTask(taskId);
	if (task === null) fail(`任务不存在：${taskId}`);

	// 专家 id 从**任务行**取，而不是让调用方再传一次：任务行是唯一真相源，
	// 让调用方传就有了两个来源，传错时表现是"读了另一位专家的声明"。
	const expertId = String(task.workerId ?? "").trim();
	const spec = envSpecOfExpert(expertId);

	const result = await runEnvPreparation(spec, { logger: null });
	const verdictText = result.declared !== true
		? "这位专家没有声明环境要求（视为就绪）"
		: result.ok
			? "环境检测通过"
			: `环境未就绪（${result.verdict.reason}${result.verdict.detail !== "" ? `：${result.verdict.detail}` : ""}）`;

	// `--check-only`：只报告结论，不动台账（专家想先看一眼）。
	if (parsed.options["check-only"] === "true") {
		process.stdout.write(`${describeTask(task)}\n${verdictText}\n`);
		if (result.ok !== true) fail("环境未就绪（--check-only：未写入状态）");
		process.exit(0);
	}

	// 写状态：**用检测结论决定写哪个值**，不由调用方指定 —— 调用方指定就
	// 等于把"环境到底行不行"重新交回给可能漏判的那一方。
	const target = result.ok === true ? TASK_STATUS.ENV_OK : TASK_STATUS.ENV_FAILED;
	const patch = { detail: result.ok === true ? "环境检测通过（prepare）" : `环境未就绪（${result.verdict.reason}）` };
	const moved = store.setStatus(taskId, target, patch);
	if (moved.ok !== true) {
		// 状态写不进去（例如任务已经被推进到 running）不算环境准备的失败，
		// 但必须如实说出来 —— 用户界面上的进度会因此不动。
		fail(`${verdictText}；但状态未能写入（${moved.reason ?? "unknown"}）`);
	}
	const verb = moved.changed === true ? "已更新为" : "已经是";
	process.stdout.write(`${describeTask(moved.task)}（${verb}${TASK_STATUS_LABEL[target] ?? target}）\n${verdictText}\n`);
	if (result.ok !== true) process.exit(1);
	process.exit(0);
}

/** 从专家目录读某位专家的 `env` 声明并归一化（读不到 = 没声明）。 */
function envSpecOfExpert(expertId) {
	if (expertId === "") return normalizeEnvSpec(null);
	const dir = String(parsed.options["experts-dir"] ?? "").trim() || defaultExpertDir();
	try {
		const found = createExpertRegistry(dir).list().experts.find((item) => String(item.id) === expertId);
		return normalizeEnvSpec(found?.env);
	} catch {
		// 读不到目录不是错误（自定义部署、专家是内置的都可能）—— 当作没声明，
		// 与"没写 env 段"同义。硬报错会让 prepare 在正常部署上不可用。
		return normalizeEnvSpec(null);
	}
}

try {
	if (parsed.action === "set") runSet();
	else if (parsed.action === "show") runShow();
	else if (parsed.action === "list") runList();
	else if (parsed.action === "prepare") await runPrepare();
	else {
		fail(
			[
				"用法：",
				"  task-status-cli.mjs [--db <tasks.db>] set  --task <id> --status <状态> [--note <说明>]",
				"  task-status-cli.mjs [--db <tasks.db>] show --task <id>",
				"  task-status-cli.mjs [--db <tasks.db>] list",
				"  task-status-cli.mjs [--db <tasks.db>] [--experts-dir <目录>] prepare --task <id> [--check-only]",
			].join("\n"),
		);
	}
} finally {
	// 关库要真的执行：SQLite 的 WAL 需要一次干净收尾，异常路径不关会让
	// 下一次打开多做一次恢复（专家侧每次都是新进程，这个开销是经常性的）。
	try {
		store.close();
	} catch {
		// 已关闭。
	}
}
