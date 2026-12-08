#!/usr/bin/env node
/**
 * 负向对照：逐条破坏 V2.5 结果确认链路，验证回归**真的能抓住**。
 *
 * ## 为什么这条链路特别需要负向对照
 *
 * 与数据库那四条规范同源：结果确认的失败方向**全是静默的**。没有任何一处
 * 会抛错、会崩、会打印 —— 只是"某一步没发生"：
 *
 * | 破坏了什么 | 症状（不报错、不崩） |
 * |---|---|
 * | 念完不回调 `announce` | 任务永远停在 `run_done`，从不追问确认 |
 * | 代号沿用念之前的 | 宿主已到 `announced`，客户端当没发生（追问一句不念）|
 * | `unclear` 也算消费 | 用户随口一句"今天几号"被追问吃掉，永远发不出去 |
 * | 幂等判据丢掉 | 重复播报时用户被问第二遍同样的问题 |
 * | `dispose()` 漏清计时器 | Node 回归进程**十分钟不退出**（极难归因）|
 * | 休眠也丢待确认 | 10 分钟窗口被 60s 休眠压死，走开一次就再也确认不了 |
 *
 * 这六条各自对应一种"看起来全绿、真机上用户就是没反应"的故障，所以每条都
 * 必须有一条断言能把它钉红。
 *
 * 脚本对每个变异：改源码 → 跑指定测试 → 期望**出现失败** → 立刻还原。
 * `anchor` 必须在文件里**恰好出现一次**（否则报 ANCHOR-MISS 退出）——
 * 避免"变异静默没生效、对照假绿"（本项目踩过）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const CONTROLLER = "src/client/core/controller.js";
const TESTS = "tests/client-core.test.mjs";

/**
 * 变异清单：每条 = 破坏一环接线，并指名它应该让哪些断言变红。
 */
const MUTATIONS = [
	{
		file: CONTROLLER,
		name: "接线：念完汇报**不**回调 announce（任务永远停在 run_done）",
		anchor: "\t\t\t\tconst afterSpeak = this.generation;\n\t\t\t\tawait this.announceTaskResult(entry, afterSpeak);",
		replacement: "\t\t\t\tconst afterSpeak = this.generation;",
	},
	{
		file: CONTROLLER,
		name: "代号：沿用念之前的代（SPEAK_END 的迁移会把它判成过期 → 追问一句不念）",
		anchor: "\t\t\t\tconst afterSpeak = this.generation;\n\t\t\t\tawait this.announceTaskResult(entry, afterSpeak);\n\t\t\t\tif (afterSpeak !== this.generation) break;",
		replacement: "\t\t\t\tconst afterSpeak = this.generation;\n\t\t\t\tawait this.announceTaskResult(entry, generation);\n\t\t\t\tif (afterSpeak !== this.generation) break;",
	},
	{
		file: CONTROLLER,
		name: "幂等：`first:false`（重复播报）也照样追问（用户被问第二遍）",
		anchor: "\t\tif (payload?.first !== true) {\n\t\t\tthis.recordTaskConfirm(\"dup\", { id, reason: String(payload?.reason ?? \"not-first\") });\n\t\t\treturn;\n\t\t}",
		replacement:
			"\t\tif (payload?.first !== true) {\n\t\t\tthis.recordTaskConfirm(\"dup\", { id, reason: String(payload?.reason ?? \"not-first\") });\n\t\t}",
	},
	{
		file: CONTROLLER,
		name: "开关：关掉追问也照发（`tasks.announce=false` 失效）",
		anchor: '\t\tif (this.config.tasks?.announce === false) return;',
		replacement: "\t\tif (false) return;",
	},
	{
		file: CONTROLLER,
		name: "不对称：`unclear` 也当消费（随口一句话被追问吃掉）",
		anchor: "\t\tif (action === \"unclear\") {\n\t\t\t// 见方法注释：不消费这一轮，也不动状态。\n\t\t\tthis.recordTaskConfirm(\"unclear\", { id: pending.id, matched: String(payload?.matched ?? \"\") });\n\t\t\treturn false;\n\t\t}",
		replacement:
			"\t\tif (action === \"unclear\") {\n\t\t\tthis.recordTaskConfirm(\"unclear\", { id: pending.id, matched: String(payload?.matched ?? \"\") });\n\t\t\treturn true;\n\t\t}",
	},
	{
		file: CONTROLLER,
		name: "韧性：宿主不可用时**猜**一个结果（把没做完的事记成已确认）",
		anchor: "\t\t\twarn(\"结果确认判定失败（当作普通指令继续）\", pending.id, error?.message ?? error);\n\t\t\tthis.recordTaskConfirm(\"error\", { id: pending.id, message: String(error?.message ?? error) });\n\t\t\treturn false;",
		replacement:
			"\t\t\twarn(\"结果确认判定失败（当作普通指令继续）\", pending.id, error?.message ?? error);\n\t\t\tthis.recordTaskConfirm(\"error\", { id: pending.id, message: String(error?.message ?? error) });\n\t\t\tthis.pendingTaskConfirm = null;\n\t\t\treturn true;",
	},
	{
		file: CONTROLLER,
		name: "生命周期：休眠也把待确认丢掉（10 分钟窗口被 60s 休眠压死）",
		anchor: '\t\t\tthis.discardWorkOrder("dropped", "sleep");',
		replacement: '\t\t\tthis.discardWorkOrder("dropped", "sleep");\n\t\t\tthis.dropTaskConfirm("sleep");',
	},
	{
		file: CONTROLLER,
		name: "生命周期：停用语音时**不**丢待确认（下次启用会把「可以了」错配到旧结果）",
		anchor: '\t\t\tthis.dropTaskConfirm("off");',
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "资源：`dispose()` 漏清窗口计时器（Node 回归进程十分钟不退出）",
		anchor: "\t\tclearTimeout(this.taskConfirmTimer);\n\t\tthis.taskConfirmTimer = null;\n\t\tthis.pendingTaskConfirm = null;\n\t\t// 需求变更：追加挂起的计时器同理。",
		replacement: "\t\tthis.pendingTaskConfirm = null;\n\t\t// 需求变更：追加挂起的计时器同理。",
	},
	{
		file: CONTROLLER,
		name: "入口：`handleTurnCommit` 不把这一轮送去判据（追问白问，任务永远停在 announced）",
		anchor: "\t\tif (await this.tryResolveTaskConfirm(text)) return;",
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "顶替：新结果**不**顶掉旧的（一句「可以了」被用来结两件事）",
		anchor: '\t\tthis.supersedeTaskConfirm("new-report");',
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "窗口：不武装计时器（过期判据只剩 tryResolve 里那一次，休眠后彻底失效）",
		anchor: "\t\tif (current !== null && current.id === id) this.armTaskConfirmTimer(current);",
		replacement: "",
	},
];

const originals = new Map();
for (const file of [CONTROLLER]) originals.set(file, fs.readFileSync(file, "utf8"));

/** 还原（每条变异跑完立刻还原，避免串联污染）。 */
function restoreAll() {
	for (const [file, text] of originals) fs.writeFileSync(file, text, "utf8");
}

function runTests() {
	try {
		execFileSync(process.execPath, ["--test", TESTS], { stdio: "pipe" });
		return { ok: true, out: "" };
	} catch (error) {
		return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
	}
}

let failures = 0;

// 基线：未变异时必须全绿（否则下面的对照没有意义）。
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
		console.error(`✗ 假绿：「${mutation.name}」改完测试**仍然全绿** —— 对应断言无效`);
		failures += 1;
	} else {
		// 统计变红的断言条数（便于判断"只被一条擦到"还是"整块被抓住"）。
		const notOk = (result.out.match(/^not ok /gm) ?? []).length;
		const failing = (result.out.match(/# (?:ok|FAIL) [^\n]*/g) ?? []).length;
		console.log(`✓ 「${mutation.name}」→ ${notOk || failing} 处变红`);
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
