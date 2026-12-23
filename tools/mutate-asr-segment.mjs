#!/usr/bin/env node
/**
 * 负向对照：逐条破坏 V2.8 的「识别在途时不丢段」与「段数据不串」，验证回归**真的能抓住**。
 *
 * ## 为什么这条链路需要负向对照
 *
 * 用户反馈②是「语音接收比较慢，前几个语音会漏掉」。修法有两处，而**两处
 * 的失败都不出声**：
 *
 * | 破坏了什么 | 症状（不报错、不崩） |
 * |---|---|
 * | 把 `busy` 门加回来 | 又回到"识别在途时新段整段丢弃"——用户在第一句之后说的每一句都不存在；连 `dropped` 都不打，流水里干净得像没人说过话 |
 * | 段结束时不清账（不快照） | 段 A 的 `onSegmentReady` 读到段 B 的容器 → **整句话凭空消失**（比"延迟"隐蔽得多） |
 * | 补发数据不闭包固定容器 | `stop()` 补发的最后一块数据落进**下一段**，本段快照反为空 → 同上，而且只在真实浏览器（异步送达）下才现形 |
 * | 快照丢了音频只留统计 | 出站闸照旧跑，但送进识别的是空数组 → 静默 `return` |
 * | 未就绪也能起段（`wanted` 不查） | 停止监听后残留的 tick 仍会拉起录音器 → 麦克风关不干净 |
 * | 预热没接线 | 冷启动 2.8s 又顶回"用户说的第一句"上；用户侧完全无感 |
 *
 * 脚本对每个变异：改源码 → 跑指定测试 → 期望**出现失败** → 立刻还原。
 * `anchor` 必须在文件里**恰好出现一次**（否则报 ANCHOR-MISS 退出）——
 * 避免"变异静默没生效、对照假绿"（本项目踩过）。
 */
import { runMutationSuite } from "./_mutate-runner.mjs";

const ENGINE = "src/client/core/engines/http.js";
const CONTROLLER = "src/client/core/controller.js";
/** 跑**两个**测试：分段行为在 `asr-segment-overlap`，预热接线在 `local-asr`。 */
const TESTS = ["tests/asr-segment-overlap.test.mjs", "tests/local-asr.test.mjs"];

/**
 * 变异清单：每条 = 破坏一环，并指名它应该让哪些断言变红。
 */
const MUTATIONS = [
	{
		file: ENGINE,
		name: "丢段：把 `busy` 门加回来（识别在途时新段整段丢弃 → 「前几个语音会漏掉」原样回归）",
		anchor: "\t\tif (!this.pcmMode && this.recorder !== null) return;\n\t\tthis.inSpeech = true;",
		replacement: "\t\tif (this.busy || (!this.pcmMode && this.recorder !== null)) return;\n\t\tthis.inSpeech = true;",
	},
	{
		file: ENGINE,
		name: "串段：`ondataavailable` 不闭包固定容器（补发的数据落进下一段）",
		anchor: "\t\tconst segChunks = [];\n\t\tthis.chunks = segChunks;\n\t\tthis.recorder.ondataavailable = (event) => {\n\t\t\tif (event.data && event.data.size > 0) segChunks.push(event.data);\n\t\t};",
		replacement: "\t\tthis.chunks = [];\n\t\tthis.recorder.ondataavailable = (event) => {\n\t\t\tif (event.data && event.data.size > 0) this.chunks.push(event.data);\n\t\t};",
	},
	{
		file: ENGINE,
		name: "串段：段结束不快照（段 A 读到段 B 的容器 → 整句话凭空消失）",
		anchor: "\t\tconst snapshot = { chunks: this.chunks, stats: { ...this.segStats } };\n\t\trecorder.onstop = () => this.onSegmentReady(snapshot);",
		replacement: "\t\trecorder.onstop = () => this.onSegmentReady();",
	},
	{
		file: ENGINE,
		name: "串段：快照只留统计不留音频（送进识别的是空数组 → 静默 return）",
		anchor: "\t\tconst snapshot = { chunks: this.chunks, stats: { ...this.segStats } };",
		replacement: "\t\tconst snapshot = { chunks: [], stats: { ...this.segStats } };",
	},
	{
		file: ENGINE,
		name: "出站闸：为了'不丢段'把这层闸一起拆掉（恒定背景音也送去识别）",
		anchor: "\t\tif (\n\t\t\tdynamicRange !== null &&\n\t\t\t(stats.speechFrames < minFrames || dynamicRange < minDynRange)\n\t\t) {",
		replacement: "\t\tif (false) {",
	},
	{
		file: CONTROLLER,
		name: "预热：`start()` 不再触发预热（冷启动又顶回用户说的第一句上）",
		anchor: "\t\tif (this.snapshot.engine === \"sensevoice\" || this.snapshot.engine === \"http\") {\n\t\t\tvoid this.warmAsr();\n\t\t}",
		replacement: "\t\tif (false) {\n\t\t\tvoid this.warmAsr();\n\t\t}",
	},
	{
		file: CONTROLLER,
		name: "预热：`warmAsr()` 不留流水（断了之后用户侧完全无感，也无法排障）",
		anchor: "\t\tthis.asrWarmLog.push({\n\t\t\tat: Date.now(),\n\t\t\tengine: result?.engine ?? engine,",
		replacement: "\t\tthis.asrWarmLog.push({});\n\t\tif (false) this.asrWarmLog.push({\n\t\t\tat: Date.now(),\n\t\t\tengine: result?.engine ?? engine,",
	},
];

runMutationSuite({ files: [ENGINE, CONTROLLER], tests: TESTS, mutations: MUTATIONS, unit: "处变红" });
