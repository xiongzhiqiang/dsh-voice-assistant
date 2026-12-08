#!/usr/bin/env node
/**
 * 负向对照（变异测试）：环境检测的断言在实现被拿掉时必须变红。
 *
 * ## 为什么这条尤其要做
 *
 * 环境检测的失效模式**全是静默的**：
 * - 把超时判据摘掉 → 报给用户的原因从「超时」变成「退出码非零」，
 *   功能看着正常（照样拦住派单），只是用户拿到错的下一步；
 * - 把 TTL 判据摘掉 → 缓存永不过期，用户改了环境却一直被告知"没准备好"；
 * - 把 `declared` 判据摘掉 → 「没声明」被当成「检测失败」，**所有**没写
 *   `env` 的专家都被拦下派单 —— 这是最严重的一种，而它连报错都没有。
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
		anchor: "\tif (code !== 0) return { ok: false, reason: \"exit-code\", detail: stderr !== \"\" ? stderr : stdout };",
		replacement: "\tif (code === null) return { ok: true, reason: \"ok\", detail: \"\" };\n\tif (code !== 0) return { ok: false, reason: \"exit-code\", detail: stderr !== \"\" ? stderr : stdout };",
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
		anchor: '\t\tif (normalized.declared !== true) {\n\t\t\treturn { ok: true, declared: false, cached: false, triedInstall: false, verdict: { ok: true, reason: "ok", detail: "" } };\n\t\t}',
		replacement: '\t\tif (normalized.declared !== true) {\n\t\t\treturn { ok: false, declared: false, cached: false, triedInstall: false, verdict: { ok: false, reason: "exit-code", detail: "" } };\n\t\t}',
	},
	{
		file: ENV,
		name: "缓存：TTL 判据摘掉（缓存永不过期）",
		anchor: "if (hit !== undefined && clock() - hit.at < ttlMs && hit.check === normalized.check) {",
		replacement: "if (hit !== undefined && hit.check === normalized.check) {",
	},
	{
		file: ENV,
		name: "缓存：不再比对检测命令（改了命令仍用旧结论）",
		anchor: "if (hit !== undefined && clock() - hit.at < ttlMs && hit.check === normalized.check) {",
		replacement: "if (hit !== undefined && clock() - hit.at < ttlMs) {",
	},
	{
		file: ENV,
		name: "流程：安装后不重测（沿用安装前的失败结论）",
		anchor: '\t\t\tverdict = classifyProbe(await execOne(normalized.check, normalized.timeoutMs));',
		replacement: "\t\t\t// 变异：不重测",
	},
	{
		file: ENV,
		name: "流程：没写 install 也尝试安装（不能替用户装东西）",
		anchor: "if (verdict.ok !== true && normalized.install !== \"\") {",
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
		name: "自省：probes 把缓存命中也算进去（到底跑没跑变得不可观测）",
		anchor: "\t\tconst hit = cache.get(id);\n\t\tif (hit !== undefined && clock() - hit.at < ttlMs && hit.check === normalized.check) {",
		replacement: "\t\tconst hit = cache.get(id);\n\t\tprobes += 1;\n\t\tif (hit !== undefined && clock() - hit.at < ttlMs && hit.check === normalized.check) {",
	},
	{
		file: ENV,
		name: "声明：超时值不夹取（用户写 1 毫秒就被照单接受）",
		anchor: "\treturn Math.max(ENV_TIMEOUT_MIN_MS, Math.min(ENV_TIMEOUT_MAX_MS, Math.round(n)));",
		replacement: "\treturn Math.round(n);",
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
