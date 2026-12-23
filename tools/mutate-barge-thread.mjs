#!/usr/bin/env node
/**
 * 负向对照：逐条破坏 V2.6 的「丢弃代数闸」与思考期开麦，验证回归**真的能抓住**。
 *
 * ## 为什么这条链路特别需要负向对照
 *
 * 需求 3 是「**思考打断就丢弃该思考**」。这条需求的失败方向**全是静默的**：
 * 没有任何一处会抛错、会崩、会打印 —— 只是"被丢弃的那句话还是被念了出来"。
 *
 * | 破坏了什么 | 症状（不报错、不崩） |
 * |---|---|
 * | 拆掉 turn 号闸 | 被取消那一轮的 `turn/end` 照样播报，用户刚说"停"，助手把作废的答案念出来 |
 * | 拆掉无号兜底闸 | 老宿主 / 历史回放形态不带 `turn` → 丢弃完全失效（只在带号宿主上看起来正常）|
 * | 兜底不设有效期 | 一次打断之后，**下一个不带号的正常回答被静默吞掉**（最坏失败：助手哑了）|
 * | 忘了标记作废 | 只做到"停"没做到"丢" —— 状态迁到 ACTIVE 了，但答案随后照样补播 |
 * | turn 号没接住 | `currentTurn` 恒 null → 集合永远为空 → 精确闸退化成"永不生效" |
 * | 新轮次顺手清标记 | 恰好把闸拆在赛跑最激烈处：N 的 `turn/end` 晚于 N+1 的 `turn/start` |
 * | 忽略开麦开关 | 环境噪声被当插话，静默丢弃正在跑的 turn |
 * | 丢弃档也走 steer | 该丢弃的被注入，需求 3 的后半句整个失效 |
 *
 * 八条各自对应一种"看起来全绿、真机上用户就是没反应 / 助手自说自话"的故障，
 * 所以每条都必须有一条断言能把它钉红。
 *
 * 脚本对每个变异：改源码 → 跑指定测试 → 期望**出现失败** → 立刻还原。
 * `anchor` 必须在文件里**恰好出现一次**（否则报 ANCHOR-MISS 退出）——
 * 避免"变异静默没生效、对照假绿"（本项目踩过）。
 */
import { runMutationSuite } from "./_mutate-runner.mjs";

const CONTROLLER = "src/client/core/controller.js";
const TEST = "tests/barge-thread.test.mjs";

/**
 * 变异清单：每条 = 破坏一环接线，并指名它应该让哪些断言变红。
 */
const MUTATIONS = [
	{
		file: CONTROLLER,
		name: "闸门：拆掉 turn 号精确闸（被取消那一轮的 turn/end 照样播报）",
		anchor:
			"\t\tif (hasTurnId) {\n\t\t\t// 带号事件一到，无号兜底闸就失去意义（它不是给带号事件用的）。\n\t\t\t// 顺手清掉，避免它悬着去误吞后续的无号事件。\n\t\t\tthis.discardPending = false;\n\t\t\tif (this.discardedTurns.has(turnId)) {\n\t\t\t\tthis.discardedTurns.delete(turnId);\n\t\t\t\tlog(`丢弃被中断那一轮的回答（turn ${turnId}，${text.length} 字）`);\n\t\t\t\treturn;\n\t\t\t}\n\t\t} else if (this.discardPending) {",
		replacement:
			"\t\tif (false) {\n\t\t\t// 带号事件一到，无号兜底闸就失去意义（它不是给带号事件用的）。\n\t\t\t// 顺手清掉，避免它悬着去误吞后续的无号事件。\n\t\t\tthis.discardPending = false;\n\t\t} else if (false) {",
	},
	{
		file: CONTROLLER,
		name: "兜底：拆掉无 turn 号兜底闸（老宿主上丢弃完全失效）",
		anchor:
			"\t\t} else if (this.discardPending) {\n\t\t\tthis.discardPending = false;\n\t\t\t// 陈旧标记（超期）不认账：那时它多半不属于这一轮了，\n\t\t\t// 认下来会静默吞掉用户当前这句正常的回答。\n\t\t\tif (Date.now() - this.discardPendingAt <= DISCARD_FALLBACK_MS) {\n\t\t\t\tlog(`丢弃被中断那一轮的回答（无 turn 号兜底，${text.length} 字）`);\n\t\t\t\treturn;\n\t\t\t}\n\t\t\tlog(\"丢弃标记已超期，按正常回答处理\");\n\t\t}",
		replacement: "\t\t} else if (false) {\n\t\t}",
	},
	{
		file: CONTROLLER,
		name: "有效期：兜底闸不设时限（陈旧标记静默吞掉后来的正常回答）",
		anchor: "\t\t\tif (Date.now() - this.discardPendingAt <= DISCARD_FALLBACK_MS) {",
		replacement: "\t\t\tif (true) {",
	},
	{
		file: CONTROLLER,
		name: "动作：思考打断时忘了标记作废（只\"停\"不\"丢\"）",
		anchor: "\t\t\tthis.discardCurrentTurn();\n\t\t\tawait this.cancelTurn();",
		replacement: "\t\t\tawait this.cancelTurn();",
	},
	{
		file: CONTROLLER,
		name: "接线：turn 号没接住（currentTurn 恒空 → 精确闸永不生效）",
		anchor: "\t\tonTurnStart: (payload) => this.handleTurnStart(payload),",
		replacement: "\t\tonTurnStart: () => this.handleTurnStart(),",
	},
	{
		file: CONTROLLER,
		name: "记录：handleTurnStart 没把号存下来（集合永远是空的）",
		anchor: "\t\tif (turn !== null && turn !== undefined) {\n\t\t\tthis.currentTurn = turn;\n\t\t}",
		replacement: "\t\tif (false) {\n\t\t\tthis.currentTurn = turn;\n\t\t}",
	},
	{
		file: CONTROLLER,
		name: "赛跑：新轮次开始顺手清标记（把闸拆在它最该生效的那一刻）",
		anchor: "\t\t// 标记的唯一合法清除点是 `handleTurnEnd` 判中并消费它（见那里）——\n\t\t// 由\"被丢弃那一轮真的收尾了\"这个事实来清，而不是由\"新一轮开始\"来猜。\n\t\tconst status = this.machine.get();",
		replacement:
			"\t\tthis.discardPending = false;\n\t\tthis.discardedTurns.clear();\n\t\tconst status = this.machine.get();",
	},
	{
		file: CONTROLLER,
		name: "开关：关麦开关失效（思考期环境噪声被当插话丢弃）",
		anchor: "\t\tif (status === STATES.THINKING && this.thinkListeningEnabled() && Date.now() >= this.thinkArmUntil) {",
		replacement: "\t\tif (status === STATES.THINKING && Date.now() >= this.thinkArmUntil) {",
	},
	{
		file: CONTROLLER,
		name: "语义：丢弃档也走 steer（需求 3 后半句整个失效）",
		anchor: "\t\t\tif (this.steerEnabled()) {\n\t\t\t\tthis.patch({ partial: `插话：${fragment}` });",
		replacement: "\t\t\tif (true) {\n\t\t\t\tthis.patch({ partial: `插话：${fragment}` });",
	},
	{
		file: CONTROLLER,
		name: "判据同源：`thinkListeningEnabled()` 与 listen-policy 漂移（麦开了分支没接）",
		anchor: "\t\treturn this.config.turn?.steerWhileThinking === true;",
		replacement: "\t\treturn false;",
	},
];

runMutationSuite({ files: [CONTROLLER], tests: TEST, mutations: MUTATIONS, unit: "处变红" });
