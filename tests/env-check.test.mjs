/**
 * 环境准备回归（V2.5，需求变更后：**环境检测/安装归专家**）。
 *
 * ## 这份测试在归属变更后要守什么
 *
 * 旧版这一组守的是"宿主派单闸"：缓存 TTL、`probe()` 命中、`peek()` 无副作用。
 * 那些概念随宿主闸一起删掉了（`createEnvChecker` 已不存在）——
 * 检测现在由专家按需触发，缓存要么永不命中（进程每次退出）、要么让专家
 * 拿到**过期结论**（它刚装完东西，缓存还说没装），两种情况都比"每次都真跑"更坏。
 *
 * 现在要守的是四件事，每一件的失效都是**静默**的：
 *
 * | 守什么 | 失效后长什么样（都不报错） |
 * |---|---|---|
 * | 「没写 env」= 视为通过，**不是**检测失败 | 所有没声明 env 的专家都被判环境不过、任务全卡在 `env_failed` |
 * | 三类失败分开（超时/信号/退出码） | 原因串成同一句，用户不知道该看日志还是该装依赖 |
 * | 装完**必须复检**，复检才是唯一判据 | 装到别的 Python 也算成功，任务带着坏环境开跑 |
 * | 回报命令的拼法（含 `--no-warnings` 与路径引号） | 专家照着敲报错，**而这一格只有真机才暴露** |
 *
 * 所有用例都用**替身执行器**，不跑真实进程：真跑 `python -c "import pysam"`
 * 会让测试依赖本机装了什么，那测的是环境而不是代码。
 * （真机自证另有 `tools/probe-env-check.mjs`。）
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
	ENV_TIMEOUT_DEFAULT_MS,
	ENV_TIMEOUT_MAX_MS,
	ENV_TIMEOUT_MIN_MS,
	classifyProbe,
	composeEnvBriefing,
	describeEnvDeclarations,
	envReporterCommand,
	isReportableEnvStatus,
	normalizeEnvSpec,
	renderEnvSpeech,
	runEnvPreparation,
} from "../lib/env-check.js";
import { TASK_STATUS } from "../lib/task-status.js";

/**
 * 造一个替身执行器。
 *
 * ## 为什么按命令内容路由，而不是「第 N 次调用返回第 N 个结果」
 *
 * 准备流程会依次跑 `check`（可能失败）→ `install` → `check`（复检），
 * 其中**两次 check 的期望结果不同**。按调用序号喂结果会让用例读起来像在
 * 数数，且改流程时全得重算。按命令内容分派就与流程解耦了。
 *
 * @param table - 键是命令，值是结果对象或返回结果的函数。
 * @returns 执行器与调用记录。
 */
function fakeExec(table) {
	const calls = [];
	const exec = async (cmd, options) => {
		calls.push({ cmd, timeoutMs: options?.timeoutMs });
		const entry = table[cmd];
		if (entry === undefined) return { code: 1, signal: null, timedOut: false, stdout: "", stderr: "command not found" };
		return typeof entry === "function" ? entry() : entry;
	};
	return { exec, calls };
}

/** 常用结果构造。 */
const OK = { code: 0, signal: null, timedOut: false, stdout: "ok", stderr: "" };
const FAIL = { code: 1, signal: null, timedOut: false, stdout: "", stderr: "ModuleNotFoundError: No module named 'pysam'" };
const HANG = { code: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
const KILLED = { code: null, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" };

// ─────────────────────────── normalizeEnvSpec（纯函数） ───────────────────────────

test("环境声明：没写 env 段就等于不需要准备（declared 为假，而不是报错）", () => {
	for (const raw of [undefined, null, "", 42, [], "echo ok"]) {
		const spec = normalizeEnvSpec(raw);
		assert.equal(spec.declared, false, `${JSON.stringify(raw)} 应当等同未声明`);
		assert.equal(spec.check, "");
	}
});

test("环境声明：写了 check 才算声明；install 缺失合法", () => {
	const spec = normalizeEnvSpec({ check: "  python -c 'import pysam'  ", timeoutMs: 8000 });
	assert.equal(spec.declared, true);
	assert.equal(spec.check, "python -c 'import pysam'", "命令要去掉首尾空白");
	assert.equal(spec.install, "", "没写 install 就是没写，不该编一个出来");
	assert.equal(spec.timeoutMs, 8000);
});

test("环境声明：install 支持数组（多步安装按顺序串起来）", () => {
	const spec = normalizeEnvSpec({ check: "python -c 'import pysam'", install: ["apt-get install -y zlib1g-dev", "  ", "pip install pysam"] });
	assert.equal(spec.declared, true);
	assert.equal(spec.install, "apt-get install -y zlib1g-dev && pip install pysam", "空步骤要被剔掉");
});

test("环境声明：超时值被夹到合法区间（防写成 1 毫秒或 1 天）", () => {
	assert.equal(normalizeEnvSpec({ check: "x", timeoutMs: 1 }).timeoutMs, ENV_TIMEOUT_MIN_MS, "下界");
	assert.equal(normalizeEnvSpec({ check: "x", timeoutMs: 99_999_999 }).timeoutMs, ENV_TIMEOUT_MAX_MS, "上界");
	assert.equal(normalizeEnvSpec({ check: "x", timeoutMs: -5 }).timeoutMs, ENV_TIMEOUT_DEFAULT_MS, "非法值用缺省");
	assert.equal(normalizeEnvSpec({ check: "x" }).timeoutMs, ENV_TIMEOUT_DEFAULT_MS);
});

test("环境声明：装依赖的时限独立于检测时限，未写时继承检测时限", () => {
	// 安装通常比检测慢（要下包），所以允许单独给一个更大的值；
	// 没给就用检测的那个 —— 而不是悄悄回落到缺省（那会让用户设的 30 秒失效）。
	const spec = normalizeEnvSpec({ check: "x", timeoutMs: 30000 });
	assert.equal(spec.installTimeoutMs, 30000, "没写 installTimeoutMs 就继承 timeoutMs");
	const explicit = normalizeEnvSpec({ check: "x", timeoutMs: 30000, installTimeoutMs: 60000 });
	assert.equal(explicit.installTimeoutMs, 60000);
});

// ─────────────────────────── classifyProbe（纯函数，三层失败） ───────────────────────────

test("判据：退出码 0 才通过，且 detail 不夹带输出（成功不需要理由）", () => {
	const verdict = classifyProbe(OK);
	assert.equal(verdict.ok, true);
	assert.equal(verdict.reason, "ok");
	assert.equal(verdict.detail, "");
});

test("判据：退出码非零判 exit-code，并把 stderr 带上（用户要知道缺什么）", () => {
	const verdict = classifyProbe(FAIL);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.reason, "exit-code", "这类失败是装依赖能解决的");
	assert.ok(verdict.detail.includes("pysam"), "stderr 要带出来，否则用户不知道缺什么");
});

test("判据：超时判 timeout，且**优先于**信号判定", () => {
	// 两者同时出现时「超时」才是对用户有意义的那个原因：
	// exec 超时本来就用信号杀进程，顺序反了会把原因说成"被信号终止"，
	// 于是用户的下一步从"看日志"变成"查 OOM/权限"—— 完全错的方向。
	const verdict = classifyProbe(HANG);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.reason, "timeout");
});

test("判据：被信号杀且未超时判 signal（与退出码非零分开，处置不同）", () => {
	const verdict = classifyProbe(KILLED);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.reason, "signal");
	assert.ok(verdict.detail.includes("SIGKILL"));
});

test("判据：拿不到结果对象也算不通过（不能崩，也不能悄悄放行）", () => {
	for (const bad of [null, undefined, 42, "boom"]) {
		const verdict = classifyProbe(bad);
		assert.equal(verdict.ok, false, `${String(bad)} 必须判不通过`);
		assert.equal(verdict.reason, "no-result");
	}
});

test("判据：code 为 null 且没超时没信号时仍算不通过（这不是退出码 0）", () => {
	// 最容易写成假绿的一格：若用宽松相等或 `!code` 判据，
	// 会把"进程根本没正常退出"当成通过。
	const verdict = classifyProbe({ code: null, signal: null, timedOut: false, stdout: "", stderr: "" });
	assert.equal(verdict.ok, false, "code 为 null 绝不能被当成 0");
});

// ─────────────────────────── 准备流程（替身执行器） ───────────────────────────

test("准备：没声明 env 直接视为通过，且一次命令都不跑", async () => {
	const { exec, calls } = fakeExec({});
	const result = await runEnvPreparation(normalizeEnvSpec(undefined), { exec });
	assert.equal(result.ok, true);
	assert.equal(result.declared, false, "declared 必须为假 —— 与检测失败区分开");
	assert.equal(result.triedInstall, false);
	assert.equal(calls.length, 0, "没声明就不该跑任何命令");
});

test("准备：check 通过则 ok，且只跑一次命令", async () => {
	const { exec, calls } = fakeExec({ "probe-ok": OK });
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-ok" }), { exec });
	assert.equal(result.ok, true);
	assert.equal(result.triedInstall, false, "通过就不该碰 install");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].cmd, "probe-ok");
});

test("准备：check 失败且有 install 时装完**重新检测**，以复检结果为准", async () => {
	let checkCount = 0;
	const { exec, calls } = fakeExec({
		"probe-check": () => {
			checkCount += 1;
			return checkCount === 1 ? FAIL : OK;
		},
		"probe-install": OK,
	});
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-check", install: "probe-install" }), { exec });
	assert.equal(result.ok, true, "装完复检通过就该算通过");
	assert.equal(result.triedInstall, true);
	assert.deepEqual(calls.map((c) => c.cmd), ["probe-check", "probe-install", "probe-check"], "顺序必须是检测、安装、复检");
});

test("准备：install 自己失败也要复检（不假设装失败就一定没好）", async () => {
	// "包已存在"之类的无害报错会让 install 非零退出，而复检其实已经通过。
	// 若拿 install 的退出码当判据，这种情况会被误判成"环境装不上"。
	let first = true;
	const { exec } = fakeExec({
		"probe-check": () => {
			const r = first ? FAIL : OK;
			first = false;
			return r;
		},
		"probe-install": FAIL,
	});
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-check", install: "probe-install" }), { exec });
	assert.equal(result.ok, true, "复检才是权威 —— install 的退出码不是");
});

test("准备：install 成功但复检仍不过 → 不通过（装到别的 Python 就是这种）", async () => {
	// 这条与上一条互为对照，一起把"复检是唯一判据"钉死：
	// 只看 install 退出码的实现会在这条上假绿。
	const { exec, calls } = fakeExec({ "probe-check": FAIL, "probe-install": OK });
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-check", install: "probe-install" }), { exec });
	assert.equal(result.ok, false, "install 说成功不等于环境可用");
	assert.equal(result.triedInstall, true);
	assert.equal(result.verdict.reason, "exit-code");
	assert.equal(calls.filter((c) => c.cmd === "probe-check").length, 2, "复检必须真的跑过");
});

test("准备：check 与 install 都失败则不通过，triedInstall 为真（文案要说装不上）", async () => {
	const { exec } = fakeExec({ "probe-check": FAIL, "probe-install": FAIL });
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-check", install: "probe-install" }), { exec });
	assert.equal(result.ok, false);
	assert.equal(result.triedInstall, true);
	assert.equal(result.verdict.reason, "exit-code");
});

test("准备：没写 install 时失败不尝试安装（不能替用户装东西）", async () => {
	const { exec, calls } = fakeExec({ "probe-check": FAIL });
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-check" }), { exec });
	assert.equal(result.ok, false);
	assert.equal(result.triedInstall, false);
	assert.equal(calls.length, 1, "只该跑检测那条");
});

test("准备：执行器抛错被兜成不通过，不让准备流程把任务链路带崩", async () => {
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe" }), {
		exec: async () => {
			throw new Error("spawn EPERM");
		},
	});
	assert.equal(result.ok, false, "抛错不能变成通过");
	assert.equal(result.verdict.reason, "exit-code", "当作命令失败处理");
	assert.ok(result.verdict.detail.includes("EPERM"), "抛错原因要带出来");
});

test("准备：未通过时留一条可见日志（排障时要能看见它试过什么）", async () => {
	// 静默失效是本项目最忌讳的：环境准备失败若连日志都没有，
	// 用户听到"环境没装成"之后，排障时无从下手。
	const warnings = [];
	const result = await runEnvPreparation(normalizeEnvSpec({ check: "probe-check", install: "probe-install" }), {
		exec: fakeExec({ "probe-check": FAIL, "probe-install": FAIL }).exec,
		logger: { info: () => {}, warn: (message) => warnings.push(String(message)) },
	});
	assert.equal(result.ok, false);
	assert.equal(warnings.length > 0, true, "未通过必须留下结论");
	assert.ok(warnings.join("\n").includes("exit-code"), "日志要带判据的原因");
});

// ─────────────────────────── 回报命令拼法 ───────────────────────────

test("回报命令：未给 cli 路径返回空串（调用方据此如实说明，而不是编一条命令）", () => {
	assert.equal(envReporterCommand({}), "");
	assert.equal(envReporterCommand({ nodePath: "node", cliPath: "   " }), "");
});

test("回报命令：带 --no-warnings（专家不该被 ExperimentalWarning 误以为自己失败了）", () => {
	const command = envReporterCommand({ nodePath: "node", cliPath: "/p/lib/task-status-cli.mjs", dbFile: "/p/.data/tasks.db" });
	assert.ok(command.includes("--no-warnings"), "缺了它，专家会看到一条警告并开始无谓排查");
	assert.equal(command, "node --no-warnings /p/lib/task-status-cli.mjs --db /p/.data/tasks.db");
});

test("回报命令：路径含空格必须加引号（真机现实：Program Files / 用户名带空格）", () => {
	// 这一格只有真机才暴露：不加引号时 shell 会把路径断成两截，
	// 专家敲下去报的是"找不到文件"，而任务书看起来完全正常。
	const command = envReporterCommand({
		nodePath: "C:\\Program Files\\nodejs\\node.exe",
		cliPath: "C:\\Users\\张 三\\plugins\\task-status-cli.mjs",
		dbFile: "/p/.data/tasks.db",
	});
	assert.ok(command.startsWith('"C:\\Program Files\\nodejs\\node.exe"'), "带空格的 node 路径要引起来");
	assert.ok(command.includes('"C:\\Users\\张 三\\plugins\\task-status-cli.mjs"'), "带空格的 cli 路径要引起来");
	assert.ok(command.includes("--db /p/.data/tasks.db"), "无空格的路径不必加引号（加了也能跑，但读起来吵）");
});

test("回报命令：没给库文件时不带 --db（让专家侧回落到环境变量/缺省）", () => {
	const command = envReporterCommand({ nodePath: "node", cliPath: "/p/lib/task-status-cli.mjs", dbFile: "" });
	assert.equal(command, "node --no-warnings /p/lib/task-status-cli.mjs");
	assert.equal(command.includes("--db"), false);
});

test("回报命令：带上专家目录（prepare 要用它读声明；猜默认路径在自定义部署上会读不到）", () => {
	const withDir = envReporterCommand({ nodePath: "node", cliPath: "/p/cli.mjs", dbFile: "/p/t.db", expertsDir: "/custom/experts" });
	assert.ok(withDir.includes("--experts-dir /custom/experts"), "自定义目录必须传下去");
	// 没配 expertDirs 时不传：让 CLI 侧回退默认路径，而不是传一个空串
	//（空串会被 CLI 当成"目录就是空"）。
	const without = envReporterCommand({ nodePath: "node", cliPath: "/p/cli.mjs", dbFile: "/p/t.db" });
	assert.equal(without.includes("--experts-dir"), false);
});

// ─────────────────────────── 环境任务书 ───────────────────────────

test("任务书：没声明 env 返回空串（调用方据此跳过注入，不往提示词里塞空段）", () => {
	assert.equal(composeEnvBriefing({ taskId: "t-1", spec: normalizeEnvSpec(null), cliCommand: "node x" }), "");
	// 缺 spec 也一样 —— 不能因为"调用方忘了传"就塞一段空壳任务书给专家。
	assert.equal(composeEnvBriefing({ taskId: "t-1", cliCommand: "node x" }), "");
});

test("任务书：缺任务 id 返回空串（回报命令必须指向一个确定的任务）", () => {
	const spec = normalizeEnvSpec({ check: "probe" });
	assert.equal(composeEnvBriefing({ taskId: "  ", spec, cliCommand: "node x" }), "");
});

test("任务书：写清检测/安装命令与短码（专家要知道给谁回报）", () => {
	const spec = normalizeEnvSpec({ check: "python -c 'import pysam'", install: "pip install pysam" });
	const text = composeEnvBriefing({ taskId: "t-9f2k-3-a", short: 7, label: "小因", spec, cliCommand: "node --no-warnings cli.mjs --db x.db" });
	assert.ok(text.includes("python -c 'import pysam'"), "检测命令要给出");
	assert.ok(text.includes("pip install pysam"), "安装命令要给出");
	assert.ok(text.includes("任务7"), "短码要出现在任务书里 —— 否则专家不知道台账里是哪一件");
	assert.ok(text.includes("t-9f2k-3-a"), "机器 id 也要给出（回报命令要用它）");
});

test("任务书：让专家敲 prepare（把检测→装→复检与状态写入绑成一次动作）", () => {
	// 这条是「复检是唯一判据」在生产侧的**唯一落点**：专家的两条命令文本
	// 无法强制它复检，`prepare` 才能（判据写在代码里，不由专家判断）。
	// 若这条断言失效（任务书改回让专家手敲 set），坏环境会被静默报成就绪。
	const spec = normalizeEnvSpec({ check: "probe" });
	const text = composeEnvBriefing({ taskId: "t-1", short: 3, spec, cliCommand: "node cli.mjs --db x.db" });
	assert.ok(text.includes("prepare --task t-1"), "要给出 prepare 命令");
	assert.ok(text.includes("--check-only"), "要说明只看不写的用法（专家需要它做自检）");
	assert.ok(text.includes("复检"), "要写明复检 —— 这是整条流程的判据");
	assert.ok(text.includes("install") && text.includes("不作数"), "要明说 install 的退出码不作数");
});

test("任务书：回报命令的三种状态都写出来（漏一个专家就会漏报那一步）", () => {
	const spec = normalizeEnvSpec({ check: "probe" });
	const text = composeEnvBriefing({ taskId: "t-1", short: 3, spec, cliCommand: "node cli.mjs --db x.db" });
	assert.ok(text.includes("--status running"), "开始干活要报 running —— 漏了它用户会一直看到「正在准备环境」");
	// 明确要求"报完再动手"，否则状态报得晚，用户问进度得到的是过期答案。
	assert.ok(text.includes("必须回报"), "要把回报写成硬要求");
	// `env_ok` / `env_failed` 不再由专家手选（prepare 按结论自己写），
	// 但任务书里仍要出现这两个词，专家才知道状态会落到哪。
	assert.ok(text.includes("env_ok") || text.includes("环境就绪"), "要让专家知道通过态是什么");
});

test("任务书：拿不到回报命令时如实说明，不编一条可能不对的命令给专家敲", () => {
	const spec = normalizeEnvSpec({ check: "probe" });
	const text = composeEnvBriefing({ taskId: "t-1", short: 2, spec, cliCommand: "" });
	assert.ok(text.includes("env_ok"), "仍要说明目标状态");
	assert.equal(text.includes("```"), false, "没有命令就不该给一个空的代码块");
	assert.ok(text.includes("t-1"), "至少要把 id 说清");
});

test("任务书：没写短码时不硬塞一个（退回只报 id）", () => {
	const spec = normalizeEnvSpec({ check: "probe" });
	const text = composeEnvBriefing({ taskId: "t-1", spec, cliCommand: "node cli.mjs" });
	assert.equal(text.includes("任务0"), false, "短码非法时不能渲染出「任务0」");
	assert.ok(text.includes("id: t-1"));
});

// ─────────────────────────── 自省与白名单 ───────────────────────────

test("自省：报出哪些专家声明了 env、各自要准备什么（health 要能看）", () => {
	const state = describeEnvDeclarations([
		{ id: "coder", label: "阿码" },
		{ id: "genetic", label: "小因", env: { check: "python -c 'import pysam'", install: "pip install pysam", timeoutMs: 20000 } },
	]);
	assert.equal(state.mode, "expert", "显式标记归属，排障时不用猜");
	assert.equal(state.experts.length, 1, "没声明 env 的专家不进清单");
	assert.equal(state.experts[0].id, "genetic");
	assert.equal(state.experts[0].label, "小因");
	assert.equal(state.experts[0].check, "python -c 'import pysam'");
	assert.equal(state.experts[0].install, "pip install pysam");
	assert.equal(state.experts[0].timeoutMs, 20000);
});

test("自省：坏输入不崩（workers 缺失 / 不是数组一律当空）", () => {
	for (const bad of [undefined, null, 42, "coder", {}]) {
		const state = describeEnvDeclarations(bad);
		assert.equal(state.mode, "expert");
		assert.deepEqual(state.experts, []);
	}
});

test("白名单：专家只能报 env_ok / env_failed / running（host-only 状态不由专家上报）", () => {
	assert.equal(isReportableEnvStatus(TASK_STATUS.ENV_OK), true);
	assert.equal(isReportableEnvStatus(TASK_STATUS.ENV_FAILED), true);
	assert.equal(isReportableEnvStatus(TASK_STATUS.RUNNING), true);
	// 越权上报的典型：专家干完自己把任务标成"完成并经用户确认"——
	// 那会让用户确认这一步被跳过，需求 3 直接失效。
	assert.equal(isReportableEnvStatus(TASK_STATUS.USER_CONFIRMED), false);
	assert.equal(isReportableEnvStatus(TASK_STATUS.RUN_DONE), false);
	assert.equal(isReportableEnvStatus(TASK_STATUS.ANNOUNCED), false);
	assert.equal(isReportableEnvStatus("nope"), false);
});

// ─────────────────────────── 播报文案 ───────────────────────────

test("文案：通过时说开始处理任务，不念命令原文", () => {
	const speech = renderEnvSpeech({ label: "小因", verdict: { ok: true, reason: "ok" } });
	assert.ok(speech.includes("小因"));
	assert.ok(!speech.includes("python"), "不该念命令原文");
});

test("文案：三种失败说三种话（用户据此决定等还是装）", () => {
	const timeout = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "timeout" } });
	const signal = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "signal" } });
	const missing = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "exit-code" }, triedInstall: false });
	const installFailed = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "exit-code" }, triedInstall: true });
	assert.notEqual(timeout, signal);
	assert.notEqual(signal, missing);
	assert.notEqual(missing, installFailed);
	assert.ok(timeout.includes("超时"), "超时要说是超时 —— 处置是看日志");
	assert.ok(installFailed.includes("安装出错"), "装过还是失败要照需求 4 的说法念");
});

test("文案：超长被截断（念不完的句子用户听不到重点）", () => {
	const speech = renderEnvSpeech({ label: "一位名字很长的专家", verdict: { ok: false, reason: "exit-code" }, maxChars: 20 });
	assert.ok(speech.length <= 20);
});

test("文案：拿不到 verdict 也不崩（默认按通过处理，不误判）", () => {
	assert.ok(renderEnvSpeech({ label: "小因" }).length > 0);
	assert.ok(renderEnvSpeech().length > 0);
});
