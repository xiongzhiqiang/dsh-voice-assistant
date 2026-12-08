#!/usr/bin/env node
/**
 * 负向对照（变异测试）：环境准备的断言在实现被拿掉时必须变红。
 *
 * ## 为什么这条尤其要做
 *
 * 环境准备的失效模式**全是静默的**：
 * - 把超时判据摘掉 → 报给用户的原因从「超时」变成「退出码非零」，
 *   功能看着正常（照样判不通过），只是用户拿到错的下一步；
 * - 把 `declared` 判据摘掉 → 「没声明 env」被当成「检测失败」，
 *   **所有**没写 `env` 的专家都被判环境不过 —— 而它连报错都没有；
 * - 把「复检」摘掉 → install 退出码 0 就算环境好了，任务带着坏环境开跑；
 * - 把 `prepare` 从任务书里摘掉 → 专家退回手敲 `set`，漏复检的通道重新打开；
 * - 把 `--no-warnings` 或路径引号摘掉 → 专家敲命令报错，**只有真机才暴露**。
 *
 * 脚本对每个变异：改源码 → 跑测试 → 期望**出现失败** → 立刻还原。
 * 锚点必须在文件里**恰好出现一次**，否则报 `ANCHOR-MISS` 退出 ——
 * 避免"变异没生效、对照假绿"（本项目踩过）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const ENV = "lib/env-check.js";
const TESTS = "tests/env-check.test.mjs";

/**
 * 变异清单：每条破坏一种判据，并指明它应该让哪些断言变红。
 * `anchor` 必须恰好命中一次。
 */
const MUTATIONS = [
	{
		file: ENV,
		name: "判据：超时不再单独判（退化成退出码非零）",
		anchor: '\tif (timedOut) return { ok: false, reason: "timeout", detail: stderr !== "" ? stderr : stdout };\n',
		replacement: "",
	},
	{
		file: ENV,
		name: "判据：信号杀不再单独判（与退出码混为一类）",
		anchor: '\tif (signal !== null) return { ok: false, reason: "signal", detail: `被信号 ${signal} 终止` };\n',
		replacement: "",
	},
	{
		file: ENV,
		name: "判据：用宽松判断放行（code 为 null 时也算退出码 0）",
		anchor: '\tif (code !== 0) return { ok: false, reason: "exit-code", detail: stderr !== "" ? stderr : stdout };',
		replacement: '\tif (code === null) return { ok: true, reason: "ok", detail: "" };\n\tif (code !== 0) return { ok: false, reason: "exit-code", detail: stderr !== "" ? stderr : stdout };',
	},
	{
		file: ENV,
		name: "判据：拿不到结果对象时放行（不通过变成通过）",
		anchor: '\tif (result === null || typeof result !== "object") return { ok: false, reason: "no-result", detail: "" };',
		replacement: '\tif (result === null || typeof result !== "object") return { ok: true, reason: "ok", detail: "" };',
	},
	{
		file: ENV,
		name: "未声明：把「没写 env」当成检测失败（拦下所有无 env 的专家）",
		anchor: '\tif (normalized.declared !== true) {\n\t\treturn { ok: true, declared: false, triedInstall: false, verdict: { ok: true, reason: "ok", detail: "" } };\n\t}',
		replacement: '\tif (normalized.declared !== true) {\n\t\treturn { ok: false, declared: false, triedInstall: false, verdict: { ok: false, reason: "exit-code", detail: "" } };\n\t}',
	},
	{
		file: ENV,
		name: "流程：安装后不重测（沿用安装前的失败结论）",
		anchor: '\t\tverdict = classifyProbe(await runOne(normalized.check, normalized.timeoutMs));',
		replacement: "\t\t// 变异：不重测",
	},
	{
		file: ENV,
		name: "流程：没写 install 也尝试安装（不能替用户装东西）",
		anchor: 'if (verdict.ok !== true && normalized.install !== "") {',
		replacement: "if (verdict.ok !== true) {",
	},
	{
		file: ENV,
		name: "流程：检测抛错被放行（spawn 失败也算通过）",
		anchor: 'return { code: null, signal: null, timedOut: false, stdout: "", stderr: String(error?.message ?? error) };',
		replacement: 'return { code: 0, signal: null, timedOut: false, stdout: "", stderr: "" };',
	},
	{
		file: ENV,
		name: "流程：未通过时不记日志（排障时无从下手）",
		anchor: '\tif (verdict.ok !== true) {\n\t\tlogger?.warn?.(`voice-assistant: 环境准备未通过 —— ${verdict.reason}：${verdict.detail}`);\n\t}\n',
		replacement: "",
	},
	{
		file: ENV,
		name: "声明：超时值不夹取（用户写 1 毫秒就被照单接受）",
		anchor: "\treturn Math.max(ENV_TIMEOUT_MIN_MS, Math.min(ENV_TIMEOUT_MAX_MS, Math.round(n)));",
		replacement: "\treturn Math.round(n);",
	},
	{
		file: ENV,
		name: "声明：installTimeoutMs 不继承 timeoutMs（用户设的时限静默失效）",
		anchor: "\t\tinstallTimeoutMs: clampMs(raw.installTimeoutMs, clampMs(raw.timeoutMs, ENV_TIMEOUT_DEFAULT_MS)),",
		replacement: "\t\tinstallTimeoutMs: clampMs(raw.installTimeoutMs, ENV_TIMEOUT_DEFAULT_MS),",
	},
	{
		file: ENV,
		name: "回报命令：摘掉 --no-warnings（专家误把警告当成自己失败）",
		anchor: '\tconst parts = [quoteIfNeeded(node), "--no-warnings", quoteIfNeeded(cli)];',
		replacement: "\tconst parts = [quoteIfNeeded(node), quoteIfNeeded(cli)];",
	},
	{
		file: ENV,
		name: "回报命令：路径不加引号（含空格/中文路径会被 shell 断成两截）",
		anchor: '\tif (/[\\s"\'&|<>()^]/.test(text)) return `"${text.replace(/"/g, \'\\\\"\')}"`;',
		replacement: "\treturn text;",
	},
	{
		file: ENV,
		name: "回报命令：不传专家目录（自定义 expertDirs 部署下 prepare 读不到声明）",
		anchor: '\tif (expertsDir !== "") parts.push("--experts-dir", quoteIfNeeded(expertsDir));\n',
		replacement: "",
	},
	{
		file: ENV,
		name: "任务书：不给 prepare（专家退回手敲 set，漏复检的通道重开）",
		anchor: '\t\tlines.push(`${cli} prepare --task ${quoteIfNeeded(taskId)}`);',
		replacement: '\t\tlines.push(`${cli} set --task ${quoteIfNeeded(taskId)} --status env_ok`);',
	},
	{
		file: ENV,
		name: "任务书：没声明 env 时也拼一段（往提示词里塞空壳步骤）",
		anchor: "\tif (spec.declared !== true) return \"\";\n\tconst taskId = String(params.taskId ?? \"\").trim();\n\tif (taskId === \"\") return \"\";",
		replacement: "\tconst taskId = String(params.taskId ?? \"\").trim() || \"t-unknown\";",
	},
	{
		file: ENV,
		name: "自省：不标记 mode（排障时要靠猜才知道归属）",
		anchor: '\treturn { mode: "expert", experts };',
		replacement: "\treturn { experts };",
	},
	{
		file: ENV,
		name: "白名单：放行 host-only 状态（专家可替用户确认完成）",
		anchor: "\treturn status === TASK_STATUS.ENV_OK || status === TASK_STATUS.ENV_FAILED || status === TASK_STATUS.RUNNING;",
		replacement: "\treturn true;",
	},
];

const originals = new Map();
for (const file of [ENV]) originals.set(file, fs.readFileSync(file, "utf8"));

/** 还原（每条变异跑完立刻还原，避免串联污染）。 */
function restoreAll() {
	for (const [file, text] of originals) fs.writeFileSync(file, text, "utf8");
}

/** 跑测试，返回是否全绿与失败计数。 */
function runTests() {
	try {
		execFileSync(process.execPath, ["--test", TESTS], { stdio: "pipe" });
		return { ok: true, failed: 0 };
	} catch (error) {
		const out = `${error.stdout ?? ""}${error.stderr ?? ""}`;
		return { ok: false, failed: (out.match(/^not ok /gm) ?? []).length };
	}
}

let failures = 0;

const baseline = runTests();
if (!baseline.ok) {
	console.error("基线就是红的 —— 先修好再跑负向对照");
	process.exit(1);
}
console.log("基线：全绿 ✓\n");

for (const mutation of MUTATIONS) {
	const original = originals.get(mutation.file);
	const hits = original.split(mutation.anchor).length - 1;
	if (hits !== 1) {
		console.error(`ANCHOR-MISS: 「${mutation.name}」在 ${mutation.file} 命中 ${hits} 次（必须恰好 1 次）`);
		failures += 1;
		continue;
	}
	fs.writeFileSync(mutation.file, original.replace(mutation.anchor, mutation.replacement), "utf8");
	const result = runTests();
	restoreAll();
	if (result.ok) {
		console.error(`✗ 假绿：「${mutation.name}」改完测试仍然全绿 —— 对应断言无效`);
		failures += 1;
	} else {
		console.log(`✓ 「${mutation.name}」→ ${result.failed} 个测试变红`);
	}
}

restoreAll();
for (const [file, text] of originals) {
	if (fs.readFileSync(file, "utf8") !== text) {
		console.error(`还原失败：${file} 与原始不一致`);
		process.exit(1);
	}
}
const finalCheck = runTests();
if (!finalCheck.ok) {
	console.error("还原后测试不是绿的 —— 文件可能被改坏了");
	process.exit(1);
}

console.log("");
if (failures > 0) {
	console.error(`${failures} 条变异没被抓住（假绿）`);
	process.exit(1);
}
console.log(`全部 ${MUTATIONS.length} 条变异都被抓住，且还原后全绿 ✓`);
