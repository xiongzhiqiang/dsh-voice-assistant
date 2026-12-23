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
import { runMutationSuite } from "./_mutate-runner.mjs";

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

runMutationSuite({ files: [CONTROLLER], tests: TESTS, mutations: MUTATIONS, unit: "条断言变红" });
