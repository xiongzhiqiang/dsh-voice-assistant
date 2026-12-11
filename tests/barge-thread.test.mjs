/**
 * V2.6 阶段 1：文本级打断 + 话头快照的单测。
 *
 * 这组断言刻意覆盖三层，缺一层就会出现"看起来能打断"的假绿：
 *   1. 状态机：speaking + interrupt → active（否则播报停了但状态卡死）；
 *   2. 监听策略：speaking + barge → 开麦、常规档（否则根本听不到插话）；
 *   3. 控制器：真实 `handleFinal` → 取消播报 + 存快照 + 续话提示进润色。
 */
import { STATES, EVENTS, BARGE_ARM_MS } from "../src/client/core/constants.js";
import { nextState } from "../src/client/core/machine.js";
import { listeningPolicy } from "../src/client/core/listen-policy.js";
import {
	createThreadMemory, isResumeIntent, makeResumeHint, THREAD_MEMORY_KEY,
} from "../src/client/core/thread-memory.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── ① 状态机 ──────────────────────────────────────────────────────────
check("speaking + interrupt → active", nextState(STATES.SPEAKING, EVENTS.INTERRUPT), STATES.ACTIVE);
check("active + interrupt 保持 active", nextState(STATES.ACTIVE, EVENTS.INTERRUPT), STATES.ACTIVE);
// V2.6：思考期开口 = 丢弃该思考（`agent.steer` 为假那一档）。落到「正在听」，
// 让这句新话进正常轮次门槛、作为**新一轮**重新提交。
check("thinking + interrupt → active（思考被打断即丢弃）", nextState(STATES.THINKING, EVENTS.INTERRUPT), STATES.ACTIVE);
// 反向钉住：`steer=true` 那一档**不**发 INTERRUPT（只注入、不迁移），
// 所以这张表里出现 INTERRUPT→ACTIVE 只服务"丢弃"这一种语义。
check("thinking + reply 仍直接播报（正常路径不受影响）", nextState(STATES.THINKING, EVENTS.REPLY), STATES.SPEAKING);
check("thinking + error 仍回 active（失败路径不受影响）", nextState(STATES.THINKING, EVENTS.ERROR), STATES.ACTIVE);

// ── ② 监听策略 ────────────────────────────────────────────────────────
check("播报中默认仍关麦（老行为）", listeningPolicy({ status: "speaking" }), { listen: false, wake: false });
check("播报中开 barge：开麦 + 常规档", listeningPolicy({ status: "speaking", barge: true }), {
	listen: true,
	wake: false,
});
// V2.6：思考期默认**开麦**（`steerWhileThinking` 默认真）—— 否则思考期
// 被打断这件事根本听不到，"丢弃该思考"无从触发。
check("思考中默认关麦（steer 未开时）", listeningPolicy({ status: "thinking" }), { listen: false, wake: false });
check("思考中开 steer：开麦 + 常规档", listeningPolicy({ status: "thinking", steer: true }), {
	listen: true,
	wake: false,
});
check("barge 武装延迟常量是 500ms", BARGE_ARM_MS, 500);

// ── ③ 话头账本（纯函数 + 存储替身）───────────────────────────────────
function memoryStorage() {
	const map = new Map();
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(key, String(value)),
		removeItem: (key) => map.delete(key),
		_keys: () => [...map.keys()],
	};
}

{
	const storage = memoryStorage();
	const mem = createThreadMemory({ storage, now: () => 1000 });
	check("没有快照时不该有话头", mem.has("s1"), false);
	check("空快照不写入", mem.capture({ sessionId: "s1", spokenText: "" }), false);
	check("写入快照成功", mem.capture({
		sessionId: "s1", answer: "第一段。第二段。", spokenText: "第一段。", cutText: "第一段。", cutChunkIndex: 0,
	}), true);
	check("key 与 xfv:v1 同族且按会话分桶", storage._keys(), [`${THREAD_MEMORY_KEY}s1`]);
	check("读回完整快照", mem.load("s1"), {
		sessionId: "s1", answer: "第一段。第二段。", spokenText: "第一段。", cutText: "第一段。", cutChunkIndex: 0, at: 1000,
	});
	check("另一个会话读不到", mem.has("s2"), false);
	check("消费一次即消失 · 第一次", mem.consume("s1")?.spokenText, "第一段。");
	check("消费一次就没了", mem.has("s1"), false);
	check("再消费返回 null", mem.consume("s1"), null);
}
{
	// TTL：过期快照绝不能接到下一轮，否则昨天的话头串到今天。
	const storage = memoryStorage();
	let clock = 1000;
	const mem = createThreadMemory({ storage, now: () => clock, ttlMs: 500 });
	mem.capture({ sessionId: "s1", spokenText: "旧话头" });
	clock = 1600;
	check("超过 TTL 后快照失效", mem.has("s1"), false);
}
{
	// 坏数据 / 存储抛错都不能把主链路带崩。
	const broken = { getItem: () => "{", setItem: () => { throw new Error("denied"); }, removeItem: () => {} };
	const mem = createThreadMemory({ storage: broken });
	check("坏数据当作没有快照", mem.has("s1"), false);
	check("写盘失败不影响主链路", mem.capture({ sessionId: "s1", spokenText: "x" }), false);
}

// ── 续话意图：只认短句，不能把新指令吞成续话 ─────────────────────────
for (const text of ["继续", "接着", "接着说", "请继续。", "继续说吧", "还没说完", "然后呢？", "你继续"]) {
	check(`续话意图「${text}」`, isResumeIntent(text), true);
}
for (const text of ["继续派单给 coder", "继续查一下任务 7 的进度", "今天天气怎么样", "确认", ""]) {
	check(`不是续话「${text}」`, isResumeIntent(text), false);
}
{
	const hint = makeResumeHint({ answer: "第一段。第二段。", spokenText: "第一段。" }, "继续");
	check("提示含已念部分", hint.includes("第一段。"), true);
	check("提示含未念部分", hint.includes("第二段。"), true);
	check("提示含用户新话", hint.includes("继续"), true);
	check("提示明确不要复述", hint.includes("不要重复"), true);
	check("没有快照时不产提示", makeResumeHint(null, "继续"), "");
}

// ── ④ 控制器：真实 handleFinal 走一遍打断 ─────────────────────────────
const { VoiceController } = await import("../src/client/core/controller.js");

function makeController({ barge = true, steer = true, steerWhileThinking = false } = {}) {
	globalThis.localStorage = memoryStorage();
	const spoken = [];
	const commands = [];
	const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
	const controller = new VoiceController({
		ctx,
		config: {
			asr: { engine: "none", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "小凤", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-test", steer, rootPreset: "none", memory: { global: false } },
			session: { mode: "persistent" },
			turn: { silenceMs: 3000, echoGuard: true, barge, steerWhileThinking },
			tasks: { announce: false, confirmWindowMs: 600000 },
		},
	});
	// 只替 IO 缝：引擎与播报器，不替被测逻辑。
	controller.engine = {
		wanted: true,
		start() { this.wanted = true; },
		stop() { this.wanted = false; this.stops = (this.stops ?? 0) + 1; },
		reset() {},
		setWakeMode() {},
	};
	let cancels = 0;
	controller.speaker.speak = async (text) => {
		controller.speaker.onStart(text);
		controller.speaker.onChunk(String(text).split("。")[0] + "。", 0);
		spoken.push(text);
		return { spoken: true, reason: "stub" };
	};
	controller.speaker.cancel = () => { cancels += 1; };
	controller.runCommand = async (text, options = {}) => {
		commands.push({ text, resumeHint: options.resumeHint ?? "" });
	};
	// 状态机起点是 off，先走到 standby 才能测唤醒后的链路。
	controller.machine.send(EVENTS.START);
	return { controller, spoken, commands, cancels: () => cancels };
}

{
	const { controller, commands, cancels } = makeController({ barge: true });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.AGENT_MESSAGE);
	controller.speaker.onStart("第一段。第二段。");
	controller.recordSpokenChunk("第一段。", 0);
	controller.bargeArmUntil = 0;
	check("前置：确实在播报态", controller.machine.get(), STATES.SPEAKING);
	await controller.handleFinal("等一下，我插一句");
	check("插话：播报被取消", cancels(), 1);
	check("插话：状态进正在听", controller.machine.get(), STATES.ACTIVE);
	check("插话：麦克风保持开着", controller.engine.wanted, true);
	check("插话：原话进了新一轮门槛", controller.turnGate.text, "等一下，我插一句");
	check("插话：记了诊断流水", controller.bargeLog.length, 1);
	const saved = controller.threadMemory.load("s-test");
	check("插话：存下已念前缀", saved?.spokenText, "第一段。");
	check("插话：完整回答也存了", saved?.answer, "第一段。第二段。");

	await controller.handleTurnCommit({ text: "继续", reason: "manual" });
	check("续话：走了一次 runCommand", commands.length, 1);
	check("续话：原话仍是「继续」", commands[0]?.text, "继续");
	check("续话：提示里带已念断点", String(commands[0]?.resumeHint).includes("第一段。"), true);
	check("续话：提示里带用户新话", String(commands[0]?.resumeHint).includes("继续"), true);
	check("续话：快照被消费掉（不会二次注入）", controller.threadMemory.has("s-test"), false);
	check("续话：不会误记第二次打断", cancels(), 1);
	controller.dispose();
}

{
	// 负向对照：barge 关掉时必须退回旧的"播报即关麦"。
	const { controller, cancels } = makeController({ barge: false });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.AGENT_MESSAGE);
	controller.bargeArmUntil = 0;
	await controller.handleFinal("等一下，我插一句");
	check("关掉 barge：仍在播报态", controller.machine.get(), STATES.SPEAKING);
	check("关掉 barge：关麦", controller.engine.wanted, false);
	check("关掉 barge：不取消播报", cancels(), 0);
	check("关掉 barge：不存话头", controller.threadMemory.has("s-test"), false);
	controller.dispose();
}

{
	// 回声对照：助手刚念过的短句被录回来，不该把自己的播报打断。
	const { controller, cancels } = makeController({ barge: true });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.AGENT_MESSAGE);
	controller.speaker.onStart("我在这里。");
	controller.recordSpokenChunk("我在这里。", 0);
	controller.bargeArmUntil = 0;
	controller.echoGuard.remember("我在这里。");
	await controller.handleFinal("我在这里。");
	check("短回声：不打断", cancels(), 0);
	check("短回声：状态仍是播报", controller.machine.get(), STATES.SPEAKING);
	controller.dispose();
}

// ── ⑤ 思考期打断：两档语义（steer 优先 / 打断丢弃）────────────────────
//
// 这是需求 3 的后半句「**思考打断就丢弃该思考**」。要覆盖两件事：
//   a) `steer=false` 档：开口即丢弃 —— 但丢弃必须**丢干净**，
//      被 cancel 那一轮的 `turn/end` 若随后到达，绝不许再播报；
//   b) `steer=true` 档：开口是"插话纠偏"，注入当前 turn、**不**丢弃。
// b) 是 a) 的负向对照：证明这里不是"思考期一律掐断"。
{
	// a) 打断丢弃 + 丢弃闸：精确匹配 turn 号
	const { controller, cancels } = makeController({ steerWhileThinking: true, steer: false });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	// 走真实接线（session → onTurnStart → handleTurnStart）把 turn 号送进来。
	controller.session.handleEvent({ type: "turn/start", data: { turn: 7 } });
	check("前置：turn 号已记进控制器", controller.currentTurn, 7);
	controller.thinkArmUntil = 0;
	// 播报器替身：记下每一段真的被念出来的文本。
	const spokenTexts = [];
	controller.speaker.speak = async (text) => {
		spokenTexts.push(text);
		return { spoken: true, reason: "stub" };
	};
	check("前置：确实在思考态", controller.machine.get(), STATES.THINKING);

	await controller.handleFinal("等一下，我说的是另一个");
	check("打断丢弃：状态进正在听", controller.machine.get(), STATES.ACTIVE);
	check("打断丢弃：记了诊断流水", controller.bargeLog.at(-1)?.from, "thinking");
	check("打断丢弃：新话进了新一轮门槛", controller.turnGate.text, "等一下，我说的是另一个");
	check("打断丢弃：播报被取消", cancels(), 1);
	check("打断丢弃：已标记该轮作废", controller.discardedTurns.has(7), true);

	// ★ 核心断言：被丢弃那一轮的回答**不许**被念出来。
	await controller.handleTurnEnd({ text: "这是被丢弃的思考产出的答案", reason: null, turn: 7 });
	check("被丢弃那一轮的 turn/end 不播报", spokenTexts.length, 0);
	check("被丢弃那一轮不推进状态机", controller.machine.get(), STATES.ACTIVE);
	check("被丢弃那一轮不进历史", controller.snapshot.history.length, 0);
	check("作废标记消费一次即删（不长期挂着）", controller.discardedTurns.has(7), false);
	check("兜底闸也随之清掉", controller.discardPending, false);

	// 负向对照：**别的** turn 号的回答必须照常播报 —— 否则这道闸
	// 就成了"一次打断之后助手从此哑掉"，比原缺陷更坏。
	await controller.handleTurnEnd({ text: "新一轮的正常回答", reason: null, turn: 8 });
	check("无关轮次照常播报（闸是精确的，不是一律静音）", spokenTexts, ["新一轮的正常回答"]);
	check("无关轮次正常推进到播报结束", controller.machine.get(), STATES.ACTIVE);
	controller.dispose();
}
{
	// a2) 无 turn 号时的兜底闸（测试缝 / 老宿主走这条）
	const { controller } = makeController({ steerWhileThinking: true, steer: false });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	controller.thinkArmUntil = 0;
	const spokenTexts = [];
	controller.speaker.speak = async (text) => {
		spokenTexts.push(text);
		return { spoken: true, reason: "stub" };
	};
	await controller.handleFinal("打断一下");
	check("无号场景已标记兜底闸", controller.discardPending, true);
	await controller.handleTurnEnd({ text: "被丢弃的答案", reason: null, turn: null });
	check("无号兜底：被丢弃那一轮不播报", spokenTexts.length, 0);
	check("无号兜底：消费一次即清", controller.discardPending, false);
	// 第二次无号 turn/end 是**新一轮**的正常回答，必须播报。
	await controller.handleTurnEnd({ text: "这一句该念", reason: null, turn: null });
	check("无号兜底只吃一次，下一句正常播报", spokenTexts, ["这一句该念"]);
	controller.dispose();
}
{
	// a3) 兜底闸必须**会超期自废**：不能让一个陈旧标记把后来的正常回答吞掉。
	//     这是"静默吞回答"这一类最坏失败的直接防线。
	const { controller } = makeController({ steerWhileThinking: true, steer: false });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	controller.thinkArmUntil = 0;
	const spokenTexts = [];
	controller.speaker.speak = async (text) => {
		spokenTexts.push(text);
		return { spoken: true, reason: "stub" };
	};
	await controller.handleFinal("打断一下");
	check("超期前已标记", controller.discardPending, true);
	// 把标记时刻**人为挪到很久以前**（不改被测的时限常量，只改"现在"）。
	controller.discardPendingAt = Date.now() - 60000;
	await controller.handleTurnEnd({ text: "迟到的回答", reason: null, turn: null });
	check("超期标记不认账：迟到的正常回答照常播报", spokenTexts, ["迟到的回答"]);
	controller.dispose();
}
{
	// a4) 真机赛跑：被丢弃那轮的 `turn/end` **比新一轮的 `turn/start` 更晚**到达。
	//
	// 这是本项目实际踩过的那处缺陷：`handleTurnStart` 里"顺手清理旧标记"
	// 看起来完全合理（新一轮开始了、旧的当然过期了），但真机上的赛道是
	//   用户打断 → 标记丢弃 N → 用户新话提交 → `turn/start` N+1（清标记）
	//   → N 的 `turn/end` 才到（标记没了）→ **把被丢弃的答案念了出来**。
	// 所以必须钉住：新轮次开始**不许**清理旧标记，唯一合法清除点是
	// `handleTurnEnd` 判中并消费。没有这条断言，"顺手清理"这个改动不会被抓。
	const { controller } = makeController({ steerWhileThinking: true, steer: false });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	controller.session.handleEvent({ type: "turn/start", data: { turn: 11 } });
	controller.thinkArmUntil = 0;
	const spokenTexts = [];
	controller.speaker.speak = async (text) => {
		spokenTexts.push(text);
		return { spoken: true, reason: "stub" };
	};
	await controller.handleFinal("停一下，我说错了");
	check("赛跑前置：已标记作废 turn 11", controller.discardedTurns.has(11), true);

	// 新一轮先到（用户新话提交后宿主开新 turn）—— 此处**不许**清旧标记。
	controller.session.handleEvent({ type: "turn/start", data: { turn: 12 } });
	check("赛跑：新轮次开始不清理旧标记", controller.discardedTurns.has(11), true);
	check("赛跑：新轮次开始也不清兜底闸", controller.discardPending, true);

	// 被丢弃那一轮的收尾**后到**，仍然必须被拦下。
	await controller.handleTurnEnd({ text: "被丢弃的答案（迟到）", reason: null, turn: 11 });
	check("赛跑：迟到的被丢弃回答不播报", spokenTexts.length, 0);
	check("赛跑：作废标记此时才被消费", controller.discardedTurns.has(11), false);

	// 新一轮自己的回答照常播报（闸只吃被标记那一轮）。
	await controller.handleTurnEnd({ text: "新一轮的回答", reason: null, turn: 12 });
	check("赛跑：新一轮回答照常播报", spokenTexts, ["新一轮的回答"]);
	controller.dispose();
}
{
	// b) `steer=true` 档：插话注入、**不**丢弃（负向对照）
	const { controller, cancels } = makeController({ steerWhileThinking: true, steer: true });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	controller.session.handleEvent({ type: "turn/start", data: { turn: 9 } });
	const steered = [];
	controller.session.steer = async (text) => {
		steered.push(text);
		return true;
	};
	controller.thinkArmUntil = 0;
	await controller.handleFinal("记得带上 hg38");
	check("插话档：话被 steer 进当前 turn", steered, ["记得带上 hg38"]);
	check("插话档：仍在思考态（没被打断）", controller.machine.get(), STATES.THINKING);
	check("插话档：不丢弃该轮", controller.discardedTurns.has(9), false);
	check("插话档：不取消播报", cancels(), 0);
	check("插话档：不记打断流水", controller.bargeLog.length, 0);
	controller.dispose();
}
{
	// c) 思考期**关麦**（`steerWhileThinking:false`）：听到了也不该有动作。
	//    这条钉住"开麦开关真的控制这条分支"，而不是"反正都会处理"。
	const { controller, cancels } = makeController({ steerWhileThinking: false, steer: false });
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	controller.thinkArmUntil = 0;
	await controller.handleFinal("思考期说的这句");
	check("关麦档：仍在思考态", controller.machine.get(), STATES.THINKING);
	check("关麦档：不取消播报", cancels(), 0);
	check("关麦档：不标记丢弃", controller.discardedTurns.size, 0);
	check("关麦档：不记打断流水", controller.bargeLog.length, 0);
	controller.dispose();
}

// ── ⑥ 宿主润色：断点提示必须进系统提示，而不是混进用户原话 ──────────
await (async () => {
	const { polishWithModel } = await import("../lib/polish.js");
	let system = "";
	let userText = "";
	const llm = {
		stream({ system: s, messages }) {
			system = String(s ?? "");
			userText = String(messages?.[0]?.content?.[0]?.text ?? "");
			return (async function* () {
				yield { type: "text-delta", text: "接着说。" };
			})();
		},
	};
	const ctx = { get: (name) => (name === "llm" ? llm : undefined) };
	const config = { polish: { style: "clean", timeoutMs: 2000 } };
	const hint = "助手已经念出「第一段」，用户说继续。";
	const out = await polishWithModel(ctx, config, "继续", { provider: "p", model: "m" }, hint);
	check("断点提示进了系统提示", system.includes("第一段"), true);
	check("系统提示明确不许复述断点", system.includes("不要复述"), true);
	check("用户原话仍是定界符里的「继续」", userText.includes("继续") && !userText.includes("第一段"), true);
	check("润色输出仍是正文", out, "接着说。");

	system = "";
	await polishWithModel(ctx, config, "继续", { provider: "p", model: "m" });
	check("没有断点时不污染系统提示", system.includes("断点"), false);
})();

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const row of failures) console.error(`  - ${row.name}: ${JSON.stringify(row.actual)} ≠ ${JSON.stringify(row.expected)}`);
	process.exitCode = 1;
} else {
	console.log("\nV2.6 阶段 1 打断与话头回归全部通过 ✓");
}
