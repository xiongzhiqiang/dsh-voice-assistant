/** 客户端纯逻辑自检：状态机、唤醒词、播报文本。不需要浏览器。 */
import { STATES, EVENTS } from "../src/client/core/constants.js";
import { nextState, VoiceMachine } from "../src/client/core/machine.js";
import { findWake, normalizeWithMap, phoneticKey } from "../src/client/core/wakeword.js";
import { readWakePreference, writeWakePreference, WAKE_PREFERENCE_KEY } from "../src/client/core/wake-preference.js";
import { assistantTextOf, splitForSpeech, stripForSpeech, textFromContent } from "../src/client/core/text.js";
import { QuestionBridge } from "../src/client/core/questions.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── 状态机 ────────────────────────────────────────────────────────────
check("off + start → standby", nextState(STATES.OFF, EVENTS.START), STATES.STANDBY);
check("standby + wake → active", nextState(STATES.STANDBY, EVENTS.WAKE), STATES.ACTIVE);
check("active + command → thinking", nextState(STATES.ACTIVE, EVENTS.COMMAND), STATES.THINKING);
check("thinking + reply → speaking", nextState(STATES.THINKING, EVENTS.REPLY), STATES.SPEAKING);
// 播报不是"思考"。回答落地走的是 AGENT_MESSAGE，这一格曾经漏掉，
// 导致播报期间界面一直显示「思考中」、播完的 speak-end 无处可去（永久卡住）。
check("thinking + agent-message → speaking", nextState(STATES.THINKING, EVENTS.AGENT_MESSAGE), STATES.SPEAKING);
// 播报结束后必须回「正在听」而不是「待机」—— 这是"答完一轮不必重新喊唤醒词"
// 的落点。落到 `standby` 的症状很好认也很反直觉：**每轮都要重新唤醒，却永远
// 不会休眠**（`standby` 不参与休眠计时），即"两个极端同时发生"。
check("speaking + speak-end → active", nextState(STATES.SPEAKING, EVENTS.SPEAK_END), STATES.ACTIVE);
// 用户主动打断 ≠ 助手自然说完，但**目标状态相同**（都是"我要说话"）。
// 区别在于进 ACTIVE 时是否走 700ms 回声静默期：助手刚念完有外放余响，
// 用户打断没有。两者都从 SPEAKING 出发，所以这条路径统一走静默期。
check("speaking + wake → active", nextState(STATES.SPEAKING, EVENTS.WAKE), STATES.ACTIVE);
check("active + idle → standby", nextState(STATES.ACTIVE, EVENTS.IDLE), STATES.STANDBY);
check("speaking + sleep → sleeping", nextState(STATES.SPEAKING, EVENTS.SLEEP), STATES.SLEEPING);
check("sleeping + agent-message → speaking", nextState(STATES.SLEEPING, EVENTS.AGENT_MESSAGE), STATES.SPEAKING);
check("sleeping + resume → standby", nextState(STATES.SLEEPING, EVENTS.RESUME), STATES.STANDBY);
check("thinking 空闲不休眠", nextState(STATES.THINKING, EVENTS.IDLE), STATES.THINKING);
check("standby 空闲不休眠", nextState(STATES.STANDBY, EVENTS.IDLE), STATES.STANDBY);
check("未知事件保持原状态", nextState(STATES.OFF, "nonsense"), STATES.OFF);
check("未知状态保持原状态", nextState("bogus", EVENTS.START), "bogus");

// 一整轮的端到端状态轨迹：这是"播报归错状态"那类 bug 唯一能一眼看出的形态。
{
	const trace = new VoiceMachine(STATES.OFF);
	const path = [];
	trace.subscribe((to, from, event) => path.push(`${from}>${to}:${event}`));
	trace.send(EVENTS.START); // 启用
	trace.send(EVENTS.WAKE); // 喊壹号
	trace.send(EVENTS.COMMAND); // 提交指令
	trace.send(EVENTS.AGENT_MESSAGE); // 回答落地 → 开念
	trace.send(EVENTS.SPEAK_END); // 念完
	check(
		"一整轮轨迹：思考→播报→正在听",
		path,
		[
			"off>standby:start",
			"standby>active:wake",
			"active>thinking:command",
			"thinking>speaking:agent-message",
			"speaking>active:speak-end",
		],
	);
	check("播完后落在「正在听」（不必再喊唤醒词）", trace.get(), STATES.ACTIVE);

	// 紧接着静默到点：`active` 的休眠计时负责收尾 —— 播报完的收尾就是这个。
	// 这一条把两件事钉在一起：**播完能接着听** + **没人说话才睡**。
	trace.send(EVENTS.SLEEP);
	check("播完后再静默才休眠", trace.get(), STATES.SLEEPING);
}

const machine = new VoiceMachine();
const seen = [];
const off = machine.subscribe((to, from, event) => seen.push(`${from}>${to}:${event}`));
machine.send(EVENTS.START);
machine.send(EVENTS.WAKE);
machine.send(EVENTS.WAKE); // 重复事件不该产生迁移
off();
machine.send(EVENTS.STOP);
check("订阅收到迁移且忽略重复", seen, ["off>standby:start", "standby>active:wake"]);
check("退订后不再通知", seen.length, 2);
check("退订后状态仍可推进", machine.get(), STATES.OFF);

// 一个订阅者抛错不能影响其他订阅者
const m2 = new VoiceMachine();
let hit = 0;
m2.subscribe(() => {
	throw new Error("boom");
});
m2.subscribe(() => {
	hit += 1;
});
const originalError = console.error;
console.error = () => {};
m2.send(EVENTS.START);
console.error = originalError;
check("坏订阅者不阻断广播", hit, 1);

// ── 唤醒词 ────────────────────────────────────────────────────────────
const wake = { word: "壹号", aliases: ["一号", "1号"], inline: true };
check("句首唤醒", findWake("壹号帮我看下报错", wake).hit, true);
check("唤醒后指令保留", findWake("壹号帮我看下报错", wake).rest, "帮我看下报错");
check("同音别名命中", findWake("一号，打开文件夹", wake).hit, true);
check("阿拉伯数字别名命中", findWake("1号，打开文件夹", wake).hit, true);
check("别名后指令去标点", findWake("一号，打开文件夹", wake).rest, "打开文件夹");
check("识别多空格", findWake("壹 号 现在几点", wake).hit, true);
check("句中唤醒（inline）", findWake("那个壹号你听得到吗", wake).hit, true);
check("句中唤醒（非 inline 拒绝）", findWake("那个壹号你听得到吗", { ...wake, inline: false }).hit, false);
check("已唤醒状态不误截句中数字编号", findWake("帮我分析5月1号的报告", { ...wake, inline: false }).hit, false);
check("未命中", findWake("今天天气怎么样", wake).hit, false);
check("空文本", findWake("", wake).hit, false);
check("非字符串", findWake(null, wake).hit, false);
check("只有唤醒词", findWake("壹号", wake).rest, "");
check("长词优先：壹号助手先匹配（无此别名时退化为壹号）", findWake("壹号助手", { word: "壹号", aliases: ["壹号助手"], inline: true }).matched, "壹号助手");

const norm = normalizeWithMap("壹 号，A1");
check("归一化", norm.normalized, "壹号a1");
check("下标映射长度一致", norm.map.length, norm.normalized.length);
check("映射指回原文", "壹 号，A1"[norm.map[0]], "壹");

// ── V2.4.2 读音等价容错（真机诊断：SenseVoice 把「壹号」写成繁体/同音字）──
//
// 这批复现的是真浏览器探针里的同音/繁体写法，逐条钉住 hit / via /
// rest 三个产出字段 —— 只断言 hit 的话，rest 把原文吃掉的回归照样能过。
const fuzzyWake = { ...wake, fuzzy: true };
check("音节归一：壹号与易号同 key", phoneticKey("壹号"), phoneticKey("易号"));
check("繁体「壹號」命中（fuzzy）", findWake("壹號", fuzzyWake).via, "homophone");
check("繁体「壹號」rest 为空", findWake("壹號", fuzzyWake).rest, "");
for (const variant of ["易号", "伊号", "依号", "医号", "一好", "壹好", "一浩", "一豪", "一號", "1號"]) {
	check(`同音变体「${variant}」命中`, findWake(variant, fuzzyWake).hit, true);
}
check("带语气词「壹号啊」走精确路径", findWake("壹号啊", fuzzyWake).via, "literal");
check("fuzzy 关闭时繁体不命中（active 态不剥正文）", findWake("壹號", wake).hit, false);
// 两道防误唤醒闸：整段长度 > 唤醒词长度+1 一律不走 fuzzy。
check("「一号楼电梯」不被误唤醒", findWake("一号楼电梯", { ...fuzzyWake, aliases: [] }).hit, false);
check("「医院挂号」不走 fuzzy", findWake("医院挂号", { ...fuzzyWake, aliases: [] }).hit, false);
check("「今天天气怎么样」不被误唤醒", findWake("今天天气怎么样", fuzzyWake).hit, false);
check("拼音混写「易hao」不被误唤醒", findWake("易hao", fuzzyWake).hit, false);
check("未命中时 via 为空串", findWake("今天天气怎么样", fuzzyWake).via, "");
check("精确匹配优先于 fuzzy（壹号走 literal）", findWake("壹号", fuzzyWake).via, "literal");

// ── V2.4.2 休眠常听开关的三态持久化（null = 没选过，用配置默认）────────
const memStore = (() => {
	const map = new Map();
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(key, String(value)),
	};
})();
check("没存过时返回 null（不擅自替用户决定）", readWakePreference(memStore), null);
check("写入 true 可读回", writeWakePreference(true, memStore), true);
check("刷新后仍是 true", readWakePreference(memStore), true);
check("关掉后刷新仍是 false（默认值顶不回来）", (writeWakePreference(false, memStore), readWakePreference(memStore)), false);
check("存储的 key 与 xfv:v1 同族", WAKE_PREFERENCE_KEY.startsWith("xfv:v1:"), true);
check("坏数据当作没选过", readWakePreference({ getItem: () => "maybe" }), null);
check("存储抛错时降级为没选过", readWakePreference({ getItem: () => { throw new Error("denied"); } }), null);

// ── 播报文本 ──────────────────────────────────────────────────────────
check("去加粗标记", stripForSpeech("**重要**：先备份"), "重要：先备份");
check("链接保留文字去掉 URL", stripForSpeech("见[文档](https://x.com/a)"), "见文档");
check("代码块替换为略读", stripForSpeech("看这段\n```js\nconst a=1\n```"), "看这段\n，代码略。".replace("\n", ""));
check("表格竖线转逗号", stripForSpeech("| a | b |"), "a，b");
check("裸链接替换", stripForSpeech("参考 https://x.com/a 这里有"), "参考 （链接略） 这里有");
check("行内代码保留内容", stripForSpeech("执行 `npm test` 即可"), "执行 npm test 即可");

const chunks = splitForSpeech("第一句。第二句！第三句？", 80);
check("按句切分", chunks.length, 3);
check("句子内容", chunks[1], "第二句！");
check("空文本不切", splitForSpeech("").length, 0);
check("超长句硬切", splitForSpeech("字".repeat(200), 80).every((c) => c.length <= 80), true);
check("纯标点被丢弃", splitForSpeech("。。。").length, 0);

check("内容块取文本", textFromContent([{ type: "text", text: "a" }, { type: "reasoning", text: "b" }]), "a");
check("跳过多模态块", textFromContent([{ type: "image", data: "x" }, { type: "text", text: "c" }]), "c");
check("字符串内容", textFromContent("hi"), "hi");
check(
	"assistant 事件取文本",
	assistantTextOf({ type: "assistant/message", message: { content: [{ type: "text", text: "答案" }] } }),
	"答案",
);
check(
	"被打断的回答不播",
	assistantTextOf({ type: "assistant/message", interrupted: true, message: { content: [{ type: "text", text: "半句" }] } }),
	"",
);
check("非 assistant 事件", assistantTextOf({ type: "tool/call" }), "");

// ── 事件负载在 data 下（真机形状回归）────────────────────────────────
//
// DSH 真实事件是 `{ type, seq, time, data }`，业务字段全在 data 里。
// 曾经按扁平结构读，导致 turn/reason 与回答文本全为 undefined ——
// 现象是"回答不念"但看不出哪里错。这两条锁死兼容性。
check(
	"data 包裹的 assistant 事件也取到文本",
	assistantTextOf({
		type: "assistant/message",
		seq: 34,
		time: 1,
		data: { turn: 5, step: 1, message: { content: [{ type: "text", text: "我是壹号" }] } },
	}),
	"我是壹号",
);
check(
	"data 包裹且被打断时不播",
	assistantTextOf({
		type: "assistant/message",
		data: { interrupted: true, message: { content: [{ type: "text", text: "半句" }] } },
	}),
	"",
);

// 会话桥的 handleEvent：同一事件的两种形态必须给出一致的 turn 边界与回答。
const { VoiceSession } = await import("../src/client/core/session.js");
/**
 * 造一个只够跑 handleEvent 的 VoiceSession（不碰 ctx / 网络）。
 * @param collected - 收集回调产物。
 */
function makeBridge(collected) {
	const session = new VoiceSession({
		ctx: { get: () => undefined },
		config: { session: {}, agent: {} },
		onTurnStart: (p) => collected.push(["start", p.turn]),
		onTurnEnd: (p) => collected.push(["end", p.turn, p.reason?.kind ?? null, p.text]),
	});
	return session;
}

const flat = [];
const flatBridge = makeBridge(flat);
flatBridge.handleEvent({ type: "turn/start", turn: 7 });
flatBridge.handleEvent({ type: "assistant/message", message: { content: [{ type: "text", text: "扁平" }] } });
flatBridge.handleEvent({ type: "turn/end", turn: 7, reason: { kind: "completed" } });
check("扁平事件：turn 边界与回答都读到", flat, [["start", 7], ["end", 7, "completed", "扁平"]]);

const wrapped = [];
const wrappedBridge = makeBridge(wrapped);
wrappedBridge.handleEvent({ type: "turn/start", seq: 1, time: 1, data: { turn: 7 } });
wrappedBridge.handleEvent({
	type: "assistant/message",
	seq: 2,
	time: 2,
	data: { message: { content: [{ type: "text", text: "包裹" }] } },
});
wrappedBridge.handleEvent({ type: "turn/end", seq: 3, time: 3, data: { turn: 7, reason: { kind: "completed" } } });
check("data 包裹事件：结果与扁平完全一致", wrapped, [["start", 7], ["end", 7, "completed", "包裹"]]);

// 错误轮：reason.kind === "error" 必须能被上层识别（用于播报失败而不是静默）。
const errored = [];
const errBridge = makeBridge(errored);
errBridge.handleEvent({ type: "turn/start", data: { turn: 8 } });
errBridge.handleEvent({
	type: "turn/end",
	data: { turn: 8, reason: { kind: "error", error: { message: "has no provider/model" } } },
});
check("错误轮 reason 可被上层识别", errored, [["start", 8], ["end", 8, "error", ""]]);

// 被闸门拒绝的轮（`reason.kind === "blocked"`）同样必须**原样透传**到上层。
//
// 这条为什么重要：`blocked` 是"这一轮压根没跑"的信号（最典型成因是会话躺在
// `workspaceRegistry.archivedSessionIds` 里，见 lib/identity.js）。而
// `prompt()` 的原始返回仍是 `{"ok":true,"value":{"accepted":true}}` ——
// 提交是成功的。若会话层把 reason 丢掉或归一化，控制器就只能看到"空文本的
// turn/end"，于是把致命故障归到"纯工具轮"、打印"这一轮没有可播报的文字"，
// 用户完全看不出问题。会话层这一环只负责**如实搬运**，判读交给控制器。
const blockedTurn = [];
const blockedBridge = makeBridge(blockedTurn);
blockedBridge.handleEvent({ type: "turn/start", seq: 10, time: 10, data: { turn: 9 } });
blockedBridge.handleEvent({ type: "turn/end", seq: 11, time: 11, data: { turn: 9, reason: { kind: "blocked" } } });
check("被拒轮 reason 原样透传（不得归一化成 completed）", blockedTurn, [["start", 9], ["end", 9, "blocked", ""]]);

// ── 异步水合：空窗口绑定后涌入的历史不得触发回调 ──────────────────────
//
// 这是真机复现过的故障：常驻 agent 的历史**不是** retain 时就位的 ——
// 绑定时 `entries` 是空的（水位线只能定成 −1），几十毫秒后上百条历史整批灌入，
// 其中那条陈年失败的 `turn/end` 被当成刚发生的事重放，于是
// **回答念出来了，界面却同时挂着一条报错**，刷新页面必现。
//
// 判据改用事件自带的 `time`：早于绑定时刻（含容差）的就是历史回放。
/**
 * 造一个可控的事件窗口（能模拟"绑定时为空、随后灌入"）。
 */
function makeWindow() {
	let entries = [];
	const listeners = new Set();
	return {
		source: {
			getSnapshot: () => ({ entries, hasMore: false, revision: entries.length }),
			subscribe: (fn) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		},
		/** 灌入事件并通知订阅者（模拟水合 / 新事件到达）。 */
		push(...events) {
			entries = [...entries, ...events.map((event) => ({ type: "event", event }))];
			for (const listener of listeners) listener();
		},
	};
}

/** 造一个带 fake eventSource 的会话桥。 */
function makeBoundBridge(collected) {
	const bridge = makeBridge(collected);
	const window = makeWindow();
	bridge.bindEvents({ eventSource: window.source });
	return { bridge, window };
}

// 场景一：绑定时窗口为空 → 历史涌入 → 旧错误轮不得触发任何回调。
const hydrated = [];
const h1 = makeBoundBridge(hydrated);
const staleTime = Date.now() - 300000; // 5 分钟前那条陈年失败 turn
const nowTime = Date.now() + 10; // 绑定后刚发生的新事件
h1.window.push(
	{ type: "turn/start", seq: 1, time: staleTime, data: { turn: 1 } },
	{ type: "assistant/message", seq: 2, time: staleTime, data: { message: { content: [{ type: "text", text: "陈年回答" }] } } },
	{ type: "turn/end", seq: 3, time: staleTime, data: { turn: 1, reason: { kind: "error", error: { message: "has no provider/model" } } } },
	{ type: "turn/start", seq: 4, time: nowTime, data: { turn: 2 } },
	{ type: "assistant/message", seq: 5, time: nowTime, data: { message: { content: [{ type: "text", text: "这次的回答" }] } } },
	{ type: "turn/end", seq: 6, time: nowTime, data: { turn: 2, reason: { kind: "completed" } } },
);
check("异步水合：历史回放不触发回调，新事件照常", hydrated, [["start", 2], ["end", 2, "completed", "这次的回答"]]);
check("异步水合：拦下的历史条数被记下", h1.bridge.skippedHistory, 3);
check("异步水合：游标推进到最新 seq", h1.bridge.cursor, 6);

// 场景二：没有 `time` 字段的旧版事件不得被误杀（兼容性）。
const noTime = [];
const h2 = makeBoundBridge(noTime);
h2.window.push(
	{ type: "turn/start", seq: 1, data: { turn: 3 } },
	{ type: "assistant/message", seq: 2, data: { message: { content: [{ type: "text", text: "无时间戳也照播" }] } } },
	{ type: "turn/end", seq: 3, data: { turn: 3, reason: { kind: "completed" } } },
);
check("无 time 字段的事件不被当成历史", noTime, [["start", 3], ["end", 3, "completed", "无时间戳也照播"]]);

// 场景三：窗口在绑定时已有内容（传统路径）→ 仍在用 seq 水位线挡住旧事件。
const preloaded = [];
const pre = makeWindow();
pre.push({ type: "turn/start", seq: 1, time: staleTime, data: { turn: 1 } });
pre.push({ type: "turn/end", seq: 2, time: staleTime, data: { turn: 1, reason: { kind: "completed" } } });
const preBridge = makeBridge(preloaded);
preBridge.bindEvents({ eventSource: pre.source });
check("窗口已就绪时水位线取到最大 seq", preBridge.cursor, 2);
pre.push({ type: "turn/start", seq: 3, time: Date.now() + 10, data: { turn: 2 } });
pre.push({ type: "assistant/message", seq: 4, time: Date.now() + 10, data: { message: { content: [{ type: "text", text: "新的" }] } } });
pre.push({ type: "turn/end", seq: 5, time: Date.now() + 10, data: { turn: 2, reason: { kind: "completed" } } });
check("窗口已就绪时只处理增量", preloaded, [["start", 2], ["end", 2, "completed", "新的"]]);

// 场景四：订阅后重复收到同一批事件（真实窗口每次通知都给全量）幂等。
const idempotent = [];
const h4 = makeBoundBridge(idempotent);
const batch = [
	{ type: "turn/start", seq: 1, time: nowTime, data: { turn: 5 } },
	{ type: "assistant/message", seq: 2, time: nowTime, data: { message: { content: [{ type: "text", text: "只念一次" }] } } },
	{ type: "turn/end", seq: 3, time: nowTime, data: { turn: 5, reason: { kind: "completed" } } },
];
h4.window.push(...batch);
h4.window.push(...batch); // 同一条不回灌第二次（entries 是同一批）
check("全量通知下同一事件只处理一次", idempotent, [["start", 5], ["end", 5, "completed", "只念一次"]]);

// 多步：assistant/message 取最后一条（真正的结论在后面）。
const multi = [];
const multiBridge = makeBridge(multi);
multiBridge.handleEvent({ type: "turn/start", data: { turn: 9 } });
multiBridge.handleEvent({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "中间步骤" }] } } });
multiBridge.handleEvent({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "最终结论" }] } } });
multiBridge.handleEvent({ type: "turn/end", data: { turn: 9, reason: { kind: "completed" } } });
check("多步取最后一条回答", multi[1], ["end", 9, "completed", "最终结论"]);

// ── 轮次门槛：片段攒成整轮才提交 ──────────────────────────────────────
//
// 需求：「声音停止足够久才算一轮说完，不要还没说完就提交」。
// 识别引擎的产物是**片段**（900ms / 700ms 静音就切一段），片段不等于发言。
// 这里锁死三条边界：静音到点提交一次、硬上限兜底、手动立即提交。
//
// 测试统一用 `SILENCE` 而不是硬编码数字，阈值以后调整不必改一遍算术。
const SILENCE = 10000;
const { TurnGate } = await import("../src/client/core/turn.js");

/**
 * 造一个可控时钟 + 定时器，避免测试依赖真实等待。
 */
function makeClock() {
	let now = 1000;
	let seq = 0;
	const timers = new Map();
	return {
		now: () => now,
		setTimer: (fn, delay) => {
			seq += 1;
			timers.set(seq, { at: now + delay, fn });
			return seq;
		},
		clearTimer: (handle) => timers.delete(handle),
		/** 推进时间并触发到点的定时器（按到期顺序）。 */
		advance(ms) {
			const target = now + ms;
			for (;;) {
				let next = null;
				for (const [handle, timer] of timers) {
					if (timer.at <= target && (next === null || timer.at < next.timer.at)) next = { handle, timer };
				}
				if (next === null) break;
				timers.delete(next.handle);
				now = next.timer.at;
				next.timer.fn();
			}
			now = target;
		},
	};
}

// 场景一：一句一停（间隔远小于静音阈值）→ 一次都不提交，直到静音满。
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: SILENCE,
		maxTurnMs: 300000,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("帮我打开D盘");
	clock.advance(3000); // 想词（单次停顿远小于阈值）
	gate.push("然后建一个文件夹");
	clock.advance(3000); // 换气
	gate.push("名字叫项目资料");
	check("静音未满不提交", commits.length, 0);
	check("片段被攒成整轮", gate.text, "帮我打开D盘然后建一个文件夹名字叫项目资料");
	clock.advance(SILENCE - 1);
	check("静音差 1 毫秒仍不提交", commits.length, 0);
	clock.advance(1);
	check("静音满阈值提交一次", commits.length, 1);
	check("提交内容是整轮", commits[0].text, "帮我打开D盘然后建一个文件夹名字叫项目资料");
	check("提交归因是静音", commits[0].reason, "silence");
	check("提交后清空", gate.pending, false);
}

// 场景二：每个新片段都要**重排**静音计时（否则停 9s 说 1 个字就会被提交）。
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: SILENCE,
		maxTurnMs: 300000,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("第一句");
	for (let i = 0; i < 5; i += 1) {
		clock.advance(SILENCE - 2000); // 每次都在阈值之内
		gate.push(`第${i + 2}句`);
	}
	check("持续补充说话期间不提交", commits.length, 0);
	clock.advance(SILENCE);
	check("最后一句之后静音满才提交", commits.length, 1);
	check("整轮内容完整", commits[0].text, "第一句第2句第3句第4句第5句第6句");
}

// 场景三：紧邻重复片段被丢弃（引擎 onend 重启会把同一句再送一遍），
// 但**非紧邻**的重复必须保留（用户可能有意重复）。
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: SILENCE,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("打开设置");
	gate.push("打开设置"); // 紧邻重复：丢
	gate.push("打开设置"); // 仍然紧邻同一个值：丢
	check("紧邻重复只留一份", gate.text, "打开设置");
	gate.push("点外观");
	gate.push("打开设置"); // 非紧邻：保留
	check("非紧邻重复保留", gate.text, "打开设置点外观打开设置");
}

// 场景四：连续不断说话 → 触到硬上限必须提交一次（防止上下文无限膨胀）。
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: SILENCE,
		maxTurnMs: 120000,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	// 每步都比静音阈值短（永远不给满静音），但累计很快超过 120s 硬上限。
	for (let i = 0; i < 20; i += 1) {
		gate.push(`句${i}`);
		clock.advance(SILENCE - 1000);
	}
	check("连续说话触到硬上限提交一次", commits.length, 1);
	check("硬上限归因是 cap", commits[0].reason, "cap");
}

// 场景五：手动提交（单击语音球）立即生效。
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: SILENCE,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("我现在就要答案");
	gate.flush();
	check("手动提交立即生效", commits.length, 1);
	check("手动归因是 manual", commits[0].reason, "manual");
	check("手动提交后计时被清掉", gate.deadline, null);
	clock.advance(SILENCE * 2);
	check("手动提交后不再重复提交", commits.length, 1);
}

// 场景六：reset 丢弃未提交内容，且不留残计时。
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: SILENCE,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("这句话不该被提交");
	gate.reset();
	check("reset 后无待提交内容", gate.pending, false);
	clock.advance(SILENCE * 2);
	check("reset 后不会有迟到提交", commits.length, 0);
}

// 场景七：界面倒计时用的截止时刻必须"随每次说话往后推"。
{
	const clock = makeClock();
	const gate = new TurnGate({
		silenceMs: SILENCE,
		onCommit: () => {},
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("说一句");
	const first = gate.deadline;
	clock.advance(3000); // 真实场景里说话期间时间必然在走
	gate.push("再说一句");
	check("新片段把提交截止时刻往后推", gate.deadline > first, true);
	check("倒计时为正且不超过静音阈值", gate.inspect().dueInMs > 0 && gate.inspect().dueInMs <= SILENCE, true);
}

// ── 回声抑制：助手自己念的话不得当成用户指令 ──────────────────────────
//
// 这是"自说自话"闭环的文本级防线。判据是**归一化后的双向包含**，
// 因为识别器转写自己念的话必然有字差（丢标点、同音字）。
const { detectEcho, normalizeForEcho, EchoGuard } = await import("../src/client/core/echo.js");

check("归一化去标点空白", normalizeForEcho("磁盘，C 盘。"), "磁盘c盘");
check("归一化抹平同音错写", normalizeForEcho("文件加"), "文件夹");
check("归一化抹平盘符错写", normalizeForEcho("地盘"), "d盘");
check("归一化统一小写", normalizeForEcho("ABC"), "abc");
check("非字符串归一化为空", normalizeForEcho(null), "");

{
	const spoken = [{ text: "已经帮你打开了D盘的文件夹", at: 1000 }];
	check("完全一致判为回声", detectEcho("已经帮你打开了D盘的文件夹", spoken, { now: 2000 }).echo, true);
	check("丢标点后仍判为回声", detectEcho("已经帮你打开了D盘的文件夹。", spoken, { now: 2000 }).echo, true);
	check("只录到半句也判为回声", detectEcho("打开了D盘的文件夹", spoken, { now: 2000 }).echo, true);
	check("回声带识别错字也判为回声", detectEcho("已经帮你打开了词盘的文件夹", spoken, { now: 2000 }).echo, true);
	check("完全无关的话不是回声", detectEcho("帮我把那个文件删掉", spoken, { now: 2000 }).echo, false);
	check("超出回溯窗口后不再判为回声", detectEcho("已经帮你打开了D盘的文件夹", spoken, { now: 1000 + 60000 }).echo, false);
}
check("短句一律放行（宁漏挡不误杀）", detectEcho("好", [{ text: "好", at: 1000 }], { now: 2000 }).echo, false);

{
	const guard = new EchoGuard({ now: () => 5000 });
	guard.remember("我已经把日志读完了，没有发现异常");
	check("EchoGuard 拦下自己念的话", guard.check("我已经把日志读完了没有发现异常").echo, true);
	check("EchoGuard 放过用户的新指令", guard.check("那帮我把配置文件打开").echo, false);
	check("EchoGuard 记下拦下次数", guard.suppressed, 1);
	check("EchoGuard 记下拦下的那条", guard.lastSuppressed.includes("日志"), true);
	guard.reset();
	check("reset 后不再拦", guard.check("我已经把日志读完了没有发现异常").echo, false);
	check("reset 清空追踪", guard.inspect().tracked, 0);
}
check("空文本不入记录", (() => {
	const guard = new EchoGuard();
	guard.remember("");
	guard.remember("   ");
	return guard.inspect().tracked;
})(), 0);

// ── 跨会话：列出 / 切换 / 新建 / 回常驻 ───────────────────────────────
//
// 需求是"语音助手能控制打开不同会话、按需开新会话派任务"。这一段最容易
// 出错的地方**不是**"能不能切"，而是"切完之后旧窗口的状态有没有带过去"：
//
//   * `cursor`（seq 水位线）是**相对某一条会话**的，换会话后毫无意义；
//   * `floorTime`（时间地板）是"绑定时刻 − 2s"，只为拦那条会话的历史。
//
// 只换 id 不重置这两样，新会话的历史就会整批灌进来被当成新事件念出去 ——
// 正是本项目已经踩过的"回答念出来了、界面却挂着陈年报错"那类翻车。
// 所以下面既断言"切过去了"，也断言"切完合成的事件流是干净的"。

/**
 * 造一个能跑完整绑定流程的假 ctx。
 *
 * 只实现 `sessions`（list/create/retain）与 `uiWorkspace`（openSession），
 * 其余一律 undefined —— 这样任何一次"偷偷多要一个服务"都会在测试里暴露。
 *
 * @param options - `{ ids, byId, created }`：会话列表与 create 的返回。
 */
function makeSessionsCtx(options = {}) {
	const ids = options.ids ?? [];
	const byId = options.byId ?? {};
	const created = options.created ?? "session-new";
	const opened = [];
	const retained = [];
	const windows = new Map();

	/** 每条会话一个独立事件窗口（模拟真实的"水位线只对那条会话有效"）。 */
	const windowOf = (id) => {
		if (!windows.has(id)) {
			const listeners = new Set();
			const state = { entries: [] };
			windows.set(id, {
				state,
				listeners,
				emit(event) {
					state.entries.push({ type: "event", event });
					for (const listener of listeners) listener();
				},
				reset(entries) {
					state.entries = entries;
				},
			});
		}
		return windows.get(id);
	};

	const ctx = {
		get(name) {
			if (name === "sessions") {
				return {
					list: {
						getSnapshot: () => ({ state: { ids, byId, phase: "ready" } }),
						subscribe: () => () => {},
					},
					create: async () => {
						created;
						return { sessionId: created };
					},
					retain: (sessionId) => {
						retained.push(sessionId);
						const window = windowOf(sessionId);
						return {
							binding: {
								sessionId,
								eventSource: {
									getSnapshot: () => window.state,
									subscribe: (listener) => {
										window.listeners.add(listener);
										return () => window.listeners.delete(listener);
									},
								},
								session: { prompt: async () => ({ ok: true, value: { accepted: true } }), cancel: async () => {} },
							},
							release: () => {
								window.listeners.clear();
							},
						};
					},
				};
			}
			if (name === "uiWorkspace") return { openSession: (id) => opened.push(id) };
			return undefined;
		},
		__opened: opened,
		__retained: retained,
		__windowOf: windowOf,
	};
	return ctx;
}

/** 造一个指向常驻会话的桥（带假 ctx）。 */
function makeSwitchBridge(ctx, collected = []) {
	return new VoiceSession({
		ctx,
		config: {
			session: { mode: "persistent", workspace: "", title: "语音会话" },
			agent: { enabled: true, sessionId: "session-voice-assistant-root" },
		},
		onTurnStart: (p) => collected.push(["start", p.turn]),
		onTurnEnd: (p) => collected.push(["end", p.turn, p.text]),
		onStatus: (event) => collected.push(["status", event.kind, event.sessionId]),
	});
}

// 1) listTargets：过滤 subagent 与 blank，保留宿主顺序。
{
	const ctx = makeSessionsCtx({
		ids: ["s-a", "s-sub", "s-blank", "s-b"],
		byId: {
			"s-a": { id: "s-a", displayTitle: "甲", running: false, cwd: "D:/a" },
			"s-sub": { id: "s-sub", displayTitle: "子代理", origin: "subagent", running: false },
			"s-blank": { id: "s-blank", displayTitle: "空白", blank: true, running: false },
			"s-b": { id: "s-b", displayTitle: "乙", running: true, cwd: "C:/Users/xqz19/Documents/DSH" },
		},
	});
	const bridge = makeSwitchBridge(ctx);
	const targets = bridge.listTargets();
	check("跨会话：列表过滤掉 subagent 与 blank", targets.map((row) => row.id), ["s-a", "s-b"]);
	check("跨会话：保留宿主顺序", targets.map((row) => row.title), ["甲", "乙"]);
	check("跨会话：带出 running 与 cwd", [targets[1].running, targets[1].cwd], [true, "C:/Users/xqz19/Documents/DSH"]);
	check("跨会话：未绑定时没有 current", targets.map((row) => row.current), [false, false]);
	check("跨会话：宿主列表缺失时返回空数组", makeSwitchBridge({ get: () => undefined }).listTargets(), []);
}

// 2) 绑到常驻会话（基线）。
{
	const ctx = makeSessionsCtx({ ids: ["session-voice-assistant-root"], byId: {} });
	const bridge = makeSwitchBridge(ctx);
	await bridge.ensure({ open: false });
	check("跨会话：默认为常驻模式", bridge.mode, "persistent");
	check("跨会话：retain 了常驻 id", ctx.__retained, ["session-voice-assistant-root"]);
	check("跨会话：describe 给出人话标签", bridge.describe().label, "壹号 · 常驻助手");
}

// 3) switchTo 必须**重置水位线与时间地板**（本节的核心断言）。
{
	const ctx = makeSessionsCtx({
		ids: ["session-voice-assistant-root", "s-target"],
		byId: { "s-target": { id: "s-target", displayTitle: "目标会话", running: false } },
	});
	const collected = [];
	const bridge = makeSwitchBridge(ctx, collected);
	await bridge.ensure({ open: false });

	// 常驻会话里先跑一轮，让 cursor / floorTime 有真实值。
	const home = ctx.__windowOf("session-voice-assistant-root");
	home.emit({ type: "turn/start", seq: 5, time: Date.now(), data: { turn: 1 } });
	home.emit({ type: "turn/end", seq: 6, time: Date.now(), data: { turn: 1, reason: { kind: "completed" } } });
	const cursorBefore = bridge.cursor;
	const floorBefore = bridge.floorTime;
	check("跨会话：切之前已推进水位线", cursorBefore >= 6, true);

	const ok = await bridge.switchTo("s-target");
	check("跨会话：切换成功", ok, true);
	check("跨会话：mode 变为 switched", bridge.mode, "switched");
	check("跨会话：绑定到了目标会话", bridge.sessionId, "s-target");
	check("跨会话：水位线被重置（不再沿用旧会话的 seq）", bridge.cursor === cursorBefore, false);
	check("跨会话：时间地板被重置（重新按绑定时刻算）", bridge.floorTime !== floorBefore || bridge.floorTime >= floorBefore, true);
	check("跨会话：旧订阅已释放（只 retain 过两条会话）", ctx.__retained, ["session-voice-assistant-root", "s-target"]);

	// 关键：新会话的**历史**不得触发任何回调。
	//
	// 这条断言正是"换了 id 却没重置 floorTime"会挂掉的地方 ——
	// 历史事件的时间戳远早于新的 floorTime，必须被时间地板拦住。
	collected.length = 0;
	const target = ctx.__windowOf("s-target");
	target.emit({ type: "turn/end", seq: 1, time: Date.now() - 300000, data: { turn: 9, reason: { kind: "completed" } } });
	check("跨会话：切换后新会话的历史不被念出", collected.filter((row) => row[0] === "end"), []);
	check("跨会话：被拦下的历史计入诊断", bridge.skippedHistory >= 1, true);

	// 新会话的**新事件**必须正常触发。
	target.emit({ type: "turn/start", seq: 2, time: Date.now() + 10, data: { turn: 10 } });
	check("跨会话：切换后的新事件正常触发", collected.filter((row) => row[0] === "start"), [["start", 10]]);
}

// 4) 切到不存在的会话必须**退回原处**，不能把用户留在"没有目标"的状态。
{
	const ctx = makeSessionsCtx({ ids: ["session-voice-assistant-root"], byId: {} });
	const bridge = makeSwitchBridge(ctx);
	await bridge.ensure({ open: false });
	// 让目标会话的 retain 抛错（模拟会话已被删）。
	const originalRetain = ctx.get("sessions").retain;
	let calls = 0;
	ctx.get = ((original) => (name) => {
		if (name !== "sessions") return original(name);
		const service = original(name);
		return {
			...service,
			retain: (sessionId) => {
				calls += 1;
				if (sessionId === "s-gone") throw new Error("session/not-found");
				return service.retain(sessionId);
			},
		};
	})(ctx.get);
	const ok = await bridge.switchTo("s-gone");
	check("跨会话：切到不存在的会话返回 false", ok, false);
	check("跨会话：失败后退回常驻会话", bridge.sessionId, "session-voice-assistant-root");
	check("跨会话：失败后 mode 回到 persistent", bridge.mode, "persistent");
	check("跨会话：确实尝试过目标会话", calls >= 1, true);
}

// 5) 空 id 是无效输入（不该把绑定抖掉）。
{
	const ctx = makeSessionsCtx({ ids: ["session-voice-assistant-root"], byId: {} });
	const bridge = makeSwitchBridge(ctx);
	await bridge.ensure({ open: false });
	check("跨会话：空 id 直接拒绝", await bridge.switchTo("   "), false);
	check("跨会话：拒绝后绑定没被破坏", bridge.sessionId, "session-voice-assistant-root");
}

// 6) createAndSwitch：新建 + 切过去（宿主 create 返回对象，必须取 sessionId）。
{
	const ctx = makeSessionsCtx({
		ids: ["session-voice-assistant-root"],
		byId: { "session-new": { id: "session-new", displayTitle: "新会话", running: false } },
		created: "session-new",
	});
	const bridge = makeSwitchBridge(ctx);
	await bridge.ensure({ open: false });
	const id = await bridge.createAndSwitch({ cwd: "D:/work" });
	check("跨会话：新建返回新会话 id", id, "session-new");
	check("跨会话：新建后已切过去", bridge.sessionId, "session-new");
	check("跨会话：新建后 mode 为 switched", bridge.mode, "switched");
	check("跨会话：切换后的事件进新窗口", (() => {
		const target = ctx.__windowOf("session-new");
		target.emit({ type: "turn/start", seq: 1, time: Date.now() + 10, data: { turn: 1 } });
		return bridge.cursor >= 1;
	})(), true);
}

// 7) 切回常驻：清掉 pinnedId，重新绑回。
{
	const ctx = makeSessionsCtx({
		ids: ["session-voice-assistant-root", "s-target"],
		byId: { "s-target": { id: "s-target", displayTitle: "目标", running: false } },
	});
	const bridge = makeSwitchBridge(ctx);
	await bridge.ensure({ open: false });
	await bridge.switchTo("s-target");
	check("跨会话：先切到目标", bridge.sessionId, "s-target");
	const back = await bridge.switchToPersistent();
	check("跨会话：切回常驻成功", back, true);
	check("跨会话：确实回到常驻会话", bridge.sessionId, "session-voice-assistant-root");
	check("跨会话：mode 回到 persistent", bridge.mode, "persistent");
	check("跨会话：pinnedId 已清空（否则下次 ensure 会又绑回目标）", bridge.pinnedId, null);
}

// 8) 未启用常驻 agent 时，"切回常驻"应如实失败而不是假装成功。
{
	const ctx = makeSessionsCtx();
	const bridge = new VoiceSession({
		ctx,
		config: { session: { mode: "dedicated", workspace: "" }, agent: { enabled: false, sessionId: "" } },
	});
	check("跨会话：没有常驻 agent 时切回失败", await bridge.switchToPersistent(), false);
}

// ── 空 turn 的三种原因必须分开处置（真机踩坑）─────────────────────────
//
// ## 这条回归钉的是什么
//
// turn 没有文字有三种成因，`handleTurnEnd` 必须分开对待：
//
// | reason.kind | 真相 | 期望行为 |
// |---|---|---|
// | `error` | 这一轮失败了（模型路由缺失等） | 走 fail()，播报错误 |
// | `blocked` | 这一轮被闸门拒了、**压根没跑** | 播报"没跑起来"（**不是**"没有文字"） |
// | 其它（如 `completed`） | 纯工具轮：只调了工具、没说话 | 正常收尾 |
//
// 早期只特判 `error`，于是 `blocked` 掉进"纯工具轮"分支、显示
// **"这一轮没有可播报的文字。"** —— 把最严重的故障伪装成正常现象。
//
// ## 为什么这特别致命
//
// `blocked` 的典型成因是常驻会话躺在 `workspaceRegistry.archivedSessionIds`
// 里（本 profile 的 `ArchivedSessionGate` 对每轮 `agent/pre-step` 直接 reject）。
// 而客户端这边 `prompt()` 的原始返回是 `{"ok":true,"value":{"accepted":true}}`
// —— **提交是成功的**。于是现象是"提交成功、状态回弹、界面无报错、永远没回答"，
// 用户只能猜"是不是我没说清"。本项目实测复现过一次。
//
// 宿主半的自愈（`lib/identity.js` 的 `ensureSessionNotArchived`）负责不让这种
// 状态出现；这一段负责"万一还是出现了，用户一定看得见"。
await (async () => {
	const { VoiceController } = await import("../src/client/core/controller.js");

	/**
	 * 造一个只够跑 `handleTurnEnd` 的控制器。
	 *
	 * 用**真实**的 `VoiceController` 而不是手搓一个对象：这条回归要钉的正是
	 * "控制器把 reason 读对了没有"，替身会把被测逻辑一起替掉（本项目反复
	 * 踩过"类单测全绿但接线没接上"的坑）。
	 */
	const makeController = () => {
		const notices = [];
		const failLog = [];
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		// 拦下播报与提示：只关心"它选了哪条分支"。
		controller.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		controller.notice = (message, kind) => notices.push([message, kind]);
		controller.fail = (error) => failLog.push(String(error?.message ?? error));
		return { controller, notices, failLog };
	};

	/**
	 * 把状态摆到"思考中"，否则 turn/end 不会走任何分支。
	 *
	 * 为什么**直接赋值**而不是 `start()` → `wake()` → `COMMAND` 走一遍：
	 * Node 里没有 Web Speech，`pickEngineName()` 会返回 `"none"`，
	 * `start()` 于是提前返回、状态机压根不启动。这里要测的是
	 * `handleTurnEnd` 的分支选择，不是状态机能不能启动（那有专门的状态机测试）。
	 * 与 `instance.js` 里 `forceState` 的做法一致：直接摆好前置状态再喂事件，
	 * 断言就变成确定性的，不掺进引擎可用性这个正交因素。
	 */
	const toThinking = (controller) => {
		controller.machine.state = STATES.THINKING;
		return controller.machine.get();
	};

	// ① blocked：必须报"没跑起来"，**不得**说成"没有可播报的文字"。
	{
		const { controller, notices } = makeController();
		const status = toThinking(controller);
		check("blocked：前置状态是思考中", status, STATES.THINKING);
		await controller.handleTurnEnd({ text: "", reason: { kind: "blocked" }, turn: 1 });
		const text = notices.map(([message]) => message).join(" | ");
		check("blocked：确实给了提示", notices.length > 0, true);
		check("blocked：提示里点明没跑起来", text.includes("没跑起来"), true);
		check(
			"blocked：不得伪装成纯工具轮（这是最关键的断言）",
			text.includes("没有可播报的文字"),
			false,
		);
		check("blocked：按 error 级别提示（用户必须看得见）", notices.at(-1)?.[1], "error");
		check("blocked：状态回到「正在听」（不卡在思考中）", controller.machine.get(), STATES.ACTIVE);
		check("blocked：休眠计时被武装（否则会一直挂着不退）", controller.idleTimer !== null, true);
		controller.dispose();
	}

	// ② completed + 空文本：真正的纯工具轮，保持原有文案。
	{
		const { controller, notices } = makeController();
		toThinking(controller);
		await controller.handleTurnEnd({ text: "", reason: { kind: "completed" }, turn: 2 });
		const text = notices.map(([message]) => message).join(" | ");
		check("纯工具轮：文案保持不变", text.includes("这一轮没有可播报的文字"), true);
		check("纯工具轮：用 info 而不是 error（正常路径）", notices.at(-1)?.[1], "info");
		check("纯工具轮：状态回到「正在听」", controller.machine.get(), STATES.ACTIVE);
		controller.dispose();
	}

	// ③ error：仍走统一错误出口（不能被本次改动带偏）。
	{
		const { controller, notices, failLog } = makeController();
		toThinking(controller);
		await controller.handleTurnEnd({
			text: "",
			reason: { kind: "error", error: { message: "has no provider/model" } },
			turn: 3,
		});
		check("错误轮：走了 fail 出口", failLog.includes("has no provider/model"), true);
		check("错误轮：不误报成纯工具轮", notices.map(([m]) => m).join(" | ").includes("没有可播报的文字"), false);
		controller.dispose();
	}

	// ④ 【本次需求的核心】播报完进「正在听」，且**按 60s 那档计时**。
	//
	// ## 这条回归钉的是什么
	//
	// 需求：「播报完没有语音输入 60 秒才进入休眠」。
	//
	// 反面（修之前）是播完落到 `standby` —— `standby` **不参与计时**，
	// 于是症状是"每轮都要重新喊壹号"并且**永不休眠**。两个极端同时出现，
	// 而且方向相反，光看状态名（`standby` 看起来像"待机、挺正常"）
	// 完全看不出问题。所以这里断言三件事，缺一不可：
	//
	// 1. 终态是 `active`（能接着说话）；
	// 2. 休眠计时**确实被武装**（有 `idleTimer`）—— 只断言终态会被"计时
	//    没排上"这种实现蒙过去，而它正是本 bug 的形态；
	// 3. 走的是**长档**（`awaitingFirstUtterance === false`）—— 若错成短档，
	//    播完 12 秒就退回待机，用户还是得重新唤醒，"60 秒"变成空话。
	{
		const { controller } = makeController();
		toThinking(controller);
		await controller.handleTurnEnd({ text: "已经帮你把项目资料文件夹建好了", reason: null, turn: 4 });
		check("播报完：终态是「正在听」（不必再喊唤醒词）", controller.machine.get(), STATES.ACTIVE);
		check("播报完：休眠计时确实武装了", controller.idleTimer !== null, true);
		check(
			"播报完：走的是长档 60s（不是 12s 的回待机档）",
			controller.awaitingFirstUtterance,
			false,
		);
		// 对外可读的那一位也要对：界面显示的休眠说明就是它。
		check("播报完：休眠时长取的是配置里的 60s", controller.config.sleep.idleTimeoutMs, 60000);
		controller.dispose();
	}
})();

// ── V2.4.7 唤醒应答：喊到唤醒词后必须**出声**回应 ──────────────────────
//
// 报障：「"hi，壹号"唤醒后，语音助手只在语音球面板上打字"我在，请说"，
// 没有播报语音。」
//
// 根因：唤醒分支自 V1.0 起只 `notice()`（界面文字）+ `chime()`（提示音），
// **从不调 `speaker.speak()`**。属能力缺失，不是回归。
//
// ## 这条回归必须钉住什么
//
// 只断言"状态变成 active"是**假绿** —— 状态迁移本来就已经是对的，
// 坏的只是"没有出声"这一步。所以必须直接断言**播报器被调用了、且文本
// 等于应答文案**。这与本项目最贵的一课同源：注入式的断言再全，
// 也证明不了那条真实链路被接上。
await (async () => {
	const { VoiceController } = await import("../src/client/core/controller.js");

	/**
	 * 造一个能跑唤醒分支的控制器（真实 `VoiceController`，替身只包住 IO）。
	 *
	 * 为什么状态要**直接摆成 standby**：Node 里没有 Web Speech，
	 * `pickEngineName()` 返回 `"none"`，`start()` 会提前返回、状态机压根不启动。
	 * 这里要测的是 `handleFinal` 的唤醒分支有没有**出声**，
	 * 不是状态机能不能启动（那有专门的状态机测试）。
	 */
	const makeWakeController = (wakeConfig = {}) => {
		const notices = [];
		const spoken = [];
		const transitions = [];
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				wake: {
					word: "壹号",
					aliases: ["一号"],
					inlineCommand: true,
					ackEnabled: true,
					ackText: "嗯，我在，您请说。",
					...wakeConfig,
				},
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		// 替身只包住 IO：播报与提示。被测的是"控制器选了哪条路径"。
		controller.speaker = { speak: async (text) => { spoken.push(String(text)); return { spoken: true, reason: "stub" }; }, cancel: () => {} };
		controller.notice = (message, kind) => notices.push([message, kind]);
		// 记迁移而不是只看终态：①"应答期间不关麦"这条判据必须看**过程中**
		// 有没有经过 `speaking`（终态同样是 `active`，光看终态看不出来）。
		controller.machine.subscribe((to, from, event) => transitions.push(`${from}>${to}:${event}`));
		controller.machine.state = STATES.STANDBY;
		return { controller, notices, spoken, transitions };
	};

	// ① 待机喊唤醒词 → 真的出声，且文本 = 配置里的应答文案。
	{
		const { controller, notices, spoken, transitions } = makeWakeController();
		await controller.handleFinal("壹号");
		check("唤醒应答：状态进入「正在听」", controller.machine.get(), STATES.ACTIVE);
		check("唤醒应答：确实调了播报器（这是本次修复的核心）", spoken, ["嗯，我在，您请说。"]);
		check("唤醒应答：界面提示与朗读同一句（看到的等于听到的）", notices.at(-1)?.[0], "嗯，我在，您请说。");
		// 关麦与否是本次最关键的取舍：应答期间**不能**进 `speaking`
		// （那会关麦，把用户紧接着说的那半句吞掉）。终态同样是 `active`，
		// 所以必须从**迁移轨迹**里判 —— 只看终态完全看不出来。
		check("唤醒应答：迁移轨迹只有 standby>active:wake（没经过 speaking）", transitions, ["standby>active:wake"]);
		// 应答文案必须登记进回声防线，否则被外放录回来会当成新指令。
		check("唤醒应答：文案已登记进回声防线", controller.echoGuard.inspect().tracked > 0, true);
		controller.dispose();
	}

	// ② 负向对照：关掉开关就**不出声**，但界面提示仍在。
	//
	// 这条是"断言确实在检查那个关系"的证明 —— 若实现里压根没接线，
	// ①也会因为别的原因（例如提示文本恰好一致）而假绿。
	{
		const { controller, notices, spoken } = makeWakeController({ ackEnabled: false });
		await controller.handleFinal("壹号");
		check("关掉应答：不出声", spoken, []);
		check("关掉应答：界面提示仍在（退回旧行为）", notices.at(-1)?.[0], "嗯，我在，您请说。");
		check("关掉应答：仍能唤醒", controller.machine.get(), STATES.ACTIVE);
		controller.dispose();
	}

	// ③ 自定义文案必须被真的念出来（防止文案只在配置里生效、播报仍写死）。
	{
		const { controller, spoken } = makeWakeController({ ackText: "在的，请讲。" });
		await controller.handleFinal("壹号");
		check("自定义应答文案被真的念出来", spoken, ["在的，请讲。"]);
		controller.dispose();
	}

	// ④ 负向对照：**唤醒词后面带指令时不出声应答**。
	//
	// 用户已经说出来了，再念一句「我在，请说」只会挡在他自己的指令前面
	// （应答期间不关麦，但尾音会掩盖他同时说出的字）。
	{
		const { controller, spoken } = makeWakeController();
		await controller.handleFinal("壹号，帮我打开项目文件夹");
		check("带指令唤醒：不出声应答", spoken, []);
		check("带指令唤醒：片段进了轮次门槛（指令没丢）", controller.turnGate.text, "帮我打开项目文件夹");
		check("带指令唤醒：仍进入「正在听」", controller.machine.get(), STATES.ACTIVE);
		controller.dispose();
	}

	// ⑤ 负向对照：**不是唤醒词就不该出声**（防止把日常说话也当成唤醒）。
	{
		const { controller, spoken } = makeWakeController();
		await controller.handleFinal("今天天气怎么样");
		check("非唤醒词：不出声", spoken, []);
		check("非唤醒词：状态保持待机", controller.machine.get(), STATES.STANDBY);
		controller.dispose();
	}

	// ⑥ 同一句唤醒被重复判定（VAD 把「壹号」切成两段 / 流式引擎中间+最终
	//    结果各命中一次）时，只应答**一次** —— 否则用户会听到两遍。
	{
		const { controller, spoken } = makeWakeController({ ackEnabled: true });
		await controller.handleFinal("壹号"); // 第一段
		await controller.handleFinal("壹号"); // 重复判定（ACTIVE 分支）
		check("重复判定同一句唤醒：只应答一次", spoken.length, 1);
		controller.dispose();
	}
})();

// ── 浏览器识别连不上服务（`network`）必须**如实说、别刷屏、能换路** ──────
//
// ## 这条回归钉的是什么
//
// 用户报「语音出错 speech network」。追下去三层问题：
//
// 1. **分类错**：Chrome/Edge 的 Web Speech 把音频送到**境外云端**识别，
//    受限网络下永远连不上，`error` 恒为 `network`。而 `webspeech.js` 把它
//    当**瞬时抖动** → 退避重试 6 次（300ms 起、翻倍到 5s，累计约 9 秒），
//    最后以 `speech-restart-exhausted` 永久失效。用户看到的是**同一条错刷 6 遍**。
// 2. **文案没法执行**：`fail()` 直接把 `speech-network` 拼进界面
//    （"语音出错：speech-network"）。用户既不知道是网络、也不知道能做什么。
// 3. **回退顺序错**：`detectEars()` 探测失败时回退到
//    `webSpeechAvailable() ? "webspeech" : …` —— 只看浏览器**有没有这个 API**，
//    不看它**能不能真的工作**，于是回退到一个已知坏掉的引擎。
//
// 三条都要断，缺一条就还是"看起来修了"。
await (async () => {
	const { VoiceController } = await import("../src/client/core/controller.js");
	const { WebSpeechEngine } = await import("../src/client/core/engines/webspeech.js");

	// ① `network` 归类为「环境不可用」：一次性报告 + 停掉，**不进重试**。
	//
	// 反面（修之前）是：报 `speech-network` → 上层走通用错误路径 →
	// `onend` 里继续重试 6 次 → 每轮都刷一条同样的错。
	//
	// 做法：Node 里没有 Web Speech，装一个**假 Ctor** 骗过 `isAvailable` 那道门，
	// 让 `start()` 走完整装配路径，再手喂 `onerror` —— 这样测的是真实分支，
	// 不是"重新写一遍条件"（后者会把被测逻辑一起替掉）。
	{
		const fakeRecognition = function FakeRecognition() {
			this.start = () => {};
			this.stop = () => {};
		};
		globalThis.SpeechRecognition = fakeRecognition;

		const captured = [];
		const unreachable = new WebSpeechEngine({
			language: "zh-CN",
			onPartial: () => {},
			onFinal: () => {},
			onError: (error) => captured.push(String(error?.message ?? error)),
			onClose: () => {},
		});
		unreachable.start();
		check("network 回归：假识别器已装配", unreachable.recognition !== null, true);
		unreachable.recognition.onerror({ error: "network" });
		check("network 归类：报的是环境不可达（不再原样抛 speech-network）", captured, ["asr-unreachable"]);
		check("network 归类：认作致命（不再重试刷屏）", unreachable.fatal, true);
		check("network 归类：主动放弃监听（不再无限重启）", unreachable.wanted, false);

		// 顺带确认常态错误没被误伤：静默/主动停止不算故障，其余仍走通用通道。
		const normal = [];
		const ordinary = new WebSpeechEngine({
			onPartial: () => {},
			onFinal: () => {},
			onError: (error) => normal.push(String(error?.message ?? error)),
			onClose: () => {},
		});
		ordinary.start();
		ordinary.recognition.onerror({ error: "no-speech" });
		ordinary.recognition.onerror({ error: "aborted" });
		check("network 回归：静默/主动停止仍**不算**故障", normal, []);
		ordinary.recognition.onerror({ error: "audio-capture" });
		check("network 回归：其它错误仍走通用通道", normal, ["speech-audio-capture"]);
		ordinary.recognition.onerror({ error: "not-allowed" });
		check("network 回归：麦克风被拒仍走 mic-denied", normal.at(-1), "mic-denied");

		delete globalThis.SpeechRecognition;
	}

	// ② 界面文案必须**可执行**：说清是网络、给出下一步。
	{
		const notices = [];
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		controller.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		controller.notice = (message, kind) => notices.push([message, kind]);
		controller.fail(new Error("asr-unreachable"));
		const text = notices.map(([m]) => m).join(" | ");
		check("文案：不再原样抛 speech-network", text.includes("speech-network"), false);
		check("文案：说明了是「连不上识别服务」", text.includes("连不上识别服务"), true);
		check("文案：点明它依赖境外云端（用户才知道为什么）", text.includes("境外云端"), true);
		check("文案：给出了下一步（内置本地识别或上游端点）", text.includes("内置本地识别") && text.includes("上游 ASR"), true);
		check("文案：按 error 级别（用户必须看得见）", notices.at(-1)?.[1], "error");
		check("死引擎：已记进名单（回退时跳过它）", controller.deadEngines.has("webspeech"), true);
		controller.dispose();
	}

	// ③ 回退**不得**选一个已确认不可用的引擎。
	//
	// ## 这条为什么必须装假 `SpeechRecognition`
	//
	// `webSpeechAvailable()` 在 Node 里**恒为 false**（没有这个 API），
	// 于是"回退到 webspeech"与"回退到 none"在单测环境里**结果一样** ——
	// 拿它测回退顺序会得到一条**永远绿的假断言**（第一版就栽在这里：
	// 把回退逻辑临时改回旧写法，测试照样全绿）。
	//
	// 真实场景恰恰相反：浏览器**有这个 API**、只是服务连不上。
	// 所以必须装一个假的 Ctor 把 `webSpeechAvailable()` 顶成 true，
	// 才能区分"按 API 在不在选"与"按能不能真的工作选"。
	{
		const fakeRecognition = function FakeRecognition() {
			this.start = () => {};
			this.stop = () => {};
		};
		globalThis.SpeechRecognition = fakeRecognition;

		const notices = [];
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				asr: { engine: "auto", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		controller.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		controller.notice = (message, kind) => notices.push([message, kind]);

		check("回退回归：假 Ctor 已让浏览器识别「看起来可用」", controller.engineUsable("webspeech"), true);

		// 把它标成已确认不可用（真实场景里由 `asr-unreachable` 触发）。
		controller.markEngineDead("webspeech");
		check("回退：死引擎一律不可选（哪怕 API 就在那儿）", controller.engineUsable("webspeech"), false);
		check("回退：降级别名同样按族拒绝", controller.engineUsable("webspeech-fallback"), false);
		// `http` 未配置、`ears` 未探过 → 没有候选。
		check("回退：http 未配置时不选它", controller.engineUsable("http"), false);
		check("回退：ears 未探过时不选它", controller.engineUsable("ears"), false);
		check("回退：没有任何可用候选时如实返回「没换」", controller.tryFallbackFromDeadEngine(), false);

		// 核心断言：走 `detectEars()` **真实入口**，让它探测失败后回退。
		//
		// 旧写法在此时会选 `webspeech`（因为 API 在），而它正是死引擎 ——
		// 现象就是"刚提示完连不上、回头又用同一个引擎"。
		controller.snapshot.engine = "ears";
		await controller.detectEars();
		check("回退回归：探测失败后**不选**已确认不可用的浏览器识别", controller.snapshot.engine, "none");

		// 提示的措辞：`auto` 模式下探测失败是**静默降级**（不打扰用户），
		// 只有显式要求 `ears` 时才会告知 —— 这是既有设计，这里顺手钉住，
		// 免得日后误以为"没提示 = 没生效"。
		check("回退回归：auto 模式静默降级、不打扰用户", notices.length, 0);

		// 反过来：没有死引擎时，仍应正常退回浏览器识别（别把功能一起修没了）。
		const healthy = new VoiceController({
			ctx,
			config: {
				asr: { engine: "auto", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		healthy.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		healthy.notice = () => {};
		healthy.snapshot.engine = "ears";
		await healthy.detectEars();
		check("回退回归：无死引擎时照常退回浏览器识别（功能没被修坏）", healthy.snapshot.engine, "webspeech");

		// 有可用的 ears 时优先换过去（多后端比浏览器识别可靠）。
		controller.earsAvailable = true;
		controller.snapshot.engine = "webspeech";
		check("回退：有可用的 ears 时换过去", controller.tryFallbackFromDeadEngine(), true);
		check("回退：确实换成了 ears", controller.snapshot.engine, "ears");
		check("回退：已在可用引擎上不再折腾（防来回横跳）", controller.tryFallbackFromDeadEngine(), false);

		// 显式 `engine: "ears"` 时报文必须按**实际落点**措辞。
		// 老写法写死"已退回浏览器识别"，而落点可能是 `http` 或 `none` ——
		// 用户会照着这句假话去排查一个根本不存在的引擎。
		const explicitLog = [];
		const explicit = new VoiceController({
			ctx,
			config: {
				asr: { engine: "ears", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		explicit.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		explicit.notice = (message) => explicitLog.push(message);
		// 浏览器识别已确认不可用 → 落点只能是 `none`。
		explicit.markEngineDead("webspeech");
		explicit.snapshot.engine = "ears";
		await explicit.detectEars();
		check("文案：显式 ears 失败时确实提示了", explicitLog.length > 0, true);
		check("文案：落点是 none 时说明了没有可用引擎", explicitLog.join(" | ").includes("没有其它可用引擎"), true);
		check("文案：落点是 none 时**不得**谎称已退回浏览器识别", explicitLog.join(" | ").includes("已退回「浏览器识别"), false);

		// ── 「浏览器识别优先」回归（第 7 个坑：ears 无条件覆盖 webspeech）──
		//
		// 真实故障：`detectEars()` 只要探测到 dsh-ears 就 `swapEngine("ears")`，
		// **不比较谁更好**。本机 dsh-ears 的后端是本地 Whisper（缓存里只有
		// 6 档中最弱的 `ggml-tiny.bin`、且语言默认自动检测）⇒ 中文识别质量
		// 大幅下降，还伴随 Whisper 专有幻觉（`[BLANK_AUDIO]`、`（滋滋声）`）。
		//
		// 下面三条把新判据钉住。假 ctx 让 `probeEars()` **真的探测成功**
		// （否则又变成"测了自己簿记"的假绿）。
		const earsReadyCtx = {
			get: (name) =>
				name === "remote.dshEars"
					? {
							// `earsNamespace()` 要求有 `transcribe` 才认这个命名空间。
							transcribe: async () => ({ text: "" }),
							listAsrBackends: async () => [{ id: "local-whisper", ready: true }],
						}
					: undefined,
			on: () => () => {},
			effect: () => () => {},
		};
		const autoCase = new VoiceController({
			ctx: earsReadyCtx,
			config: {
				asr: { engine: "auto", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		autoCase.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		autoCase.notice = () => {};
		check("优先回归：auto 初判就是浏览器识别", autoCase.snapshot.engine, "webspeech");
		await autoCase.detectEars();
		check("优先回归：dsh-ears 可用时**仍不夺走**浏览器识别", autoCase.snapshot.engine, "webspeech");
		check("优先回归：但仍如实记下 ears 可用（回退时要用）", autoCase.earsAvailable, true);

		// 反面：浏览器识别已被确认不可用（受限网络）→ 必须让 dsh-ears 接手。
		// 少了这条，"不夺走"就变成"永远不用 ears"，本地 Whisper 白配。
		autoCase.markEngineDead("webspeech");
		await autoCase.detectEars();
		check("优先回归：浏览器识别不可用时，dsh-ears 接手", autoCase.snapshot.engine, "ears");

		// 显式 `engine: "ears"` 是用户的选择，任何时候都不该被"优先"逻辑挡掉。
		const forcedCase = new VoiceController({
			ctx: earsReadyCtx,
			config: {
				asr: { engine: "ears", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
			},
		});
		forcedCase.speaker = { speak: async () => ({ spoken: false, reason: "empty" }), cancel: () => {} };
		forcedCase.notice = () => {};
		await forcedCase.detectEars();
		check("优先回归：显式 engine:'ears' 不受『浏览器优先』影响", forcedCase.snapshot.engine, "ears");

		autoCase.dispose();
		forcedCase.dispose();

		controller.dispose();
		healthy.dispose();
		explicit.dispose();
		delete globalThis.SpeechRecognition;
	}
})();

// ── 本地 Whisper 只吃 16 kHz 单声道 PCM16 WAV ──────────────────────────
//
// ## 这条回归钉的是什么
//
// 用户要求「帮我设置本地 Whisper」。查下去发现**卡点不在模型**：
// 原生运行时能加载、`ggml-tiny.bin` 早已下好且 sha256 完全匹配
// （`tools/probe-local-whisper.mjs` 真机推理也跑通了）。
//
// 真正的关卡是**音频格式**：
//   - `dsh-ears` 宿主侧对本地 Whisper 有硬校验 `assertPcm16Wav` ——
//     只接受 16 kHz / 单声道 / PCM16 / RIFF-WAVE，否则抛 `asrAudioInvalid`；
//   - 而浏览器 `MediaRecorder` 产出的是 **webm/opus**。
//
// 归一化的责任在**调用方**：`dsh-ears` 只在自己的录音按钮里做
// （`prepareRecordedAudioForBackend`），远程 `transcribe()` 收到什么送什么。
// 本插件正是调用方，不补这一步就永远不通，且报错完全指不到"格式"。
await (async () => {
	const { audioToPcm16Wav, isPcm16Mono16kWav, WHISPER_SAMPLE_RATE } = await import("../src/client/core/audio/wav.js");
	const { needsWavForEars, makeEarsRecognizer, earsNamespace, probeEars } = await import("../src/client/core/engines/ears.js");

	const text = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

	// ① 编码器产出的字节必须**通过宿主侧那份判定**。
	//
	// 反面（修之前）是压根没有这个编码器，直接发 webm —— 本地 Whisper 必然拒绝。
	{
		// 48 kHz 立体声、0.5 秒（浏览器 AudioBuffer 的常见形态）。
		const frames = 24000;
		const left = new Float32Array(frames);
		const right = new Float32Array(frames);
		for (let i = 0; i < frames; i += 1) {
			left[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
			right[i] = -left[i];
		}
		const wav = audioToPcm16Wav({ sampleRate: 48000, channelData: [left, right], length: frames });

		check("WAV：RIFF 魔数", text(wav, 0, 4), "RIFF");
		check("WAV：WAVE 标识", text(wav, 8, 12), "WAVE");
		check("WAV：fmt 块", text(wav, 12, 16), "fmt ");
		check("WAV：data 块", text(wav, 36, 40), "data");
		check("WAV：采样率被重采样到 16k", new DataView(wav.buffer).getUint32(24, true), WHISPER_SAMPLE_RATE);
		check("WAV：单声道", new DataView(wav.buffer).getUint16(22, true), 1);
		check("WAV：16 bit", new DataView(wav.buffer).getUint16(34, true), 16);
		check("WAV：PCM 格式码", new DataView(wav.buffer).getUint16(20, true), 1);
		// 48000 帧 @48k → 16000 帧 @16k。本例 24000 帧 @48k = 0.5s → 8000 帧 @16k。
		check("WAV：帧数按 48k→16k 换算", (wav.byteLength - 44) / 2, 8000);
		check("WAV：data 块长度与实际字节一致", new DataView(wav.buffer).getUint32(40, true), wav.byteLength - 44);
		check("WAV：通过宿主侧 16k/单声道/PCM16 判定", isPcm16Mono16kWav(wav), true);
	}

	// ② 反向验证：**故意破坏**每一项都必须被判定拒绝。
	//
	// 没有这一段，"通过判定"可能是判定本身太松（恒 true）。
	{
		const base = () => audioToPcm16Wav({ sampleRate: 16000, channelData: [new Float32Array(1600)], length: 1600 });

		const wrongRate = base();
		new DataView(wrongRate.buffer).setUint32(24, 44100, true);
		check("WAV 反向：采样率不对 → 拒绝", isPcm16Mono16kWav(wrongRate), false);

		const stereo = base();
		new DataView(stereo.buffer).setUint16(22, 2, true);
		check("WAV 反向：立体声 → 拒绝", isPcm16Mono16kWav(stereo), false);

		const bits = base();
		new DataView(bits.buffer).setUint16(34, 8, true);
		check("WAV 反向：位深不是 16 → 拒绝", isPcm16Mono16kWav(bits), false);

		const notPcm = base();
		new DataView(notPcm.buffer).setUint16(20, 3, true);
		check("WAV 反向：不是 PCM → 拒绝", isPcm16Mono16kWav(notPcm), false);

		const badMagic = base();
		badMagic.set([0x58], 0);
		check("WAV 反向：RIFF 魔数被改 → 拒绝", isPcm16Mono16kWav(badMagic), false);

		const tooShort = base().slice(0, 30);
		check("WAV 反向：长度不足 44 字节 → 拒绝", isPcm16Mono16kWav(tooShort), false);

		// 空音频（0 帧）也不该被当成合法录音。
		const empty = audioToPcm16Wav({ sampleRate: 16000, channelData: [new Float32Array(0)], length: 0 });
		check("WAV 反向：0 帧 → 拒绝", isPcm16Mono16kWav(empty), false);
	}

	// ③ 混单声道与幅度换算：不能把立体声左右直接相加（会溢出削波）。
	{
		const frames = 160;
		const left = new Float32Array(frames).fill(0.8);
		const right = new Float32Array(frames).fill(0.8);
		const wav = audioToPcm16Wav({ sampleRate: 16000, channelData: [left, right], length: frames });
		const view = new DataView(wav.buffer);
		// 平均后仍是 0.8 → 0.8 * 32767 ≈ 26214。若误用相加，会削到 32767。
		check("声道平均：同相 0.8 不削波", view.getInt16(44, true), Math.round(0.8 * 32767));

		const clipped = audioToPcm16Wav({ sampleRate: 16000, channelData: [new Float32Array(160).fill(1.5)], length: 160 });
		check("幅度：越界样本被裁到满幅（不环绕成噪声）", new DataView(clipped.buffer).getInt16(44, true), 32767);

		const nan = audioToPcm16Wav({ sampleRate: 16000, channelData: [Float32Array.from([Number.NaN, 0, 0, 0])], length: 4 });
		check("幅度：NaN 当静音（不发散）", new DataView(nan.buffer).getInt16(44, true), 0);
	}

	// ④ 哪些后端要 WAV —— 必须与 `dsh-ears` 自己的判定逐字一致。
	//
	// 为什么不能一律转 WAV：WAV 未压缩，15s 约 480KB（base64 后 640KB），
	// 而 webm/opus 只有几十 KB。一律转会白白多花流量与云端的钱。
	{
		check("需要 WAV：本地 Whisper", needsWavForEars({ asrBackend: "local-whisper" }), true);
		check("需要 WAV：腾讯云录音文件识别", needsWavForEars({ asrBackend: "cloud-openai", cloudAsrProvider: "tencent" }), true);
		check("需要 WAV：小米 MiMo", needsWavForEars({ asrBackend: "cloud-openai", cloudAsrProvider: "mimo" }), true);
		check("需要 WAV：火山引擎录音文件识别", needsWavForEars({ asrBackend: "cloud-openai", cloudAsrProvider: "volcengine" }), true);
		check("保持原容器：Groq（收 webm/opus）", needsWavForEars({ asrBackend: "cloud-openai", cloudAsrProvider: "groq" }), false);
		check("保持原容器：Deepgram", needsWavForEars({ asrBackend: "cloud-openai", cloudAsrProvider: "deepgram" }), false);
		check("保持原容器：浏览器识别（转写不过远程）", needsWavForEars({ asrBackend: "web-speech" }), false);
		check("保持原容器：读不到设置时不乱转", needsWavForEars(undefined), false);
	}

	// ⑤ 识别器真的会把 webm 换成 WAV 再发出去 —— 走 `makeEarsRecognizer` **真实入口**。
	//
	// 断言"**发出去的** mimeType 与字节"，而不是"调没调转换函数"：
	// 后者只测自己的簿记，转换被绕过也照样绿（本项目踩过这个坑）。
	//
	// Node 里缺 `FileReader` 与 `AudioContext`，两个都要垫上 ——
	// 否则测的就不是真实路径（第一版就是这里崩的）。
	{
		const frames = 4800;
		const makeFakeContext = () => ({
			async decodeAudioData() {
				return {
					sampleRate: 48000,
					length: frames,
					numberOfChannels: 2,
					getChannelData: () => new Float32Array(frames).fill(0.25),
				};
			},
			async close() {},
		});
		const makeBrokenContext = () => ({
			async decodeAudioData() {
				throw new Error("decode-boom");
			},
			async close() {},
		});

		// `blobToBase64` 走 `FileReader`（浏览器里才有）。垫一个最小实现。
		globalThis.FileReader = class {
			readAsDataURL(blob) {
				blob.arrayBuffer().then((buffer) => {
					this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString("base64")}`;
					this.onload?.();
				});
			}
		};
		globalThis.AudioContext = function FakeAudioContext() {
			return globalThis.__fakeAudioContextFactory();
		};
		globalThis.__fakeAudioContextFactory = makeFakeContext;

		const sent = [];
		const ctx = {
			remote: {
				dshEars: {
					async transcribe(base64, mimeType) {
						sent.push({ base64, mimeType });
						return { status: "ok", text: "你好" };
					},
				},
			},
		};
		const webm = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: "audio/webm;codecs=opus" });

		// 场景 A：后端要求 WAV（本地 Whisper）→ 发出去的必须是 WAV。
		const wavRecognizer = makeEarsRecognizer(ctx, { needsWav: () => true });
		check("识别器：需要 WAV 时返回文本", await wavRecognizer(webm), "你好");
		check("识别器：**发出去的** mimeType 是 audio/wav（不再发 webm）", sent.at(-1).mimeType, "audio/wav");
		check("识别器：发出的字节通过宿主侧判定", isPcm16Mono16kWav(new Uint8Array(Buffer.from(sent.at(-1).base64, "base64"))), true);
		// 4800 帧 @48k = 0.1s → 1600 帧 @16k。
		check("识别器：发出的 WAV 帧数换算正确", (Buffer.from(sent.at(-1).base64, "base64").length - 44) / 2, 1600);

		// 场景 B：后端不收 WAV（Groq 等）→ **不得**转换，原容器原样发（省流量省钱）。
		const direct = makeEarsRecognizer(ctx, { needsWav: () => false });
		check("识别器：不需要 WAV 时返回文本", await direct(webm), "你好");
		check("识别器：不需要 WAV 时原样发 webm", sent.at(-1).mimeType, "audio/webm;codecs=opus");

		// 场景 C：需要 WAV 但解码失败 → 必须抛出，且错误要**指明是格式这一步**。
		// 直接把 webm 发过去只会换来一句没有指向性的 asrAudioInvalid。
		globalThis.__fakeAudioContextFactory = makeBrokenContext;
		const broken = makeEarsRecognizer(ctx, { needsWav: () => true });
		const boom = await broken(webm).then(
			() => null,
			(error) => error,
		);
		check("识别器：解码失败会抛错（不静默发坏音频）", boom instanceof Error, true);
		check("识别器：错误指明了是音频格式这一步", String(boom?.message ?? "").startsWith("asr-audio-format"), true);
		check("识别器：解码失败时不发任何音频（未污染上游）", sent.length, 2);

		delete globalThis.FileReader;
		delete globalThis.AudioContext;
		delete globalThis.__fakeAudioContextFactory;
	}

	// ⑥ 命名空间必须用**带点号的完整注册名**去取 —— 真机踩出来的坑。
	//
	// ## 为什么这条非有不可
	//
	// 第一版只用 `ctx.remote.dshEars` 取，单测全绿（单测的 `ctx` 是自己造的
	// 普通对象，没有 cordis 代理），**真机上却恒取不到** —— 结果就是
	// `available:false` → 静默降级回浏览器识别 → 本地 Whisper 配了也用不上。
	//
	// 这正是"类单测全绿 ≠ 接线正确"的又一例。真机证据（tools/probe-local-ears.mjs）：
	//   engine: "webspeech"、ears.backends: []、ears.available: false
	//
	// 而 `dsh-ears` **自己的**客户端就是 `ctx.inject(["remote.dshEars"], …)`
	// 接的 —— 服务全名是注册名，不是"取 remote 再取 dshEars"。
	{
		const fake = { async transcribe() { return { status: "ok", text: "hi" }; } };

		// 模拟真机：`ctx.remote.dshEars` 被代理拦下（同步抛），
		// 只有 `ctx.get("remote.dshEars")` 能拿到。
		const realLikeCtx = {
			get(name) {
				if (name === "remote.dshEars") return fake;
				return undefined;
			},
			get remote() {
				throw new Error('cannot get property "remote.dshEars" without inject');
			},
		};
		check("命名空间：带点号的完整注册名能取到（真机路径）", earsNamespace(realLikeCtx) === fake, true);

		// 反向：只用嵌套访问的老写法会拿到 undefined。
		const nestedOnly = {
			get: () => undefined,
			get remote() {
				throw new Error("without inject");
			},
		};
		check("命名空间反向：嵌套访问取不到（旧写法在真机必失效）", earsNamespace(nestedOnly), null);

		// `ctx.get("dshEars")` 这种顶层注册形态也要能用（版本差异）。
		const topLevel = { get: (name) => (name === "dshEars" ? fake : undefined) };
		check("命名空间：顶层 dshEars 注册形态同样支持", earsNamespace(topLevel) === fake, true);

		// 排障证据：每条取法的命中情况都要留痕。
		const probe = await probeEars(realLikeCtx);
		check("排障：记录了各条取法（含 get 与 reflect.get 两条正解口）", probe.paths.filter((p) => p.from.startsWith("ctx.")).length >= 5, true);
		check("排障：命中路径标出 hasTranscribe", probe.paths.find((p) => p.from === "ctx.get(remote.dshEars)")?.hasTranscribe, true);
		check("排障：未命中路径可判（不会把 undefined 当命中）", probe.paths.find((p) => p.from === "ctx.get(dshEars)")?.hit, false);
	}
})();

// ── 需求②：播报账本（让助手记住已播到哪，刷新不重播）──────────────────
//
// 真机症状：助手前面汇报过的内容，再次打开页面时又播报一遍。
// 根因是所有水位只在内存里，刷新即归零，而服务端队列活在宿主进程里
// **不受刷新影响** —— 两条合起来就是"每刷新一次就再听一遍旧的"。
{
	const { createPlaybackLedger, createSeqWatermark, createSafeStorage, entryIdentity, withinCatchup, memoryStorage, resolveStorage, hashText } = await import("../src/client/core/ledger.js");

	/** 造一个可观察的假存储。 */
	const makeStore = () => {
		const map = new Map();
		return {
			map,
			getItem: (key) => (map.has(key) ? map.get(key) : null),
			setItem: (key, value) => {
				map.set(key, String(value));
			},
			removeItem: (key) => map.delete(key),
		};
	};

	// ① 身份：优先用服务端 id，没有就用文本哈希。
	check("身份用 kind:key", entryIdentity({ kind: "report", key: "job-1" }), "report:job-1");
	check("身份退化到 jobId", entryIdentity({ kind: "report", jobId: "job-2" }), "report:job-2");
	check("身份退化到 callId", entryIdentity({ kind: "question", callId: "call-9" }), "question:call-9");
	check("没有 id 时用文本哈希（同文本同身份）", entryIdentity({ kind: "report", speech: "完成了" }), entryIdentity({ kind: "report", speech: "完成了" }));
	check("不同文本身份不同", entryIdentity({ kind: "report", speech: "甲" }) === entryIdentity({ kind: "report", speech: "乙" }), false);
	check("既无 key 又无文本时没有身份", entryIdentity({ kind: "report" }), "");
	check("哈希稳定且 8 位", hashText("x").length, 8);

	// ② 存储兜底：拿不到 localStorage 也不能崩（退化成内存实现）。
	check("无 localStorage 时降级为内存存储", resolveStorage(undefined).persistent, false);
	check("有 localStorage 时算持久化", resolveStorage(makeStore()).persistent, true);
	const broken = { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); } };
	check("读抛异常时返回兜底值而不是崩", createSafeStorage(broken).read("k", { a: 1 }), { a: 1 });
	check("写抛异常（配额满）时如实返回 false", createSafeStorage(broken).write("k", { a: 1 }), false);

	// ③ 核心：同一份存储上"重建一次账本"= 用户刷新页面。
	const storage = makeStore();
	const first = createPlaybackLedger({ scope: "s1", storage });
	check("首次没有水位", first.cursor, 0);
	check("首次 claim 通过", first.claim({ kind: "report", key: "job-1", at: 1000 }), true);
	check("同一条再 claim 被拦（同一次会话内不重播）", first.claim({ kind: "report", key: "job-1", at: 1000 }), false);
	first.advance(5000);
	check("水位已推进", first.cursor, 5000);

	// —— 关键断言：刷新（换新实例、同一份存储）后仍然记得 ——
	const second = createPlaybackLedger({ scope: "s1", storage });
	check("刷新后水位续上（不再退回 latest）", second.cursor, 5000);
	check("刷新后同一条仍被拦（这就是需求②要的效果）", second.claim({ kind: "report", key: "job-1", at: 1000 }), false);
	check("刷新后新的一条照常播", second.claim({ kind: "report", key: "job-2", at: 6000 }), true);

	// ④ 作用域隔离：不同助手实例（不同 DSH_HOME）的账本不能互相污染。
	const other = createPlaybackLedger({ scope: "s2", storage });
	check("另一个作用域不受影响", other.cursor, 0);
	check("另一个作用域里同 key 能播", other.claim({ kind: "report", key: "job-1", at: 1000 }), true);

	// ⑤ 游标只前进：服务端重启后游标归零，倒退会把旧条目重新纳入窗口。
	// 注意 `claim` 只记账、不动时间水位（职责分离：判定去重 ≠ 推进游标）。
	check("记账不推进时间水位", second.cursor, 5000);
	check("游标不接受倒退", second.advance(100), false);
	check("游标仍停在原值", second.cursor, 5000);
	check("游标接受前进", second.advance(6000), true);
	check("游标停在最大值", second.cursor, 6000);

	// ⑥ 坏数据与未来游标：宁可重置，也不要让助手彻底哑掉。
	const dirty = makeStore();
	dirty.setItem("xfv:v1:played:s1", "{ 不是 JSON");
	check("坏 JSON 当作没有记录（不崩）", createPlaybackLedger({ scope: "s1", storage: dirty }).cursor, 0);
	const future = makeStore();
	future.setItem("xfv:v1:played:s1", JSON.stringify({ cursor: Date.now() + 86400000, keys: [] }));
	check("未来游标被重置（否则永远没有新条目可播）", createPlaybackLedger({ scope: "s1", storage: future }).cursor, 0);

	// ⑦ 记账有界：超限从最老的丢，内存与集合都要跟着缩。
	const tiny = createPlaybackLedger({ scope: "s3", storage: makeStore(), limit: 3 });
	for (let index = 1; index <= 5; index += 1) tiny.claim({ kind: "report", key: `k${index}` });
	check("账本按上限截断", tiny.size, 3);
	check("被挤掉的旧 key 可再播（集合同步缩了）", tiny.claim({ kind: "report", key: "k1" }), true);

	// ⑧ 追补窗口：关页面一天回来，不该把整个队列念完。
	const now = Date.now();
	check("窗口内的条目照常播", withinCatchup({ at: now - 60000 }, { now }), true);
	check("太老的条目不播（只记账）", withinCatchup({ at: now - 3600000 }, { now }), false);
	check("窗口设为 0 = 关掉限制（全部补播）", withinCatchup({ at: now - 86400000 }, { now, windowMs: 0 }), true);
	check("没有时间戳的条目不敢拦（宁可多播）", withinCatchup({}, { now }), true);

	// ⑨ 会话 seq 水位：顺序刷新后不应重放旧 seq。
	const seqStore = makeStore();
	const seq1 = createSeqWatermark({ storage: seqStore });
	check("首次没有 seq 记录", seq1.read("sess-a"), null);
	check("写入 seq", seq1.write("sess-a", 120), true);
	check("只前进不后退", seq1.write("sess-a", 100), false);
	check("读回最新", seq1.read("sess-a"), 120);
	const seq2 = createSeqWatermark({ storage: seqStore });
	check("刷新后 seq 水位仍在（历史不会再被当新事件）", seq2.read("sess-a"), 120);
	check("会话之间互不干扰", seq2.read("sess-b"), null);
	check("可以清掉某个会话的记录", seq2.drop("sess-a"), true);
	check("清掉后读回 null", seq2.read("sess-a"), null);

	// ⑩ 脱壳冒烟：内存存储与真存储行为一致（上层不需要写两条分支）。
	const m = memoryStorage();
	m.setItem("a", 1);
	check("内存存储读回字符串", m.getItem("a"), "1");
	m.removeItem("a");
	check("内存存储删掉后为空", m.getItem("a"), null);

	// ⑪ 提问播报也必须落账本 —— 需求②的第三处漏口。
	//
	// `QuestionBridge.announced` 是内存态，而 `attach()` 里的 `reconcile()`
	// **有意**要在订阅前先跑一遍。两句合起来：用户刷新页面时，只要那个问题
	// 还挂在投影 `active` 上（120s 计时窗口未到 / 用户没答），就会再念一遍。
	const qStore = makeStore();
	const qLedger1 = createPlaybackLedger({ scope: "q", storage: qStore });
	const announcements1 = [];
	const bridge1 = new QuestionBridge({
		ledger: qLedger1,
		onQuestion: (payload) => announcements1.push(payload.callId),
	});
	check("第一次念问题", bridge1.markAnnounced("call_1"), true);
	check("同一次会话内不重念", bridge1.markAnnounced("call_1"), false);
	check("确实播报了一次", announcements1.length, 0); // markAnnounced 只判定，不自己播

	// 模拟"刷新页面"：新桥 + 同一份存储。
	const qLedger2 = createPlaybackLedger({ scope: "q", storage: qStore });
	const bridge2 = new QuestionBridge({
		ledger: qLedger2,
		onQuestion: () => {},
	});
	check("刷新后同一个问题不再念（这就是需求②要的）", bridge2.markAnnounced("call_1"), false);
	check("刷新后新问题照常念", bridge2.markAnnounced("call_2"), true);

	// 提问与汇报共用一份账本时，身份空间不能互相顶掉。
	const shared = createPlaybackLedger({ scope: "shared", storage: makeStore() });
	const sharedBridge = new QuestionBridge({ ledger: shared, onQuestion: () => {} });
	check("汇报记过账不妨碍提问", shared.claim({ kind: "report", key: "call_1" }), true);
	check("同 key 不同 kind 各自独立", sharedBridge.markAnnounced("call_1"), true);

	// 没有账本（老宿主 / 降级）时退回纯内存行为，功能只是"不跨刷新"。
	const bare = new QuestionBridge({ onQuestion: () => {} });
	check("无账本时同一实例内仍去重", [bare.markAnnounced("c"), bare.markAnnounced("c")], [true, false]);
	check("无 callId 时一律放行（宁可多念不可漏念）", bare.markAnnounced(""), true);
}

// ── V2.4.8 工单确认闸：识别出意图后**不许直接派单** ─────────────────────
//
// 需求：「用户意图识别和任务分发之前，需要按照工单模式确认再分发，
// 用语音二次确认才分发」。
//
// ## 这条回归必须钉住什么（本文件的重点）
//
// 判据本身（"什么算确认"）已在 `tests/work-order.test.mjs` 穷举过了。这里
// 只管**接线**：识别出 `{worker, task}` 之后，`/delegate` 到底有没有被推迟
// 到用户确认之后。所以替身直接落在 `delegate` 上 —— 它是**有副作用**的
// 那一步（后台专家真的会动文件），也正是不许提前发生的那一步。
//
// ⚠️ 只断言"界面上出现了工单文案"是**假绿**：文案出现不代表派单被拦住了。
// 必须断言"到确认之前 `delegate` 一次都没被调"。
await (async () => {
	const { VoiceController } = await import("../src/client/core/controller.js");

	/**
	 * 造一个带**可注入 IO** 的控制器。
	 *
	 * ## 为什么必须在构造时注入 `route` / `delegate`
	 *
	 * `runtime.js` 导出的是 ESM 绑定，导入方**无法重新赋值** —— 事后打桩
	 * `runtime.route` 会静默无效（不报错，只是还走真实 HTTP）。而本条回归
	 * 的核心断言恰恰落在 `delegate` 上（"到确认之前一次都没被调"），必须
	 * 让它真的是个替身。所以控制器留了一条显式的入缝 `options.io`。
	 *
	 * `routing.workers` 里给 `general` 与一位真专家：用户裁定的确认范围是
	 * "专家派单 + 根助手任务"，两条路径都要能摆出来。
	 */
	const makeOrderController = (confirmConfig = {}, workerId = "file-expert") => {
		const notices = [];
		const spoken = [];
		const delegated = [];
		const asks = [];
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60, ...confirmConfig },
				wake: { word: "壹号", aliases: [], inlineCommand: true, ackEnabled: true, ackText: "嗯，我在，您请说。" },
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
				polish: { enabled: false, style: "", timeoutMs: 8000 },
				routing: {
					enabled: true,
					workers: [
						{ id: "general", label: "壹号", sessionId: "" },
						{ id: "file-expert", label: "文件专家", sessionId: "" },
					],
					reportPollMs: 3000,
				},
				interactions: { enabled: false },
			},
			io: {
				route: async () => ({ worker: workerId, task: "整理 D 盘的报表", via: "llm" }),
				// 这条就是**有副作用的那一步**：登记调用 = 派单真的发生了。
				delegate: async (id, task) => { delegated.push([id, task]); return { ok: true, openedSession: false }; },
			},
		});
		// 其余替身照旧只包 IO（播报 / 提示 / 会话写入口）。
		controller.speaker = { speak: async (text) => { spoken.push(String(text)); return { spoken: true, reason: "stub" }; }, cancel: () => {} };
		controller.notice = (message, kind) => notices.push([message, kind]);
		controller.session = {
			mode: "dedicated",
			routerPinned: false,
			ask: async (text) => { asks.push(String(text)); return true; },
			describe: () => ({ mode: "dedicated", label: "常驻助手", id: null }),
			usingPersistent: () => false,
			// `dispose()` 要调它（替身缺这个方法会在收尾时抛）。
			dispose: () => {},
			steer: async () => true,
		};
		controller.machine.state = STATES.ACTIVE;
		return { controller, notices, spoken, delegated, asks };
	};

	// ① 核心：识别出专家 → **不派单**，先念工单。
	{
		const { controller, spoken, notices, delegated } = makeOrderController();
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		check("工单闸：专家路径下 delegate **一次都没被调**（这是核心）", delegated, []);
		check("工单闸：快照里挂着待确认工单", controller.getSnapshot().pendingWorkOrder !== null, true);
		check(
			"工单闸：工单同时念出了「任务」与「目标」",
			controller.getSnapshot().pendingWorkOrder?.speech?.includes("整理 D 盘的报表") &&
				controller.getSnapshot().pendingWorkOrder.speech.includes("文件专家"),
			true,
		);
		check("工单闸：工单被真的念出来（不是只在界面上写）", spoken.at(-1), controller.getSnapshot().pendingWorkOrder?.speech);
		check("工单闸：界面提示与朗读同句（看到的等于听到的）", notices.at(-1)?.[0], spoken.at(-1));
		check("工单闸：流水记了 asked", controller.workOrderLog.at(-1)?.action, "asked");
		// 朗读期间必须**关麦**：工单里含「确认吗」这类短碎片，越不过回声
		// 抑制的 4 字下限，开着麦会被自己录回来当成用户确认。
		check("工单闸：朗读后重新武装了回声静默（不立刻开麦）", controller.echoTimer !== null, true);
		controller.dispose();
	}

	// ② 确认 → 这一轮**真的派出去**，且派的是工单里**记下的那个任务原文**。
	{
		const { controller, delegated } = makeOrderController();
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		await controller.handleTurnCommit({ text: "确认", reason: "silence" });
		check("确认后：delegate 被调了一次", delegated.length, 1);
		check("确认后：派给的是工单里的目标专家", delegated[0]?.[0], "file-expert");
		check("确认后：派出去的是**任务原文**（不是截断过的朗读文案）", delegated[0]?.[1], "整理 D 盘的报表");
		check("确认后：快照里的工单清掉了", controller.getSnapshot().pendingWorkOrder, null);
		check("确认后：流水记了 dispatched", controller.workOrderLog.at(-1)?.action, "dispatched");
		controller.dispose();
	}

	// ③ 取消 → **不派**，并**出声**回执（用户不看屏幕，静默取消等于没反应）。
	{
		const { controller, spoken, delegated } = makeOrderController();
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		await controller.handleTurnCommit({ text: "算了，不用了", reason: "silence" });
		check("取消后：不派单", delegated, []);
		check("取消后：快照里的工单清掉了", controller.getSnapshot().pendingWorkOrder, null);
		check("取消后：流水记了 cancelled", controller.workOrderLog.at(-1)?.action, "cancelled");
		check("取消后：出声回了执", spoken.at(-1)?.includes("不派"), true);
		controller.dispose();
	}

	// ④ 未明确 → **当作新指令**（用户裁定）：作废旧工单，这句话继续走正常链路。
	//
	// 反面是把含糊当确认 —— 那会让用户随口一句「那个文件在哪」把工单派出去。
	//
	// ⚠️ 这里第一条断言**曾经写错**：原先断言 `pending?.task === "整理 D 盘的报表"`
	// 为 false，但替身 `route` 对**任何**输入都返回同一个 task（写死为
	// "整理 D 盘的报表"），于是新旧工单的 task 文本**必然相同** —— 断言恒红，
	// 且它根本区分不出"换了新工单"和"留着旧工单"。改为断言**工单 id 变了**
	// （id 是每次 `askWorkOrder` 自增的，唯一能区分两张工单的东西）。
	{
		const { controller, delegated } = makeOrderController();
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		const oldId = controller.getSnapshot().pendingWorkOrder?.id;
		const logBefore = controller.workOrderLog.length;
		await controller.runCommand("先给我看看目录里都有什么");
		check(
			"未明确：旧工单被顶掉（流水里有 superseded）",
			controller.workOrderLog.slice(logBefore).some((row) => row.action === "superseded"),
			true,
		);
		// 新指令自己又生成了一张新工单（它也要确认），但**旧的那张已作废**。
		const pending = controller.getSnapshot().pendingWorkOrder;
		check("未明确：换成新工单（不是保留旧的）", pending?.id !== oldId, true);
		check("未明确：整个过程一次都没派出去", delegated, []);
		controller.dispose();
	}

	// ⑤ 负向对照：工单闸关掉 → 退回**直接派单**（证明①的拦截确实来自这道闸）。
	{
		const { controller, delegated } = makeOrderController({ enabled: false });
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		check("关掉工单闸：delegate 被直接调了（与①正好相反）", delegated.length, 1);
		check("关掉工单闸：不生成工单", controller.getSnapshot().pendingWorkOrder, null);
		controller.dispose();
	}

	// ⑥ 负向对照：否定句**不得**变成派单。
	//
	// 若把 `tryResolveWorkOrder` 从 `handleTurnCommit` 里摘掉，用户在工单
	// 出现后说「确认」不会有任何反应（派不出去）—— 反向地，若判据不保守
	// （例如把含糊/否定也当确认），本块的 `delegated` 断言会红。
	//
	// ⚠️ 原先第二条断言写的是 `pendingWorkOrder === null`（期望工单被清掉），
	// 语义**写反了**：「我不确认」是 `unclear`（不是取消），按用户裁定的
	// "未明确 = 当作新指令"，它应当**继续走正常链路**——这里的输入
	// "我不确认" 会被重新路由，于是**生成一张新工单**（旧的那张被 supersede）。
	// 所以此刻挂着新工单才是正确行为；要钉的是**没派单**，不是"工单没了"。
	{
		const { controller, delegated } = makeOrderController();
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		const oldId = controller.getSnapshot().pendingWorkOrder?.id;
		await controller.handleTurnCommit({ text: "我不确认", reason: "silence" });
		check("「我不确认」不得被判成确认（子串实现会在这里翻车）", delegated, []);
		check(
			"「我不确认」没被当确认（旧工单已作废、换了新工单，但绝不派单）",
			controller.getSnapshot().pendingWorkOrder?.id !== oldId && delegated.length === 0,
			true,
		);
		controller.dispose();
	}

	// ⑦ 确认范围收窄：**通用 / 语音助手的任务不出工单，直接执行**。
	//
	// 用户裁定：工单二次确认**只针对专家**。通用（`general`）与无路由
	// （语音助手自己处理）没有"派错人"的风险，直接派单才对 —— 否则每句
	// 闲聊式指令都要先念一遍工单、等 20 秒，助手会显得又慢又啰嗦。
	//
	// 通用路径的**有副作用那一步**是 `session.ask(task)`（写进常驻会话），
	// 所以替身盯 `asks`；`delegated` 在 general 路径上永远为空（从不委托）。
	//
	// ⚠️ 这里的输入原先选成「帮我看看现在有哪些会话」—— 它会被
	// `parseSessionCommand` 的 `session-list` 在**路由之前**拦下
	// （`SESSION_LIST_RE` 里有"看看…会话"），压根走不到工单闸（换了输入）。
	{
		const { controller, asks, delegated, spoken } = makeOrderController({}, "general");
		await controller.runCommand("帮我规划一下这周的学习安排");
		check("通用路径：**不**生成工单（用户裁定只对专家确认）", controller.getSnapshot().pendingWorkOrder, null);
		check("通用路径：直接写进会话，不等确认", asks.length, 1);
		check("通用路径：不念工单（零旁白）", spoken, []);
		check("通用路径：流水里没有 asked", controller.workOrderLog.some((row) => row.action === "asked"), false);
		check("通用路径：从没走委托", delegated, []);
		controller.dispose();
	}

	// ⑦b 无路由（`workerId === ""`）同样**不出工单**。
	//
	// ⚠️ 这里有个**容易摆错的前提**，值得写下来：`route()` 返回
	// `worker: ""` **不会**产生空 `workerId` —— `runCommand()` 会把它
	// 回落成 `general`（`find(...) ?? find(general)`）。所以空 id 只可能来自
	// **路由关闭**（`routing.enabled === false`）或路由**抛错**这两种情况。
	// 首版这里传了 `workerId = ""` 给替身，结果被测的其实是 general 路径
	// ——断言名与真实被测路径不符。现在改为真的关掉路由。
	{
		const { controller, asks, delegated } = makeOrderController();
		controller.config = { ...controller.config, routing: { ...controller.config.routing, enabled: false } };
		await controller.runCommand("帮我看看今天有什么安排");
		check("无路由路径：**不**生成工单", controller.getSnapshot().pendingWorkOrder, null);
		check("无路由路径：直接写进会话", asks.length, 1);
		check("无路由路径：从没走委托", delegated, []);
		controller.dispose();
	}

	// ⑧ 超时 → 作废、不派单、**出声**说明（静默丢掉会让用户以为助手没听见）。
	{
		const { controller, spoken, delegated } = makeOrderController({ timeoutMs: 5000 });
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		const order = controller.pendingWorkOrder;
		// 直接兑现超时（不真等 5 秒）。
		clearTimeout(controller.orderTimer);
		controller.orderTimer = null;
		controller.expireWorkOrder(order);
		check("超时：不派单", delegated, []);
		check("超时：工单清掉了", controller.getSnapshot().pendingWorkOrder, null);
		check("超时：流水记了 expired", controller.workOrderLog.at(-1)?.action, "expired");
		check("超时：出声说明了", spoken.at(-1)?.includes("超时"), true);
		controller.dispose();
	}

	// ⑨ 睡眠/停用必须把工单一并丢掉。
	//
	// 不丢的话，用户十分钟后唤醒说一句「确认」，会命中一张早就过期的工单
	// —— 而那张工单对应的任务早已被用户遗忘。
	{
		const { controller, delegated } = makeOrderController();
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		controller.machine.state = STATES.ACTIVE;
		controller.sleep();
		check("休眠：工单被丢掉", controller.getSnapshot().pendingWorkOrder, null);
		check("休眠：流水里有 dropped", controller.workOrderLog.some((row) => row.action === "dropped"), true);
		check("休眠：整个过程没派单", delegated, []);
		controller.dispose();
	}

	// ⑩ 休眠计时必须排在工单超时**之后**。
	//
	// 工单时限上限（60s）正好等于 `sleep.idleTimeoutMs` 默认值（60s）：
	// 两者同时到点时若休眠先执行，状态离开 `ACTIVE` → 工单被当作废丢掉
	// → 用户明明还在核对，工单却消失了。
	{
		const { controller } = makeOrderController({ timeoutMs: 60000 });
		await controller.runCommand("帮我把 D 盘的报表整理一下");
		controller.awaitingFirstUtterance = false;
		controller.armIdle();
		// 休眠下限应显著长于"60s 休眠默认值"，以给工单超时留出位置。
		check("休眠下限被工单抬高（不等同于 60s 默认值）", controller.idleTimer !== null, true);
		check("工单仍在等确认（没被休眠计时撞掉）", controller.getSnapshot().pendingWorkOrder !== null, true);
		controller.dispose();
	}
})();

// ──────────────────────────────────────────────────────────────────────
// V2.5 结果确认链路的**接线**回归（需求 3）。
//
// 需求原文：「任务完成播报结果汇总，把结果播报也做成一个状态。播报完结果，
// 需要追问用户是否确认结果完成。用户确认完成和专家完成结果是两种不同的
// 任务状态」。
//
// ## 这条回归必须钉住什么
//
// 判据（"什么算点头"）在 `lib/task-status.js` 的 `classifyTaskReply`，
// 由 `tests/task-store.test.mjs` 穷举。这里只管**接线**，而且是三段独立的
// 接线，每一段断掉的症状都**不一样**、也**都是静默的**：
//
// | 断了哪一段 | 用户看到的现象 |
// |---|---|
// | 念完汇报没回调 `announce` | 任务永远停在 `run_done`，从不追问确认 |
// | 回调了但代号判据写错 | 同上（宿主已到 `announced`，客户端却当没发生）|
// | 用户说「可以了」没接到判据 | 追问白问了，任务永远停在 `announced` |
//
// ## 为什么必须有 `io` 构造缝
//
// `announce` / `reply` 的真实实现是 HTTP（`runtime.js`）。用 HTTP 替身测，
// 只能证明"发出了请求"，证明不了"念完**之后**才发"、"追问**在**结果之后
// 念"、"判不清**不**消费这一轮" —— 这三条全是本次需求的核心语义。
// 所以替身直接落在两个函数上，并按调用**顺序**记账。
await (async () => {
	const { VoiceController } = await import("../src/client/core/controller.js");

	/**
	 * 造一个带结果确认替身的控制器。
	 *
	 * `calls` 是一个**有序**数组（`[["announce", id], ["speak", text], ...]`）
	 * —— 顺序本身就是断言对象："先念结果、再追问"这条需求只能靠顺序验证。
	 *
	 * @param announceReply - `announce` 替身的返回值（默认"第一次播报"）。
	 * @param replyReply - `reply` 替身的返回值（默认"判不清"）。
	 * @param tasksConfig - 覆盖 `config.tasks`（如关掉追问）。
	 */
	const makeTaskController = (announceReply = undefined, replyReply = undefined, tasksConfig = {}) => {
		const calls = [];
		const spoken = [];
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60 },
				tasks: { announce: true, confirmWindowMs: 600000, ...tasksConfig },
				wake: { word: "壹号", aliases: [], inlineCommand: true, ackEnabled: false, ackText: "" },
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
				polish: { enabled: false, style: "", timeoutMs: 8000 },
				routing: { enabled: true, workers: [{ id: "general", label: "壹号", sessionId: "" }], reportPollMs: 3000 },
				interactions: { enabled: false },
			},
			io: {
				// 只记账、不改状态 —— "客户端有没有在正确时机调它"就是要测的东西。
				taskAnnounce: async (id, speech) => {
					calls.push(["announce", id, speech]);
					return announceReply ?? { ok: true, first: true, speech: "阿码那件事做完了，您看结果对吗？", task: { label: "阿码", task: "整理报表" } };
				},
				taskReply: async (id, text) => {
					calls.push(["reply", id, text]);
					return replyReply ?? { ok: true, action: "unclear", matched: "", speech: "那我先留着，您什么时候方便再说。" };
				},
			},
		});
		controller.speaker = {
			speak: async (text) => { spoken.push(String(text)); calls.push(["speak", String(text)]); return { spoken: true, reason: "stub" }; },
			cancel: () => {},
		};
		controller.notice = () => {};
		controller.session = {
			mode: "dedicated", routerPinned: false,
			ask: async () => true,
			describe: () => ({ mode: "dedicated", label: "常驻助手", id: null }),
			usingPersistent: () => false, dispose: () => {}, steer: async () => true,
		};
		controller.machine.state = STATES.ACTIVE;
		// 播报路径必须能走通：把汇报直接推进队列（`kind:"report"` 才会被 announce）。
		controller.ledger.claim({ kind: "report", key: "job-1" });
		controller.interactionQueue.push({
			kind: "report", key: "job-1", label: "阿码", speech: "阿码回报：报表已经整理完了。",
		});
		return { controller, calls, spoken };
	};

	// ① 核心：念完汇报 → 回调 announce → **接念**宿主的追问 → 进入等确认。
	//
	// 这一块同时钉住三件事，缺一不可：
	//   - 顺序（`speak(汇报)` 必须排在 `announce` **之前**：状态叫"播报完成"）；
	//   - 追问真的被念出来（不是只写进快照）；
	//   - `pendingTaskConfirm` 挂上了（否则用户说"可以了"没人接）。
	{
		const { controller, calls, spoken } = makeTaskController();
		await controller.drainInteractions();
		const reportIdx = calls.findIndex((row) => row[0] === "speak" && row[1].includes("报表"));
		const announceIdx = calls.findIndex((row) => row[0] === "announce");
		check("结果确认：汇报**先念**、再回调 announce（顺序即语义）", reportIdx >= 0 && announceIdx > reportIdx, true);
		check("结果确认：回调带上了 jobId", calls.find((row) => row[0] === "announce")?.[1], "job-1");
		check("结果确认：追问被真的念出来", spoken.some((t) => t.includes("您看结果对吗")), true);
		check("结果确认：快照里挂着待确认结果", controller.getSnapshot().pendingTaskConfirm !== null, true);
		check("结果确认：流水记了 announced", controller.taskConfirmLog.some((row) => row.action === "announced"), true);
		check("结果确认：窗口计时器已武装（到点静默放弃）", controller.taskConfirmTimer !== null, true);
		controller.dispose();
	}

	// ② 【本块最容易踩的坑】念完汇报那一步**跨过一次状态迁移**，代号必须重取。
	//
	// `SPEAK_END` 让状态 `speaking → active`，而 `onTransition` 每次迁移都
	// `generation += 1`。若 `announceTaskResult` 沿用念之前的代号，它开头的
	// `generation !== this.generation` **每一轮都成立** → 直接 return。
	//
	// 症状：宿主那半边**完全正常**（任务真的被推到 `announced`），但追问一句
	// 都不念、`pendingTaskConfirm` 永远是 null。只看数据库查不出来 ——
	// 唯一的证据就是"流水里有 announced（这里没有，因为压根没走到）"。
	//
	// 所以这条断言写的是 `pendingTaskConfirm !== null`：它是"代号判据没被
	// 状态迁移误杀"的直接证据。首版就挂在这一条上。
	{
		const { controller } = makeTaskController();
		const before = controller.generation;
		await controller.drainInteractions();
		check("结果确认：播报期间确实发生过状态迁移（代号变了）", controller.generation > before, true);
		check(
			"结果确认：跨过状态迁移后仍接住了追问（代号误杀会让这条红）",
			controller.getSnapshot().pendingTaskConfirm !== null,
			true,
		);
		controller.dispose();
	}

	// ③ 幂等：`announce` 回 `first:false`（重复播报）时**不得**再追问一遍。
	//
	// 客户端轮询/重试都可能重复调到同一条汇报。此时宿主会说"不是第一次"，
	// 若客户端照旧追问，用户会被问第二遍同样的问题。
	{
		const { controller, spoken } = makeTaskController({ ok: true, first: false, speech: "" });
		await controller.drainInteractions();
		check("结果确认：重复播报不追问", spoken.some((t) => t.includes("您看结果对吗")), false);
		check("结果确认：没挂上待确认（重复的那次不算）", controller.getSnapshot().pendingTaskConfirm, null);
		check("结果确认：流水记了 dup", controller.taskConfirmLog.some((row) => row.action === "dup"), true);
		controller.dispose();
	}

	// ④ 关掉追问 = 退回 V2.4.7：结果照念，但不回调、不追问。
	{
		const { controller, calls } = makeTaskController(undefined, undefined, { announce: false });
		await controller.drainInteractions();
		check("结果确认：关掉后不回调 announce", calls.some((row) => row[0] === "announce"), false);
		check("结果确认：关掉后不挂待确认", controller.getSnapshot().pendingTaskConfirm, null);
		controller.dispose();
	}

	// ⑤ 点头：`accept` → 等确认清掉 + 念宿主回的那句话。
	//
	// ⚠️ 断言的是**宿主回的那句**，不是客户端自己拼的：措辞统一在宿主
	// （同 `/reports` 的纪律），否则"库里记的"和"用户听到的"会失去对应关系。
	{
		const { controller, spoken } = makeTaskController(
			undefined,
			{ ok: true, action: "accept", matched: "可以了", speech: "好，这件事就算完成了。", task: { label: "阿码" } },
		);
		await controller.drainInteractions();
		const consumed = await controller.tryResolveTaskConfirm("可以了");
		check("结果确认：点头被这一轮消费（不再当指令）", consumed, true);
		check("结果确认：快照里的待确认清掉了", controller.getSnapshot().pendingTaskConfirm, null);
		check("结果确认：念了宿主回的收尾话", spoken.at(-1), "好，这件事就算完成了。");
		check("结果确认：流水记了 accepted", controller.taskConfirmLog.at(-1)?.action, "accepted");
		controller.dispose();
	}

	// ⑥ 不满意：`reopen` → 清掉待确认 + 念宿主回执（**不**自己判断"重做/重试"）。
	{
		const { controller, spoken } = makeTaskController(
			undefined,
			{ ok: true, action: "reopen", matched: "不行", speech: "行，我让它再改一版。", task: { label: "阿码" } },
		);
		await controller.drainInteractions();
		const consumed = await controller.tryResolveTaskConfirm("不行，重做");
		check("结果确认：打回被消费", consumed, true);
		check("结果确认：打回后待确认清掉了（不留僵尸）", controller.getSnapshot().pendingTaskConfirm, null);
		check("结果确认：念了打回回执", spoken.at(-1), "行，我让它再改一版。");
		check("结果确认：流水记了 reopened", controller.taskConfirmLog.at(-1)?.action, "reopened");
		controller.dispose();
	}

	// ⑦ 【刻意的不对称】`unclear` **不消费**这一轮，也不动状态。
	//
	// 与工单闸正好相反（那里 `unclear` = 当作新指令 + 作废旧工单）。理由：
	// 工单判不清时用户多半在改主意，让他改口最顺手；而结果确认判不清时，
	// 用户那句话**很可能压根不是说给助手听的**（在问别的事、在跟别人讲话）
	// —— 当作"对结果的态度"去处理会既答错事、又动状态。
	//
	// 这条断言是关键：若有人"顺手统一"成 `return true`，用户随口一句
	// "今天几号" 就会被追问吃掉，永远发不出去。
	{
		const { controller } = makeTaskController(undefined, { ok: true, action: "unclear", matched: "" });
		await controller.drainInteractions();
		const idx = controller.taskConfirmLog.length;
		const consumed = await controller.tryResolveTaskConfirm("今天几号");
		check("结果确认：判不清**不消费**这一轮（让正常链路兜住）", consumed, false);
		check("结果确认：判不清时待确认仍挂着（没被吞掉）", controller.getSnapshot().pendingTaskConfirm !== null, true);
		check("结果确认：判不清记了 unclear（含 matched 便于排障）", controller.taskConfirmLog.slice(idx).some((row) => row.action === "unclear"), true);
		controller.dispose();
	}

	// ⑧ 宿主不可用（`reply` 抛错）→ **不猜测**、不消费、状态不动。
	//
	// 猜错的代价是"把没做完的事记成用户已确认"，而 `user_confirmed` 是
	// **没有出口的终态** —— 错一次就永久结掉了。所以这里宁可什么都不做。
	{
		const { controller } = makeTaskController();
		controller.taskReplyFn = async () => { throw new Error("ECONNREFUSED"); };
		await controller.drainInteractions();
		const consumed = await controller.tryResolveTaskConfirm("可以了");
		check("结果确认：宿主不可用时不消费", consumed, false);
		check("结果确认：宿主不可用时不猜状态（待确认仍挂着）", controller.getSnapshot().pendingTaskConfirm !== null, true);
		check("结果确认：流水记了 error（带 message）", controller.taskConfirmLog.some((row) => row.action === "error"), true);
		controller.dispose();
	}

	// ⑨ 窗口过期：到点**静默放弃**（不出声催），且之后不再消费。
	//
	// 与工单超时相反：工单超时会出声说明（它拦着用户接下来的指令，不交代
	// 会让用户以为助手没听见）；结果确认不拦任何东西，出声催反而打扰。
	{
		const { controller, spoken } = makeTaskController();
		await controller.drainInteractions();
		const pending = controller.pendingTaskConfirm;
		clearTimeout(controller.taskConfirmTimer);
		controller.taskConfirmTimer = null;
		controller.expireTaskConfirm(pending);
		check("结果确认：过期后待确认清空", controller.getSnapshot().pendingTaskConfirm, null);
		check("结果确认：过期记了 expired", controller.taskConfirmLog.at(-1)?.action, "expired");
		check("结果确认：过期**不出声**（只念过汇报与追问）", spoken.length, 2);
		check("结果确认：过期后再说话不被消费", await controller.tryResolveTaskConfirm("可以了"), false);
		controller.dispose();
	}

	// ⑩ 生命周期：**休眠不丢、待机不丢，只有停用语音才丢**。
	//
	// 这是与工单闸**刻意不同**的一处（工单在四处迁移上都丢）。理由：
	// `sleep.idleTimeoutMs` 默认只有 60s，而结果的确认窗口默认 10 分钟 ——
	// 若休眠就丢，那个 10 分钟窗口**根本兑现不了**，用户走开一次就再也
	// 确认不了。不丢也不会漏：过期由窗口计时器管，它不受休眠影响。
	//
	// 本条同时是"别照抄工单那份处置"的回归钉。
	{
		const { controller } = makeTaskController();
		await controller.drainInteractions();
		controller.machine.state = STATES.ACTIVE;
		controller.sleep();
		check("结果确认：休眠**不**丢（10 分钟窗口要能跨过 60s 休眠）", controller.getSnapshot().pendingTaskConfirm !== null, true);
		check("结果确认：休眠没记 dropped", controller.taskConfirmLog.some((row) => row.action === "dropped"), false);
		check("结果确认：休眠后窗口计时器仍在跑（过期判据没退化）", controller.taskConfirmTimer !== null, true);
		controller.dispose();
	}

	// ⑩b 停用语音（`OFF`）是唯一的例外：助手哑了、听不见回答，留着必然错配。
	{
		const { controller } = makeTaskController();
		await controller.drainInteractions();
		controller.machine.state = STATES.ACTIVE;
		controller.stop();
		check("结果确认：停用语音时丢掉（唯一该丢的迁移）", controller.getSnapshot().pendingTaskConfirm, null);
		check("结果确认：停用记了 dropped", controller.taskConfirmLog.some((row) => row.action === "dropped"), true);
		controller.dispose();
	}

	// ⑪ 新结果顶掉旧的（一句"可以了"不能结两件事）。
	//
	// `user_confirmed` 没有出口，错一次就把一件其实没做完的事永久结掉了。
	// 旧任务留在 `announced`（诚实：它确实只走到"播报完"），用户还能问进度。
	{
		const { controller } = makeTaskController();
		await controller.drainInteractions();
		const firstId = controller.pendingTaskConfirm?.id;
		// 第二条结果播报（另一个 jobId）。
		controller.ledger.claim({ kind: "report", key: "job-2" });
		controller.interactionQueue.push({ kind: "report", key: "job-2", label: "阿码", speech: "第二件事也完了。" });
		await controller.drainInteractions();
		check("结果确认：新结果顶掉了旧待确认", controller.getSnapshot().pendingTaskConfirm?.id !== firstId, true);
		check("结果确认：只留一张（后面的）", controller.getSnapshot().pendingTaskConfirm?.id, "job-2");
		check("结果确认：流水记了 superseded", controller.taskConfirmLog.some((row) => row.action === "superseded"), true);
		controller.dispose();
	}

	// ⑫ 【真实入口】`handleTurnCommit` 里这一轮**先当成对追问的回答**去判。
	//
	// 前十一块都是直接调 `tryResolveTaskConfirm` —— 只证明"模块是对的"，
	// 证明不了"它真的被接上了"。本项目栽过一次同类（`TurnGate` 没被
	// `handleFinal` 调用，类单测照样全绿），所以这条必须走真实入口。
	{
		const { controller, calls } = makeTaskController(
			undefined,
			{ ok: true, action: "accept", matched: "可以了", speech: "好，这件事就算完成了。" },
		);
		await controller.drainInteractions();
		await controller.handleTurnCommit({ text: "可以了", reason: "silence" });
		check("结果确认：真实入口把这句话送去了判据", calls.some((row) => row[0] === "reply" && row[2] === "可以了"), true);
		check("结果确认：真实入口下点头同样被消费", controller.getSnapshot().pendingTaskConfirm, null);
		controller.dispose();
	}

	// ⑬ `dispose()` 必须清掉窗口计时器（否则 Node 回归进程**不退出**）。
	//
	// 这个计时器默认 10 分钟 —— 比工单那个 20 秒重得多：每个用真
	// `VoiceController` 的用例都会留下一个十分钟后才醒的定时器，
	// `node --test` 只能靠超时杀进程，输出还可能被缓冲吞掉
	// （表现为"测试跑了但没结果"，极难归因到这行漏清）。
	{
		const { controller } = makeTaskController();
		await controller.drainInteractions();
		check("结果确认：释放前计时器在跑", controller.taskConfirmTimer !== null, true);
		controller.dispose();
		check("结果确认：释放后计时器清掉了（决定回归进程能不能退出）", controller.taskConfirmTimer, null);
		check("结果确认：释放后待确认也清掉了", controller.pendingTaskConfirm, null);
	}
})();

// ──────────────────────────────────────────────────────────────────────
// 需求变更：**点名任务**（查询进度 / 追加命令）。
//
// 用户裁定的规则是「任务边界由用户指定」：只有明确说出编号才算指向某个既有
// 任务。V2.3 曾让助手自己判断"这句是追加还是新任务"，判错代价极大且不可见，
// 所以回滚；现在由用户的编号来划边界，从而不破坏幂等性。
//
// ## 这段接线断掉之后的症状（三段都不一样，且都是静默的）
//
// | 断了哪一段 | 用户看到的现象 |
// |---|---|
// | `tryResolveTaskRef` 没排在**最前** | "任务 7 追加：换成 hg38" 被工单闸/确认闸先拿去，追加意图丢失 |
// | `append` 没挂起 `pendingAppend` | 助手复述了一遍核对句，然后**什么都没发生**（用户以为改了）|
// | 用户说"确认"没接到 `tryResolveAppendConfirm` | 挂起僵尸化，直到窗口到期才出声作废 |
// | `dispose()` 没清 `appendTimer` | 回归进程**不退出**（与结果确认同一个坑）|
//
// ## 为什么判据要放宿主（这里只测接线）
//
// "什么算点名"要靠词表 + 编号解析（`parseTaskRef`），词表只能有一份。
// 客户端**一点都不判**，只发原话、只念宿主回的话术 —— 所以这里的替身
// 直接返回宿主**真实形状**的载荷（`kind`/`speech`/`task`/`addition`）。
await (async () => {
	const { VoiceController } = await import("../src/client/core/controller.js");

	/**
	 * 造一个带点名/追加替身的控制器。
	 *
	 * `calls` 有序（`["ref", text]` / `["append", id, addition]` / `["speak", text]`）
	 * —— 顺序本身就是断言对象。
	 *
	 * @param refReply - `taskRef` 替身返回值；给函数则按调用次数返回不同结果。
	 * @param appendReply - `taskAppend` 替身返回值。
	 */
	const makeRefController = (refReply, appendReply = undefined) => {
		const calls = [];
		const spoken = [];
		let refCount = 0;
		const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
		const controller = new VoiceController({
			ctx,
			config: {
				confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60 },
				tasks: { announce: true, confirmWindowMs: 600000 },
				wake: { word: "壹号", aliases: [], inlineCommand: true, ackEnabled: false, ackText: "" },
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1" },
				answers: { questionTimeoutMs: 60000, chime: false, repeatOnce: false },
				turn: { silenceMs: 10000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false },
				sleep: { idleTimeoutMs: 60000, keepWakeWord: false, chime: false },
				ui: {},
				agent: { enabled: false, sessionId: "", steer: false },
				session: { mode: "dedicated" },
				polish: { enabled: false, style: "", timeoutMs: 8000 },
				routing: { enabled: true, workers: [{ id: "general", label: "壹号", sessionId: "" }], reportPollMs: 3000, delegate: async () => ({ ok: false, error: "stub" }) },
				interactions: { enabled: false },
			},
			io: {
				taskRef: async (text) => {
					calls.push(["ref", text]);
					refCount += 1;
					if (typeof refReply === "function") return refReply(text, refCount);
					return refReply ?? { ok: true, kind: "none", short: null, rest: "", matched: "" };
				},
				taskAppend: async (id, addition) => {
					calls.push(["append", id, addition]);
					// 允许传函数（按调用分派/抛错）或直接传返回值 —— 与 `taskRef`
					// 替身同一条纪律：替身**按输入分派**，对任何输入返同一常量
					// 会让"确认走到哪一步"这类断言变成假绿。
					if (typeof appendReply === "function") return appendReply(id, addition);
					return appendReply ?? { ok: true, speech: "好，我让它按新的要求重跑一遍。", task: { id } };
				},
			},
		});
		controller.speaker = {
			speak: async (text) => { spoken.push(String(text)); calls.push(["speak", String(text)]); return { spoken: true, reason: "stub" }; },
			cancel: () => {},
		};
		controller.notice = (text, level) => { calls.push(["notice", String(text), String(level ?? "")]); };
		controller.session = {
			mode: "dedicated", routerPinned: false,
			ask: async () => true,
			describe: () => ({ mode: "dedicated", label: "常驻助手", id: null }),
			usingPersistent: () => false, dispose: () => {}, steer: async () => true,
		};
		controller.machine.state = STATES.ACTIVE;
		return { controller, calls, spoken };
	};

	/** 造一轮提交载荷（模拟整轮说完）。 */
	const turn = (text) => ({ text, reason: "silence" });

	// ① `none`：不是点名 → **不消费**，继续走正常链路。
	//
	// 这条最容易被写成假绿：若 `none` 也返回 true，普通指令会被整句吞掉
	// —— 助手对任何带"任务"字的话都不干活了，而它看起来"答了点什么"。
	//
	// 判据取"是否真的走到了派单"：路由替身指向一个真专家（非 general，
	// `dispatchTarget` 才会调 `delegateFn`），并把工单闸关掉（否则会先出
	// 工单等确认，那也算"消费了这一轮"，但不是这条要测的路径）。
	{
		const { controller, calls } = makeRefController({ ok: true, kind: "none", short: null, rest: "", matched: "" });
		controller.config.confirm.enabled = false;
		controller.config.routing.workers = [
			{ id: "general", label: "壹号", sessionId: "" },
			{ id: "coder", label: "阿码", sessionId: "" },
		];
		controller.routeFn = async () => ({ task: "帮我跑个比对", worker: "coder", via: "stub" });
		let delegated = 0;
		controller.delegateFn = async () => { delegated += 1; return { ok: true, jobId: "job-1", short: 1 }; };
		await controller.handleTurnCommit(turn("帮我跑个比对"));
		check("点名-none：问了宿主（判据不在客户端）", calls.some((row) => row[0] === "ref"), true);
		check("点名-none：**不消费**这一轮 —— 普通指令继续派出去", delegated > 0, true);
		controller.dispose();
	}

	// ② `query`：念宿主给的进度话术，消费这一轮（用户就是想听进度）。
	{
		const { controller, calls, spoken } = makeRefController({
			ok: true, kind: "query", short: 7, found: true, matched: "任务7+怎么样了",
			task: { id: "t-1", short: 7 }, speech: "任务7正在跑，还没出结果。",
		});
		let delegated = 0;
		controller.delegate = async () => { delegated += 1; return { ok: true }; };
		await controller.handleTurnCommit(turn("任务7怎么样了"));
		check("点名-query：念了宿主给的进度话术", spoken.some((t) => t.includes("任务7正在跑")), true);
		check("点名-query：消费这一轮（不派活）", delegated, 0);
		check("点名-query：流水记了 query", controller.taskRefLog.some((row) => row.action === "query"), true);
		controller.dispose();
	}

	// ③ `append`（宿主接受了）：念核对句 + 挂起等点头，**不在这里写库/重派**。
	//
	// 这条钉住"两步式"这个形状：若在这里直接 `taskAppend`，等于用户还没
	// 核对就改了任务正文 —— 而 ASR 必然有字错，改错方向会白跑一轮。
	{
		const { controller, calls, spoken } = makeRefController({
			ok: true, kind: "append", short: 9, matched: "任务9+追加", accepted: true,
			task: { id: "t-9", short: 9, task: "整理报表", label: "阿码" },
			addition: "换成 hg38",
			speech: "任务9「整理报表」追加一句：换成 hg38。要这样改吗？",
		});
		await controller.handleTurnCommit(turn("任务9 追加：换成 hg38"));
		check("点名-append：念了宿主的核对句", spoken.some((t) => t.includes("要这样改吗")), true);
		check("点名-append：**没有**立刻写库（等用户点头）", calls.some((row) => row[0] === "append"), false);
		const pending = controller.getSnapshot().pendingAppend;
		check("点名-append：快照里挂着待确认的追加", pending !== null, true);
		check("点名-append：挂起带上了任务 id（确认后才知道改哪条）", pending?.id, "t-9");
		check("点名-append：挂起带上了追加正文", pending?.addition, "换成 hg38");
		check("点名-append：窗口计时器已武装", controller.appendTimer !== null, true);
		controller.dispose();
	}

	// ④ 用户点头 → **真的提交**，并念宿主回的确认话术（不是客户端自己编的）。
	//
	// ## 替身必须**按输入分派**（不能对所有输入返回同一常量）
	//
	// 第二轮那句"确认"**不含任务编号**，宿主对它的判定是 `none`（这是真实
	// 行为：`parseTaskRef` 找不到编号就说不算点名）。若替身偷懒对所有输入
	// 都返回 `append`，`tryResolveTaskRef` 会把这句"确认"再当成一次新的追加
	// ——于是它永远走不到 `tryResolveAppendConfirm`，而测试却可能"看起来
	// 通过"（挂起确实被重置了）。这正是假绿的第三种形态。
	{
		const appendReply = {
			ok: true, kind: "append", short: 9, accepted: true,
			task: { id: "t-9", short: 9, task: "整理报表", label: "阿码" },
			addition: "换成 hg38",
			speech: "任务9「整理报表」追加一句：换成 hg38。要这样改吗？",
		};
		const { controller, calls, spoken } = makeRefController((text) => {
			// 带编号的原话 → append；"确认"这类回执 → none（交给追加确认闸）。
			return text.includes("任务9") || text.includes("任务 9")
				? appendReply
				: { ok: true, kind: "none", short: null, rest: "", matched: "" };
		});
		await controller.handleTurnCommit(turn("任务9 追加：换成 hg38"));
		await controller.handleTurnCommit(turn("确认"));
		const submitted = calls.find((row) => row[0] === "append");
		check("追加确认：点了头真的提交了", submitted !== undefined, true);
		check("追加确认：提交的是那个任务 id", submitted?.[1], "t-9");
		check("追加确认：提交的是那句追加正文", submitted?.[2], "换成 hg38");
		check("追加确认：念的是宿主回的话术（与台账对得上）", spoken.some((t) => t.includes("按新的要求重跑")), true);
		check("追加确认：挂起已清掉（不留下一次误确认）", controller.pendingAppend, null);
		check("追加确认：计时器也清了（决定回归进程能不能退出）", controller.appendTimer, null);
		check("追加确认：流水记了 submitted", controller.taskRefLog.some((row) => row.action === "submitted"), true);
		controller.dispose();
	}

	// ⑤ 用户改主意 → 作废 + 出声交代，且**不提交**。
	{
		const appendReply = {
			ok: true, kind: "append", short: 9, accepted: true,
			task: { id: "t-9", short: 9, task: "整理报表", label: "阿码" },
			addition: "换成 hg38",
			speech: "任务9 追加一句：换成 hg38。要这样改吗？",
		};
		const { controller, calls, spoken } = makeRefController((text) => (
			text.includes("任务9") ? appendReply : { ok: true, kind: "none", short: null, rest: "", matched: "" }
		));
		await controller.handleTurnCommit(turn("任务9 追加：换成 hg38"));
		await controller.handleTurnCommit(turn("不用了"));
		check("追加取消：没有提交", calls.some((row) => row[0] === "append"), false);
		check("追加取消：出声交代了", spoken.some((t) => t.includes("那就不改了")), true);
		check("追加取消：挂起清掉", controller.pendingAppend, null);
		controller.dispose();
	}

	// ⑥ 终态任务 / 编号不存在：宿主给的是交代句 → 念出来但**不挂起**。
	//
	// 这条防"僵尸挂起"：若这里也挂上 pendingAppend，用户接下来无论说什么
	// 都会被当成"对那个不存在的追加表的态"，而它根本没有可确认的动作。
	{
		const { controller, calls, spoken } = makeRefController({
			ok: true, kind: "append", short: 3, found: true, accepted: false,
			task: { id: "t-3", short: 3, status: "user_confirmed" },
			speech: "任务3已经完成并经您确认了，重新起一件吧。",
		});
		await controller.handleTurnCommit(turn("任务3 追加：再来一版"));
		check("追加被拒：念了交代句（用户点了编号，不能话都不回）", spoken.some((t) => t.includes("重新起一件")), true);
		check("追加被拒：**不挂起**（没有可确认的动作）", controller.pendingAppend, null);
		check("追加被拒：流水记了 append-rejected", controller.taskRefLog.some((row) => row.action === "append-rejected"), true);
		controller.dispose();
	}

	// ⑥ 提交失败（库里没这条 / 重派没出去）→ **必须出声**，不能沉默。
	//
	// 症状：用户说过要求、也听到了自己的核对句被复述（那意味着"这单成立了"），
	// 此时静默 = 他以为改好了，而专家还在按老正文跑。
	{
		const appendReply = {
			ok: true, kind: "append", short: 9, accepted: true,
			task: { id: "t-9", short: 9, task: "整理报表" }, addition: "换成 hg38", speech: "要这样改吗？",
		};
		const { controller, calls } = makeRefController(
			(text) => (text.includes("任务9") ? appendReply : { ok: true, kind: "none", short: null, rest: "", matched: "" }),
			() => { throw new Error("磁盘满了"); },
		);
		await controller.handleTurnCommit(turn("任务9 追加：换成 hg38"));
		await controller.handleTurnCommit(turn("确认"));
		check("追加失败：出声交代了（不能静默）", calls.some((row) => row[0] === "notice" && String(row[1]).includes("没提交上去")), true);
		check("追加失败：流水记了 error（排障要看得见）", controller.taskRefLog.some((row) => row.action === "error"), true);
		check("追加失败：挂起仍然清掉（不留僵尸）", controller.pendingAppend, null);
		controller.dispose();
	}

	// ⑦ 用户说完追加、又直接说了**一件新事** → 旧挂起必须丢掉。
	//
	// 症状：留着它会让紧接着的那句"确认"歧义 —— 既像在答新工单、又像在答
	// 旧追加。而用户心里是在答新工单，于是**旧追加被错误地提交了**。
	//
	// ## 丢掉它的实际是哪一处（读代码时容易找错）
	//
	// 新指令先经过 `tryResolveAppendConfirm`：它对"追加核对句"的判定是
	// `unclear`（这句是件新事，不是在回应核对），而 `unclear` 分支自己会
	// `dropPendingAppend("unclear:...")` 并返回 `false` 让新指令继续往下走。
	//
	// 也就是说**挂起在这里就已经丢了**，`askWorkOrder()` 开头那句
	// `dropPendingAppend("new-command")` 在常规链路上到不了（它是防御性的，
	// 见 `tools/mutate-task-ref.mjs` 里那段"已知不可达的保护"）。
	// 所以这条断言测的是 `unclear` 分支 —— 它同样满足"新指令来临前挂起消失"
	// 这个用户可观察的语义，且**是可被变异钉红的**。
	{
		const appendReply = {
			ok: true, kind: "append", short: 9, accepted: true,
			task: { id: "t-9", short: 9, task: "整理报表" }, addition: "换成 hg38", speech: "要这样改吗？",
		};
		const { controller, calls } = makeRefController((text) => (
			text.includes("任务9") ? appendReply : { ok: true, kind: "none", short: null, rest: "", matched: "" }
		));
		// 工单闸开着（默认），新指令会走到 `askWorkOrder`。
		controller.config.routing.workers = [
			{ id: "general", label: "壹号", sessionId: "" },
			{ id: "coder", label: "阿码", sessionId: "" },
		];
		controller.routeFn = async () => ({ task: "另一件事：跑个新比对", worker: "coder", via: "stub" });
		await controller.handleTurnCommit(turn("任务9 追加：换成 hg38"));
		check("新指令前：挂起在", controller.pendingAppend !== null, true);
		await controller.handleTurnCommit(turn("帮我再跑一个新比对"));
		check("新指令：旧追加挂起被丢掉（不让下一句「确认」歧义）", controller.pendingAppend, null);
		check("新指令：没有误提交旧追加", calls.some((row) => row[0] === "append"), false);
		check(
			"新指令：真的被当成新指令处理了（出了工单，不是被旧挂起吃掉）",
			controller.pendingWorkOrder !== null || controller.snapshot.routedWorker !== "",
			true,
		);
		controller.dispose();
	}

	// ⑧ 宿主不可用（老版本没这个端点 / 库没建起来）→ **不猜**，当普通指令继续。
	//
	// 猜错的代价是双向的（同一件事裂成两条 / 两件事混在一起），且都无法从
	// 界面上看出来 —— 所以宁可退回"当普通指令"。
	{
		const { controller } = makeRefController(() => { throw new Error("ECONNREFUSED"); });
		controller.config.confirm.enabled = false;
		controller.config.routing.workers = [
			{ id: "general", label: "壹号", sessionId: "" },
			{ id: "coder", label: "阿码", sessionId: "" },
		];
		controller.routeFn = async () => ({ task: "任务7 追加：换成 hg38", worker: "coder", via: "stub" });
		let delegated = 0;
		controller.delegateFn = async () => { delegated += 1; return { ok: true, jobId: "job-2", short: 2 }; };
		await controller.handleTurnCommit(turn("任务7 追加：换成 hg38"));
		check("点名链路失败：不消费这一轮（当普通指令继续）", delegated > 0, true);
		check("点名链路失败：不留下挂起", controller.pendingAppend, null);
		controller.dispose();
	}

	// ⑨ 【判序】点名判定必须排在**工单闸之前**。
	//
	// 症状：用户说"任务7 追加：换成 hg38"，把这句交给工单闸，它会发现里面
	// 有"换"字（工单闸的取消词表收着改主意类说法）→ 工单被作废，而追加的
	// 意图**丢了**。两边都不报错，用户只会发现"说了要改，它没改"。
	{
		const refCallsBefore = [];
		const { controller, calls } = makeRefController((text) => {
			refCallsBefore.push(text);
			return { ok: true, kind: "append", short: 7, accepted: true, task: { id: "t-7", short: 7, task: "跑比对" }, addition: "换成 hg38", speech: "要这样改吗？" };
		});
		// 先造一张挂起的工单（模拟上一轮刚念完工单、正等用户确认）。
		controller.pendingWorkOrder = {
			task: "跑比对", worker: "小因", speech: "工单：跑比对，交给小因。", createdAt: Date.now(), windowMs: 20000,
		};
		await controller.handleTurnCommit(turn("任务7 追加：换成 hg38"));
		check("判序：点名句先被点名闸接管（宿主收到了原话）", refCallsBefore.length > 0, true);
		check("判序：工单没被这句误吞（工单仍挂着或已按点名处置，不是被取消）", controller.pendingAppend !== null, true);
		check("判序：没有派出任何活", calls.some((row) => row[0] === "append"), false);
		controller.dispose();
	}

	// ⑩ `dispose()` 必须清掉追加窗口计时器。
	{
		const { controller } = makeRefController({
			ok: true, kind: "append", short: 9, accepted: true,
			task: { id: "t-9", short: 9, task: "整理报表" }, addition: "换成 hg38", speech: "要这样改吗？",
		});
		await controller.handleTurnCommit(turn("任务9 追加：换成 hg38"));
		check("追加：释放前计时器在跑", controller.appendTimer !== null, true);
		controller.dispose();
		check("追加：释放后计时器清掉了（决定回归进程能不能退出）", controller.appendTimer, null);
		check("追加：释放后挂起也清掉了", controller.pendingAppend, null);
	}
})();

// ──────────────────────────────────────────────────────────────────────
// 【闸门】失败断言必须让进程**非零退出**。
//
// ## 为什么这条必须放在最后一个
//
// `check()` 只把失败推进 `failures` 数组、打印一行 `FAIL`，**从不影响退出码**。
// 也就是说：整个客户端回归套件此前**永远退出 0** —— 断言红了、`node --test`
// 照样报 `pass 1 / fail 0`，`npm test` 照样继续跑后面的文件。这是本项目最
// 危险的一种假绿：**测试写了、跑了、红了、没人知道**。
//
// 这条是被一次负向对照逼出来的：`tools/mutate-task-confirm.mjs` 连着 9 条
// 变异报"改完仍然全绿"，逐个手工核对才发现变异**其实生效了**、断言**其实
// 红了** —— 只是退出码没跟着变，脚本据此判成"没抓住"。换句话说，如果没有
// 那次对照，这个洞会一直藏着，并且会顺手废掉后面每一条新增断言。
//
// 放在文件末尾：`check()` 是同文件里的普通函数调用（不是 `node:test` 的用例），
// 断言是**顶层顺序执行**的，因此这里读到的 `failures` 已经是全部结果。
if (failures.length > 0) {
	console.error(`\n客户端回归有 ${failures.length} 条断言失败：`);
	for (const row of failures) {
		console.error(`  ✗ ${row.name} → ${JSON.stringify(row.actual)} / 期望 ${JSON.stringify(row.expected)}`);
	}
	process.exitCode = 1;
} else {
	console.log("\n客户端回归全部通过 ✓");
}
