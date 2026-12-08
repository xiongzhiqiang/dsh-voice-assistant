#!/usr/bin/env node
/**
 * 环境准备的真机自证（V2.5，需求变更后重写）。
 *
 * ## 为什么单测不够（这一层是不可省的）
 *
 * `tests/env-check.test.mjs` 全程用**替身执行器**，它证明的是判据逻辑对，
 * 但证明不了三件事 —— 而这三件恰恰最容易错：
 *
 * 1. **`defaultExec` 的字段译对没有**：`child_process.exec` 在非零退出时
 *    **也**走 `error` 分支，`code`/`stdout`/`stderr` 必须从 `error` 上取；
 *    只读 resolve 参数会得到"命令没输出"的错觉。替身喂的是我**以为**的形状。
 * 2. **超时到底填成什么形状**：`exec` 超时用 `killed` + `signal='SIGTERM'`
 *    表示，`timedOut` 得自己算。替身里 `timedOut: true` 是我写死的，
 *    真机上它到底成不成立，只有真起进程才知道。
 * 3. **CLI 真能跑通**：`lib/task-status-cli.mjs` 是专家真正要敲的那条命令，
 *    它是**独立进程**（读同一个 SQLite 文件、走同一套判据）。它的退出码、
 *    它写进库的状态，只能靠真起子进程验证。
 *
 * 本项目最贵的一条教训就是这一类：断言再全也证明不了真实链路通
 * （`probe:wake-chain` 曾靠幻觉文本变绿）。
 *
 * ## 验什么
 *
 * ① `runEnvPreparation` 真机三条路径：通过 / 失败带 stderr / **超时**；
 * ② `prepare` CLI 端到端：检测→装→复检、状态真的写进库、退出码对；
 * ③ 幂等重跑不会写坏状态。
 *
 * 全程用项目内 `.data/_probe-env/` 临时目录，不碰用户真实任务库。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createTaskStore } from "../lib/task-store.js";
import { normalizeEnvSpec, runEnvPreparation } from "../lib/env-check.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CLI = path.join(ROOT, "lib", "task-status-cli.mjs");
const SANDBOX = path.join(ROOT, ".data", "_probe-env");

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── 沙箱：每次干净重建（残留会让"任务不存在"这类断言变成假绿）────────
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(path.join(SANDBOX, "experts"), { recursive: true });
const DB = path.join(SANDBOX, "tasks.db");
const EXPERTS = path.join(SANDBOX, "experts");

// ── ① runEnvPreparation 真机三条路径 ────────────────────────────────
console.log("── ① runEnvPreparation（真起进程）──");

{
	// 用 node 自己打印特征串再非零退出 —— 跨平台、不依赖 shell 差异。
	// 注意这里走的是**默认执行器**（不注入 exec），正是要验它。
	const spec = normalizeEnvSpec({
		check: 'node -e "console.error(\'ENVPROBE_MISSING_PKG\'); process.exit(3)"',
		timeoutMs: 15_000,
	});
	const result = await runEnvPreparation(spec, {});
	check("通过/失败：真命令非零退出 → 不通过", result.ok, false);
	check("通过/失败：reason 是 exit-code（装依赖能解决）", result.verdict.reason, "exit-code");
	// 这一条只有真机才验得了：stderr 到底有没有从 error 上取到。
	check("通过/失败：stderr 真带进 detail（用户要知道缺什么）", result.verdict.detail.includes("ENVPROBE_MISSING_PKG"), true);
}

{
	const spec = normalizeEnvSpec({ check: 'node -e "process.exit(0)"', timeoutMs: 15_000 });
	const result = await runEnvPreparation(spec, {});
	check("通过路径：真命令退出码 0 → ok", result.ok, true);
	check("通过路径：declared 为真", result.declared, true);
	check("通过路径：reason 是 ok", result.verdict.reason, "ok");
}

{
	// 睡 10 秒，但给 1.5 秒超时 —— 必然走超时分支。
	// 用 node 的 setTimeout 而不是 sleep：跨平台。
	const spec = normalizeEnvSpec({ check: 'node -e "setTimeout(() => {}, 10000)"', timeoutMs: 1500 });
	const started = Date.now();
	const result = await runEnvPreparation(spec, {});
	const elapsed = Date.now() - started;
	check("超时路径：不通过", result.ok, false);
	// ⚠️ 这一条是整份探针最不可替代的一格：`exec` 超时到底填成
	// `killed + SIGTERM` 还是别的形状，文档没写死、版本间可能变。
	// 判据若错，报给用户的原因从"超时"变成"被信号终止"。
	check("超时路径：reason 必须是 timeout（处置是看日志，不是装依赖）", result.verdict.reason, "timeout");
	check("超时路径：确实在超时值附近就返回了（没跑满 10 秒）", elapsed < 6000, true);
}

// ── ② prepare CLI 端到端 ────────────────────────────────────────────
console.log("\n── ② prepare CLI（真起子进程，真写库）──");

/** 跑 CLI，返回 `{ code, stdout, stderr }`（不抛错，退出码要自己看）。 */
function runCli(args, extraEnv = {}) {
	try {
		const stdout = execFileSync(process.execPath, ["--no-warnings", CLI, "--db", DB, ...args], {
			encoding: "utf8",
			env: { ...process.env, ...extraEnv },
		});
		return { code: 0, stdout, stderr: "" };
	} catch (error) {
		return { code: error.status ?? -1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
	}
}

// 建一条任务 + 一位**声明了 env** 的专家。
// 检测命令的通过与否由环境变量 `DSHPROBE_READY` 控制 —— 这样同一个专家定义
// 既能演"环境没装好"、也能演"装好了"，不依赖本机装了什么。
let taskId = "";
{
	const store = createTaskStore({ file: DB });
	const created = store.createTask({ workerId: "probeexpert", task: "跑一遍比对", sessionId: "s1", status: "env_checking" });
	taskId = String(created.task?.id ?? "");
	check("准备：建任务落在 env_checking（专家声明了 env）", created.task?.status, "env_checking");
	check("准备：任务拿到可念短码", Number(created.task?.short ?? 0) > 0, true);
	store.close();
}
fs.writeFileSync(
	path.join(EXPERTS, "probeexpert.json"),
	JSON.stringify({
		id: "probeexpert",
		label: "探针专家",
		description: "环境准备真机自证用的专家",
		env: {
			check: 'node -e "process.exit(process.env.DSHPROBE_READY ? 0 : 7)"',
			install: 'node -e "process.exit(0)"',
			timeoutMs: 10_000,
		},
	}, null, 2) + "\n",
	"utf8",
);

{
	// 第一次：环境没就绪 → 检测失败 → 真跑 install → 复检仍失败 → env_failed。
	const result = runCli(["--experts-dir", EXPERTS, "prepare", "--task", taskId]);
	check("prepare：环境未就绪时退出码非零（专家据此知道没准备好）", result.code !== 0, true);
	check("prepare：如实说明没就绪", result.stdout.includes("环境未就绪"), true);
	const store = createTaskStore({ file: DB });
	check("prepare：状态真的写进了库（env_failed）", store.getTask(taskId)?.status, "env_failed");
	check("prepare：库里的 detail 说得清原因", String(store.getTask(taskId)?.detail ?? "").includes("exit-code"), true);
	store.close();
}

{
	// 第二次：环境就绪 → 复检通过 → env_ok。同时验 `env_failed → env_ok` 可重试。
	const result = runCli(["--experts-dir", EXPERTS, "prepare", "--task", taskId], { DSHPROBE_READY: "1" });
	check("prepare：环境就绪时退出码 0", result.code, 0);
	check("prepare：如实说明通过", result.stdout.includes("环境检测通过"), true);
	const store = createTaskStore({ file: DB });
	check("prepare：状态推进到 env_ok", store.getTask(taskId)?.status, "env_ok");
	// 流水必须如实——补出来的中间态与真实迁移混在一起时要看得出区别。
	const timeline = store.timeline(taskId).map((row) => row.to);
	check("prepare：流水完整记录 env_checking → env_failed → env_ok", timeline, ["env_checking", "env_failed", "env_ok"]);
	store.close();
}

{
	// 第三次：幂等重报 —— 专家重试不该报错，也不该把状态写坏。
	const result = runCli(["--experts-dir", EXPERTS, "prepare", "--task", taskId], { DSHPROBE_READY: "1" });
	check("prepare：重复调用退出码 0（幂等，专家重试不该被当成错误）", result.code, 0);
	check("prepare：重复调用说「已经是」", result.stdout.includes("已经是"), true);
	const store = createTaskStore({ file: DB });
	check("prepare：重复调用没把状态写坏", store.getTask(taskId)?.status, "env_ok");
	check("prepare：重复调用没产生重复流水", store.timeline(taskId).length, 3);
	store.close();
}

{
	// `--check-only`：只报告结论、不动台账（专家想先看一眼环境）。
	const store = createTaskStore({ file: DB });
	store.setStatus(taskId, "running", { detail: "已投递给专家" });
	store.close();
	const before = createTaskStore({ file: DB }).getTask(taskId)?.status;
	const result = runCli(["--experts-dir", EXPERTS, "prepare", "--task", taskId, "--check-only"], { DSHPROBE_READY: "1" });
	check("--check-only：退出码 0（环境确实就绪）", result.code, 0);
	check("--check-only：不动台账（状态仍是 running）", createTaskStore({ file: DB }).getTask(taskId)?.status, before);
	check("--check-only：不写状态（状态不是 env_ok）", createTaskStore({ file: DB }).getTask(taskId)?.status !== "env_ok", true);
}

// ── ③ 越权与拼错路径（都是静默失效的入口）──────────────────────────
console.log("\n── ③ 越权上报与拼错路径 ──");

{
	const result = runCli(["set", "--task", taskId, "--status", "user_confirmed"]);
	check("越权：专家报 user_confirmed 被拒（退出码非零）", result.code !== 0, true);
	check("越权：说清不由专家上报", result.stderr.includes("不由专家上报"), true);
}
{
	const result = runCli(["set", "--task", taskId, "--status", "env_checking"]);
	check("越权：专家报 env_checking 也被拒（那是宿主派单落的初始态）", result.code !== 0, true);
}
{
	// 拼错路径 → 必须**报错**，而不是悄悄新建一个空库（那样宿主永远读不到汇报）。
	try {
		execFileSync(process.execPath, ["--no-warnings", CLI, "--db", path.join(SANDBOX, "nope", "typo.db"), "list"], { encoding: "utf8" });
		check("拼错路径：必须非零退出", "退出码 0", "非零");
	} catch (error) {
		check("拼错路径：报错而不是新建空库", String(error.stderr ?? "").includes("任务库文件不存在"), true);
	}
}

console.log("");
if (failures.length > 0) {
	console.error(`${failures.length} 项失败`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} 期望 ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("环境准备真机自证全部通过（真起进程 + 真 CLI，非替身）");
