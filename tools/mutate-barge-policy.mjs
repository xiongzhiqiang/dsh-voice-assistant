#!/usr/bin/env node
/**
 * 负向对照：逐条破坏 V2.7 的「打断资格判据」，验证回归**真的能抓住**。
 *
 * ## 为什么这条链路需要负向对照
 *
 * 需求是「语音助手容易被环境和它自己播报回音打断」。修法是加一道**资格**
 * 门槛。门槛类判据的失败方向是**双向**的，而且两边都是静默的：
 *
 * | 破坏了什么 | 症状（不报错、不崩） |
 * |---|---|
 * | 拆掉净字符下限 | 需求没修，噪声幻觉（「嗯。」「对。」）照样打断播报 |
 * | 下限退回 2 字 | 同上，只是症状轻一点 —— 2 字对噪声家族形同虚设 |
 * | 拆掉提示词豁免 | 「停」「等一下」只有 2–3 字，被当噪声挡掉 → 用户喊停助手继续念，观感是"功能坏了" |
 * | 提示词也豁免重叠率 | 助手自己念到「停」被录回来，又能把自己的播报掐断（就是本需求要修的"自己回音打断自己"）|
 * | 重叠率判据拆掉 | 同音异形回音（"查询"→"查寻"）双向包含失配，一路够格打断 |
 * | 重叠率改成字符**集合** | 用户复读「好好好好」被算成重叠率 1 → 真插话被当回音吞掉 |
 * | 重叠率不设时限 | 几分钟前说过的话参与比对 → 用户新指令被当陈旧回音挡掉 |
 * | 提示词表拆掉 stop 词 | small-talk 的「别说了」在播报期永远够不了格 → 那个功能形同虚设（交叉约束）|
 * | 配置夹取失效 | `bargeMinChars: 0` 被当合法 → 静默退回被打穿状态 |
 * | 接线没接上 | 判据全对但分支没调它 → 一切都是摆设 |
 *
 * 十条各自对应一种"看起来全绿、真机上用户就是没反应 / 助手被打断"的故障。
 *
 * 脚本对每个变异：改源码 → 跑指定测试 → 期望**出现失败** → 立刻还原。
 * `anchor` 必须在文件里**恰好出现一次**（否则报 ANCHOR-MISS 退出）——
 * 避免"变异静默没生效、对照假绿"（本项目踩过）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const POLICY = "src/client/core/barge-policy.js";
const CONTROLLER = "src/client/core/controller.js";
const TEST = "tests/barge-policy.test.mjs";

/**
 * 变异清单：每条 = 破坏一环，并指名它应该让哪些断言变红。
 */
const MUTATIONS = [
	{
		file: POLICY,
		name: "门槛：拆掉净字符下限（噪声幻觉照样打断 → 需求没修）",
		anchor: "\tif (!cue && probe.length < minChars) return { worthy: false, reason: \"too-short\", chars: probe.length, ratio: 0 };",
		replacement: "",
	},
	{
		file: POLICY,
		name: "门槛：下限退回 2 字（对噪声家族形同虚设）",
		anchor: "export const BARGE_MIN_CHARS = 4;",
		replacement: "export const BARGE_MIN_CHARS = 2;",
	},
	{
		file: POLICY,
		name: "提示词：拆掉豁免（「等一下」被当噪声挡掉 → 喊停没反应）",
		anchor: "\tconst cue = isBargeCue(text);\n\tif (!cue && probe.length < minChars)",
		replacement: "\tconst cue = false;\n\tif (!cue && probe.length < minChars)",
	},
	{
		file: POLICY,
		name: "提示词：豁免到连重叠率也跳过（助手自己念「停」就能掐自己的播报）",
		anchor: "\tif (ratio >= limit) {\n\t\treturn { worthy: false, reason: \"echo-ish\", chars: probe.length, ratio: Number(ratio.toFixed(3)) };\n\t}",
		replacement: "\tif (ratio >= limit && !cue) {\n\t\treturn { worthy: false, reason: \"echo-ish\", chars: probe.length, ratio: Number(ratio.toFixed(3)) };\n\t}",
	},
	{
		file: POLICY,
		name: "回音：重叠率判据拆掉（同音异形回音一路够格打断）",
		anchor: "\tconst ratio = overlapRatio(probe, Array.isArray(spoken) ? spoken : [], options);\n\tif (ratio >= limit) {",
		replacement: "\tconst ratio = 0;\n\tif (ratio >= limit) {",
	},
	{
		file: POLICY,
		name: "复读：重叠用字符**集合**而不是多重集合（复读被误判成回音）",
		anchor: "\t\tconst left = pool.get(ch) ?? 0;\n\t\tif (left <= 0) continue;\n\t\tpool.set(ch, left - 1);\n\t\tused += 1;",
		replacement: "\t\tconst left = pool.get(ch) ?? 0;\n\t\tif (left <= 0) continue;\n\t\tused += 1;",
	},
	{
		file: POLICY,
		name: "时限：旧话不设有效期（几分钟前的播报内容参与比对 → 新指令被挡）",
		anchor: "\t\tif (typeof entry.at === \"number\" && now - entry.at > windowMs) continue;",
		replacement: "\t\tif (false) continue;",
	},
	{
		file: POLICY,
		name: "交叉：提示词表丢掉 stop 词（small-talk 的「别说了」播报期永不生效）",
		anchor: "\t\"别念了\", \"别说了\", \"停止播报\", \"安静\", \"闭嘴\",",
		replacement: "\t\"别念了\",",
	},
	{
		file: POLICY,
		name: "配置：夹取下限失效（bargeMinChars:0 被当合法 → 静默退回被打穿）",
		anchor: "\treturn Math.max(2, Math.floor(value));",
		replacement: "\treturn Math.floor(value);",
	},
	{
		file: POLICY,
		name: "配置：缺值时不再回落默认（undefined 静默变成无门槛）",
		anchor: "\tif (!Number.isFinite(value)) return BARGE_MIN_CHARS;",
		replacement: "\tif (!Number.isFinite(value)) return 0;",
	},
	{
		file: CONTROLLER,
		name: "接线：播报期没调判据（判据全对，分支没接上 → 一切摆设）",
		anchor: "\t\t\tconst worthy = isBargeWorthy(bargeProbe, this.echoGuard.spoken, {\n\t\t\t\tminChars: bargeMinChars(this.config),\n\t\t\t});",
		replacement: "\t\t\tconst worthy = { worthy: true, reason: \"\", chars: 0, ratio: 0 };",
	},
	{
		file: CONTROLLER,
		name: "接线：思考期没调判据（环境噪声照样污染/丢弃思考）",
		anchor: "\t\t\tconst thinkWorthy = isBargeWorthy(fragment, this.echoGuard.spoken, {\n\t\t\t\tminChars: bargeMinChars(this.config),\n\t\t\t});",
		replacement: "\t\t\tconst thinkWorthy = { worthy: true, reason: \"\", chars: 0, ratio: 0 };",
	},
	{
		file: CONTROLLER,
		name: "接线：单字硬丢弃没给提示词开口（「停」一个字的叫停被丢）",
		anchor: "\t\t\tif (fragment.length < 2 && !isBargeCue(fragment)) return;",
		replacement: "\t\t\tif (fragment.length < 2) return;",
	},
];

const FILES = [POLICY, CONTROLLER];
const originals = new Map();
for (const file of FILES) originals.set(file, fs.readFileSync(file, "utf8"));

/** 还原（每条变异跑完立刻还原，避免串联污染）。 */
function restoreAll() {
	for (const [file, text] of originals) fs.writeFileSync(file, text, "utf8");
}

function runTests() {
	try {
		execFileSync(process.execPath, ["--test", TEST], { stdio: "pipe" });
		return { ok: true, out: "" };
	} catch (error) {
		return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
	}
}

/**
 * 数"变红的断言条数"。
 *
 * ## 为什么不能只数 `# FAIL `
 *
 * 测试文件里有两处 `failures.push`，其中**词表查重**那一处刻意不打印
 * `FAIL` 行（它在循环里直接 push）。只数 `# FAIL ` 会把这种情况记成
 * "0 处变红"，看起来像"变异生效了但没有任何断言管它" —— 实际上它是
 * 被抓住的（汇总行里有条数）。所以优先读汇总行的数字。
 */
function countFailed(out) {
	const summary = out.match(/(\d+) 项失败/);
	if (summary !== null) return Number(summary[1]);
	return (out.match(/# FAIL /g) ?? []).length;
}

let failures = 0;

// 基线：未变异时必须全绿（否则下面的对照没有意义）。
const baseline = runTests();
if (!baseline.ok) {
	console.error("基线就是红的 —— 先修好再跑负向对照");
	console.error(baseline.out.slice(-2000));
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
		console.error(`✗ 假绿：「${mutation.name}」改完测试**仍然全绿** —— 对应断言无效`);
		failures += 1;
	} else {
		console.log(`✓ 「${mutation.name}」→ ${countFailed(result.out)} 处变红`);
	}
}

// 确保还原干净。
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
