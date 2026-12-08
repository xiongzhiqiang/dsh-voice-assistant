#!/usr/bin/env node
/**
 * 负向对照：逐条破坏「用户点名任务 → 查询 / 追加」这条链路，验证回归真能抓住。
 *
 * ## 为什么这条链路特别需要负向对照
 *
 * 与结果确认同源：这条链路的失败方向**全是静默的**。没有一处会抛错、会崩、
 * 会打印日志 —— 只是"某一步没发生"或"发生了但没落库"：
 *
 * | 破坏了什么 | 症状（不报错、不崩） |
 * |---|---|
 * | `none` 也当消费 | 任何带"任务"字的普通指令被吞掉，助手"答了点什么"但不干活 |
 * | 点名判定**不**排最前 | "任务7 追加：换成 hg38"被工单闸/确认闸先拿去，追加意图丢失 |
 * | `append` 直接提交（跳过确认） | 用户还没核对就改了任务正文，ASR 字错会白跑一轮 |
 * | 确认后**不**清挂起 | 同一句"确认"能结两件事（下一次误确认）|
 * | `dispose()` 漏清 `appendTimer` | Node 回归进程**十分钟不退出**（极难归因）|
 * | 提交失败静默 | 用户以为改好了，专家还在按老正文跑 |
 *
 * 这六条各自对应一种"看起来全绿、真机上用户就是没反应"的故障。
 *
 * 脚本对每个变异：改源码 → 跑测试 → 期望**出现失败** → 立刻还原。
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
		name: "接线：点名判定整个不接（追加/查询全失效，当普通指令派出去）",
		anchor: "\t\tif (await this.tryResolveTaskRef(text)) return;",
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "接线：追加确认判定不接（用户点头没人接，挂起僵尸化）",
		anchor: "\t\tif (await this.tryResolveAppendConfirm(text)) return;",
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "判序：点名判定挪到工单闸**之后**（追加句被工单闸的取消词表吞掉）",
		anchor:
			"\t\tif (await this.tryResolveTaskRef(text)) return;\n\t\t// 需求变更：上一轮点名追加、还等着用户点头时，这一轮先当成对那句\n\t\t// **核对句**的回答去判（确认 / 取消 / 未明确）。\n\t\t//\n\t\t// 排在点名判定之后：用户可能等不及就直接说\"确认\"（不带编号），\n\t\t// 那也要能对上；但若他改口又说了一遍带编号的话，点名判定优先\n\t\t// —— 那句自带的新意图比\"对旧核对的回答\"更明确。\n\t\tif (await this.tryResolveAppendConfirm(text)) return;",
		replacement:
			"\t\tif (await this.tryResolveAppendConfirm(text)) return;",
	},
	{
		file: CONTROLLER,
		name: "none：也当消费（普通指令被整句吞掉）",
		anchor: '\t\tif (kind === "none") return false;',
		replacement: '\t\tif (kind === "none") { if (speech !== "") await this.speakAside(speech); return true; }',
	},
	{
		file: CONTROLLER,
		name: "append：直接提交（跳过用户核对，改错方向白跑一轮）",
		anchor: "\t\t\tthis.pendingAppend = {\n\t\t\t\tid,",
		replacement: "\t\t\tvoid this.submitPendingAppend({ id, short: Number(payload?.short ?? 0), task: String(task?.task ?? \"\"), addition, speech, createdAt: Date.now(), windowMs: 1000 });\n\t\t\tthis.pendingAppend = {\n\t\t\t\tid,",
	},
	{
		file: CONTROLLER,
		name: "append：终态/找不到时也挂起（僵尸挂起拦后面的指令）",
		anchor: "\t\t\tif (payload?.accepted !== true || speech === \"\") {",
		replacement: "\t\t\tif (false) {",
	},
	{
		file: CONTROLLER,
		name: "确认：提交后不清挂起（同一句「确认」能结两件事）",
		anchor: "\t\tclearTimeout(this.appendTimer);\n\t\tthis.appendTimer = null;\n\t\tthis.pendingAppend = null;\n\t\tthis.patch({ pendingAppend: null });\n\t\tlet payload;",
		replacement: "\t\tclearTimeout(this.appendTimer);\n\t\tthis.appendTimer = null;\n\t\tlet payload;",
	},
	{
		file: CONTROLLER,
		name: "确认：失败静默（用户以为改好了，专家还在按老正文跑）",
		anchor: '\t\t\tthis.notice("这次追加没提交上去，请再说一次。", "warn");\n\t\t\treturn;',
		replacement: "\t\t\treturn;",
	},
	{
		file: CONTROLLER,
		name: "确认：念自己编的话术（与台账对不上）",
		anchor: "\t\tconst speech = String(payload?.speech ?? \"\").trim();\n\t\tif (speech !== \"\") {\n\t\t\tthis.pushHistory(\"assistant\", speech);\n\t\t\tawait this.speakAside(speech);\n\t\t\treturn;\n\t\t}",
		replacement: "\t\tthis.pushHistory(\"assistant\", \"好，改了。\");\n\t\tawait this.speakAside(\"好，改了。\");\n\t\treturn;",
	},
	{
		file: CONTROLLER,
		name: "清理：dispose 漏清 appendTimer（回归进程十分钟不退出）",
		anchor: "\t\tclearTimeout(this.appendTimer);\n\t\tthis.appendTimer = null;\n\t\tthis.pendingAppend = null;\n\t\tthis.turnGate.dispose();",
		replacement: "\t\tthis.pendingAppend = null;\n\t\tthis.turnGate.dispose();",
	},
];

/**
 * ## 一条**已知不可达**的保护（记在这里，不是漏了）
 *
 * `askWorkOrder()` 开头有一句 `this.dropPendingAppend("new-command")`。它是
 * **防御性**的：新指令在走到工单闸之前，已经先经过 `tryResolveAppendConfirm`，
 * 而那句新指令对"追加核对句"的判定几乎必然是 `unclear` —— 该分支自己会
 * `dropPendingAppend("unclear:...")`。所以工单闸那一句在常规链路上**到不了**。
 *
 * 我实际写了这条变异（摘掉那句），结果测试全绿 —— 核对后确认这是"变异不可达"
 * 而不是"断言无效"：把上面那个 `unclear` 分支也一并摘掉，这句保护就立刻
 * 变得必要了。**如实记下来**，不硬凑一条假断言去"抓住"它（那才是真的假绿）。
 */

const originals = new Map();
for (const file of [CONTROLLER]) originals.set(file, fs.readFileSync(file, "utf8"));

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
		return { ok: false, failed: (out.match(/^# FAIL /gm) ?? []).length || (out.match(/^not ok /gm) ?? []).length };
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
		console.log(`✓ 「${mutation.name}」→ ${result.failed} 条断言变红`);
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
