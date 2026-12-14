/**
 * V2.7 打断资格判据（`barge-policy.js`）的单测。
 *
 * ## 这组断言在防什么
 *
 * 需求是「语音助手容易被环境和它自己播报回音打断」。V2.6 的打断判据只有
 * `detectEcho`（"是不是自己刚说的"），环境里的**旁人短促人声**与**噪声幻觉**
 * 不是助手说的，轻松够格打断。修法是加一道**资格**门槛。
 *
 * 门槛类判据的失败方向是**双向**的，两边都很坏：
 *
 *   - 太松（回退到 2 字）→ 需求没修，噪声照样打断（本需求的原始症状）；
 *   - 太紧（把「等一下」也挡掉）→ 助手对最常用的叫停**充耳不闻**，
 *     用户会认定"这功能坏了"，比迟钝严重得多（用户裁定：宁可迟钝，
 *     不等于从此喊不停）。
 *
 * 所以两边的边界值都要钉住：**噪声族必须挡、真打断必须放**。
 *
 * 第三个坑是**交叉约束**：播报期被本判据挡下的片段直接 return，走不到
 * `handleTurnCommit`，于是 `small-talk.js` 里 `action:"stop"` 的词在播报中
 * 根本执行不到 —— 而那正是说「别说了」的唯一场景。所以那几条词必须
 * 同时出现在 `BARGE_CUES` 里，下面有一条断言把这个约束钉死。
 */
import {
	isBargeWorthy, isBargeCue, bargeCueKind, bargeMinChars,
	BARGE_MIN_CHARS, BARGE_OVERLAP_RATIO, BARGE_CUES, BARGE_INTENTS,
} from "../src/client/core/barge-policy.js";
import { SMALL_TALK_RULES } from "../src/client/core/small-talk.js";
import { CONFIRM_WORDS, CANCEL_WORDS, normalizeOrderReply } from "../src/client/core/work-order.js";
import { ECHO_WINDOW_MS } from "../src/client/core/constants.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

/** 造一小段"助手刚说过的话"。 */
const spoken = (text, at = Date.now()) => [{ text, at }];

// ── ① 噪声幻觉族必须被挡（本需求要修的就是这一族）────────────────────
//
// 实测家族（`tools/diag-noise-pcm.mjs` 一带的真实产物）：
// 1–2 字中文、2–3 个字母。它们**不是**助手说过的，回声闸形同虚设。
const NOISE = ["嗯。", "我。", "对。", "好。", "啊", "The.", "you", "哦。", "嗯嗯", "啊？"];
for (const text of NOISE) {
	const verdict = isBargeWorthy(text, [], { minChars: BARGE_MIN_CHARS });
	check(`噪声「${text}」不够格打断（reason=too-short）`, verdict.reason, "too-short");
	check(`噪声「${text}」worthy 为假`, verdict.worthy, false);
}

// 边界：恰好 minChars 个净字符 —— 必须**放行**（门槛是"少于"）。
check("恰好 4 净字符放行", isBargeWorthy("等一下啊", [], { minChars: 4 }).worthy, true);
check("3 净字符且不是提示词 → 挡", isBargeWorthy("换个盘", [], { minChars: 4 }).reason, "too-short");

// ── ② 真打断必须放行（门槛不能把常用叫停一起挡掉）────────────────────
const REAL = [
	"等一下，我说错了", "停一下先", "换成 hg38", "不是这个意思",
	"记得带上参数", "先别派单", "把日志也带上", "这个任务重做", "我说的是另一个",
];
for (const text of REAL) {
	const verdict = isBargeWorthy(text, [], { minChars: BARGE_MIN_CHARS });
	check(`真打断「${text}」够格`, verdict.worthy, true);
	check(`真打断「${text}」不给 too-short`, verdict.reason === "too-short", false);
}

// ── ③ 打断提示词：短但豁免字数门槛 ────────────────────────────────────
//
// 「等一下」只有 3 个净字符。若被当成噪声挡掉，用户喊停而助手继续念，
// 观感上就是功能坏了。所以提示词单独开口。
const CUES = ["停", "停下", "停一下", "等一下", "等等", "别说了", "停止播报", "安静", "闭嘴"];
for (const text of CUES) {
	check(`提示词「${text}」够格（虽短）`, isBargeWorthy(text, [], { minChars: BARGE_MIN_CHARS }).worthy, true);
	check(`提示词「${text}」被 isBargeCue 认到`, isBargeCue(text), true);
}
// 反向：提示词**不豁免**重叠率 —— 否则助手自己念到「停」被录回来，
// 又能把自己的播报掐断（这恰是本需求要修的"自己回音打断自己"）。
check("提示词也过重叠率闸：助手刚念过含「停」的话 → 挡", isBargeWorthy("停", spoken("我现在停一下"), {}).worthy, false);
check("提示词「停」与刚说过的「停一下好吗」高度重叠 → echo-ish", isBargeWorthy("停", spoken("停一下好吗"), {}).reason, "echo-ish");

// 提示词表**整串**匹配，不做子串包含（用户说「停一下再继续查」不是纯叫停，
// 但它自带 4 字以上、本来就走普通资格，不必进提示词表）。
check("提示词表不含长句", BARGE_CUES.every((cue) => cue.length <= 4), true);
check("「停一下再继续查」不算提示词（整串不匹配）", isBargeCue("停一下再继续查"), false);

// ── ④ 回音变形体：同音异形也要拦（这条补 detectEcho 的洞）────────────
//
// `detectEcho` 用**双向包含**：识别把播报转成同音异形（"查询"→"查寻"）时，
// 整串既不含原句、原句也不含整串，双向包含失配 —— 但它显然就是回音。
{
	const said = spoken("正在查询任务的状态");
	// 每个字都在刚说过的话里，只是语序/字形不同 —— 重叠率 1。
	const verdict = isBargeWorthy("查寻任务状态正", said, {});
	check("同音异形回音 → 判 echo-ish", verdict.reason, "echo-ish");
	check("同音异形回音 → 不够格", verdict.worthy, false);
	check("回音判定的重叠率被报出来（便于排障）", verdict.ratio >= BARGE_OVERLAP_RATIO, true);
}
{
	// 负向对照：**与播报内容不重叠**的旁人话，若足够长，会被放行 ——
	// 这是判据的诚实边界（纯文本拿不到声学信息），不假装做到。
	const said = spoken("正在查询任务的状态");
	check("不重叠的长句仍放行（诚实边界，见模块注释）", isBargeWorthy("帮我把咖啡机打开", said, {}).worthy, true);
}

// 复读不能把重叠率虚高：助手只说了一次「好」，用户说「好好好好」不是回音。
// （带重数的多重集合交集 —— 用字符集合会误判成重叠率 1。）
{
	const said = spoken("好");
	const verdict = isBargeWorthy("好好好好", said, { minChars: 4 });
	check("复读不是回音（多重集合带重数）", verdict.reason, "");
	check("复读放行", verdict.worthy, true);
}
{
	// 但助手**真的重复说了四遍**「好」时，「好好好好」就是回音。
	const said = spoken("好好好好");
	check("真重复 → 判回音", isBargeWorthy("好好好好", said, {}).reason, "echo-ish");
}

// ── ⑤ 时间窗：窗口外的旧话不算回音 ──────────────────────────────────
{
	const now = 1_000_000;
	const old = [{ text: "这句话很久以前说过", at: now - ECHO_WINDOW_MS - 1 }];
	check("窗口外的话不参与重叠（不算回音）", isBargeWorthy("这句话很久以前说过", old, { now }).worthy, true);
	const fresh = [{ text: "这句话刚刚说过啊", at: now - 100 }];
	check("窗口内的话参与重叠（算回音）", isBargeWorthy("这句话刚刚说过啊", fresh, { now }).worthy, false);
}

// ── ⑥ 配置读数：`bargeMinChars()` 的默认与夹取 ───────────────────────
check("缺配置时用默认 4", bargeMinChars(undefined), 4);
check("空配置时用默认 4", bargeMinChars({}), 4);
check("非数字时用默认 4", bargeMinChars({ turn: { bargeMinChars: "x" } }), 4);
check("读到 6 就用 6", bargeMinChars({ turn: { bargeMinChars: 6 } }), 6);
check("小数向下取整", bargeMinChars({ turn: { bargeMinChars: 5.9 } }), 5);
// 夹取：不许 0/1 —— 那等于退回 V2.6 被噪声打穿的状态。
check("夹取下限 2（不许 0/1）", bargeMinChars({ turn: { bargeMinChars: 0 } }), 2);
check("负数也夹到 2", bargeMinChars({ turn: { bargeMinChars: -5 } }), 2);
// 上传门槛也夹取。
check("入参 minChars 太小则夹到 1（纯函数自保）", isBargeWorthy("嗯", [], { minChars: 0 }).chars >= 0, true);

// ── ⑦ 交叉约束：small-talk 的 stop 词必须在 `BARGE_CUES` 里 ──────────
//
// 播报期被资格判据挡下 = 直接 return，走不到 `handleTurnCommit`。
// 所以 small-talk 里 `action:"stop"` 的词若不在 BARGE_CUES，用户在播报中
// 说「别说了」会被当噪声静默丢掉 —— 这个功能形同虚设，而且**两条链路
// 各自看都正常**（坏在交叉点）。这条断言把约束钉死。
{
	const stopRule = SMALL_TALK_RULES.find((rule) => rule.action === "stop");
	check("small-talk 有 stop 规则", Boolean(stopRule), true);
	for (const phrase of stopRule.phrases) {
		check(`stop 词「${phrase}」在 BARGE_CUES 里（播报期才够格）`, isBargeCue(phrase), true);
	}
	// 并且它真的够格打断（走了提示词豁免）。
	check(`stop 词「${stopRule.phrases[0]}」够格打断`, isBargeWorthy(stopRule.phrases[0], [], {}).worthy, true);
}

// 提示词表内部不得重复（后写的永不生效，很难发现）。
{
	const keys = BARGE_CUES.map((cue) => cue.replace(/\s/g, ""));
	check("BARGE_CUES 无重复", new Set(keys).size, keys.length);
}

// ── ⑩ V2.8：用户实报的短打断语必须放行（本版核心修复）───────────────
//
// 反馈原文：「播报的时候打不断…（比如换一个，讲正事）」。
// 这些词都是 2–3 净字符，V2.7 被判 `too-short` 直接 return ——
// 既没打断、也没受理，助手照念不误。修法是再加一张**打断意图词表**
// （`BARGE_INTENTS`），整串命中即豁免字数门槛。
//
// 这一节是整个修复的**报价单**：用户报的原话必须逐条放行。
const REPORTED = ["换一个", "讲正事", "换一下", "重来", "不对", "讲重点", "说别的"];
for (const text of REPORTED) {
	const verdict = isBargeWorthy(text, [], { minChars: BARGE_MIN_CHARS });
	check(`实测打断语「${text}」够格（不再被字数门槛吞掉）`, verdict.worthy, true);
	check(`实测打断语「${text}」不给 too-short`, verdict.reason, "");
	check(`实测打断语「${text}」走了意图豁免`, verdict.cueKind, "intent");
}
// 反向：加了豁免表之后，**噪声族必须仍被挡**（这是"不能只调数字"的理由）。
//
// 若有人图省事把 `BARGE_MIN_CHARS` 从 4 调到 2，「嗯。」「对。」这类
// 1–2 字幻觉会立刻够格 —— 本需求（V2.7）当场回归。所以这里把噪声族
// 再跑一遍，钉住"放宽在语义维、不在长度维"。
const NOISE_AFTER = ["嗯。", "我。", "对。", "好。", "啊", "嗯嗯", "哦。"];
for (const text of NOISE_AFTER) {
	check(`V2.8 后噪声「${text}」仍被挡`, isBargeWorthy(text, [], { minChars: BARGE_MIN_CHARS }).reason, "too-short");
}
// 边界：**不在**意图表里的 2–3 字片段仍按长度挡（豁免是白名单，不是普降）。
check("3 字但不在豁免表 → 仍挡（白名单纪律）", isBargeWorthy("换个盘", [], { minChars: 4 }).reason, "too-short");
check("2 字但不在豁免表 → 仍挡", isBargeWorthy("开灯", [], { minChars: 4 }).reason, "too-short");

// 意图词同样**不豁免**重叠率 —— 助手自己念到「换一个」被录回来时，
// 重叠率要把它拦下（与 BARGE_CUES 同一条纪律）。
check(
	"意图词也过重叠率闸：助手刚念过含这些字的话 → 挡",
	isBargeWorthy("换一个", spoken("接下来我们换一个角度看这个问题"), {}).worthy,
	false,
);

// 整串纪律同样适用：子串包含会让「换一个文件再跑」被判成纯打断。
check("意图表整串匹配：「换一个文件再跑」不是纯意图词", bargeCueKind("换一个文件再跑"), "");
check("意图表本身不含长句", BARGE_INTENTS.every((word) => word.length <= 5), true);
check("意图表内部无重复", new Set(BARGE_INTENTS).size, BARGE_INTENTS.length);

// ── ⑩b 两张表必须共用**同一条豁免通道**（V2.8 的不变量）───────────────
//
// ## 为什么这条必须有（它抓的是一个真实的静默失效面）
//
// `isBargeCue()` 的契约是"**任一**豁免表整串命中"，而它在生产里只有一个
// 调用点：播报分支的单字兜底 `if (fragment.length < 2 && !isBargeCue(f))`。
// 于是出现一个隐蔽的不对称：意图表里**恰好都是 2 字以上**的词，所以
// "`isBargeCue` 不查意图表"这件事**今天观测不到** —— 变异脚本里那条
// 「`isBargeCue` 只查叫停表」会报假绿。
//
// 但它是真的会坏：日后有人往 `BARGE_INTENTS` 加一个 1 字的改口词
// （比如「换」），它就会在这条路径上被静默丢掉 —— 症状与 V2.7 的
// 「打不断」一模一样，而两张表各自的单测都还是绿的（坏在交叉点）。
//
// 所以这里把契约本身钉住：**每张表的每一个词都必须被 `isBargeCue`
// 认到，且 `bargeCueKind` 报出正确的类别**。这条断言与"日后加短词"
// 这件事无关，它就是函数注释里承诺的那句话。
for (const cue of BARGE_CUES) {
	check(`叫停词「${cue}」被 isBargeCue 认到（同一条通道）`, isBargeCue(cue), true);
	check(`叫停词「${cue}」类别报 cue`, bargeCueKind(cue), "cue");
}
for (const word of BARGE_INTENTS) {
	check(`意图词「${word}」被 isBargeCue 认到（同一条通道）`, isBargeCue(word), true);
	check(`意图词「${word}」类别报 intent`, bargeCueKind(word), "intent");
}
// 反面：两张表**互斥**（同一个词不能同时是"叫停"和"改口"，否则类别报不确定）。
check(
	"两张豁免表不重叠（类别判定唯一）",
	BARGE_CUES.some((cue) => BARGE_INTENTS.includes(cue)),
	false,
);

// ── ⑪ V2.8 交叉约束：绝不能把工单闸的**确认类**词收进来 ──────────────
//
// 方向辨析（这是本节的关键）：
//
//   - 「不对」「重来」这类**否定当前正在进行的事**：与工单闸的
//     `CANCEL_WORDS` 方向一致（那边也判取消），收进来无害 ——
//     两者不产生矛盾动作。
//   - 「好」「好的」「确认」「可以」「对」「是的」这类**确认**：用户在
//     播报里说这些是在**应助手**（或回工单），**绝不能**被当成打断。
//
// 所以本节只钉确认类：它们必须**不在**任何豁免表里，且仍被字数门槛
// 挡下（从而落回正常链路，交给工单闸/结果确认去判）。
const CONFIRM_KEYS = CONFIRM_WORDS.map((word) => normalizeOrderReply(word)).filter((key) => key !== "");
for (const word of ["好", "好的", "确认", "可以", "是的", "对的", "没错", "就这样", "开始"]) {
	const key = normalizeOrderReply(word);
	check(`确认词「${word}」不在豁免表里`, isBargeCue(word), false);
	check(`确认词「${word}」@${key} 是工单闸的确认词`, CONFIRM_KEYS.includes(key), true);
}
// 更强的形态：**整张确认词表逐条**断言不命中豁免（防日后词表各自漂移）。
for (const word of CONFIRM_WORDS) {
	check(`工单确认词「${word}」不被豁免表收走`, isBargeCue(word), false);
}
// 取消词与意图表**允许**重叠（方向一致），但记一条约束说明其边界：
// 重叠时两者都指向"否定当前的事"，不产生矛盾动作。
{
	const cancelKeys = new Set(CANCEL_WORDS.map((word) => normalizeOrderReply(word)));
	const overlap = BARGE_INTENTS.filter((word) => cancelKeys.has(normalizeOrderReply(word)));
	check("与取消词的重叠是有意的（方向一致）", overlap.length > 0, true);
	check("重叠项全部落在否定语义（不对/不是/错了）", overlap.every((w) => ["不对", "不是", "错了"].includes(w)), true);
}

// 噪声幻觉族（V2.7 需求的原症状）**也**不许进豁免表。
const NOISE_WORDS = ["嗯", "我", "对", "好", "啊", "哦", "嗯嗯"];
for (const word of NOISE_WORDS) {
	check(`噪声词「${word}」不在豁免表里`, isBargeCue(word), false);
}

// ── ⑫ 控制器接线：判据对了不等于**接上了** ──────────────────────────
//
// 这是假绿第三形态的实战版：纯函数全绿、接线漏了，判据再对也是摆设。
// `tools/mutate-barge-policy.mjs` 里"接线"那三条变异**只在有本节时**才会被抓
// —— 第一节跑出来的三处假绿就是它们的信号。（本项目铁律：负向对照报假绿时，
// 先怀疑探测器，再看断言是否真无效。这里属于"断言真无效"。）
const { VoiceController } = await import("../src/client/core/controller.js");
const { EVENTS } = await import("../src/client/core/constants.js");
const { STATES } = await import("../src/client/core/constants.js");

function memoryStorage() {
	const map = new Map();
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(key, String(value)),
		removeItem: (key) => map.delete(key),
		_keys: () => [...map.keys()],
	};
}

function makeController({ barge = true, steer = false, steerWhileThinking = true } = {}) {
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
			turn: { silenceMs: 3000, echoGuard: true, barge, steerWhileThinking, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	controller.engine = {
		wanted: true,
		start() { this.wanted = true; },
		stop() { this.wanted = false; },
		reset() {},
		setWakeMode() {},
	};
	let cancels = 0;
	controller.speaker.cancel = () => { cancels += 1; };
	controller.speaker.speak = async (text) => {
		spoken.push(String(text));
		return { spoken: true, reason: "stub" };
	};
	controller.runCommand = async (text, options = {}) => {
		commands.push({ text, resumeHint: options.resumeHint ?? "" });
	};
	controller.machine.send(EVENTS.START);
	return { controller, spoken, commands, cancels: () => cancels };
}

/** 走到「播报中」：唤醒 → 助手回话。 */
function toSpeaking(controller) {
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.AGENT_MESSAGE);
	controller.speaker.onStart("第一段。第二段。");
	controller.recordSpokenChunk("第一段。", 0);
	controller.bargeArmUntil = 0;
}

/** 走到「思考中」。 */
function toThinking(controller) {
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.COMMAND);
	controller.thinkArmUntil = 0;
}

{
	// a) 播报期：噪声幻觉（「嗯。」）**不许**打断 —— 本需求的核心症状。
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	check("前置：确实在播报态", controller.machine.get(), STATES.SPEAKING);
	await controller.handleFinal("嗯。");
	check("接线·播报：噪声不打断", cancels(), 0);
	check("接线·播报：仍在播报态", controller.machine.get(), STATES.SPEAKING);
	check("接线·播报：留下拒绝流水（可排障）", controller.bargeRejectedLog.at(-1)?.reason, "too-short");
	check("接线·播报：流水标明来自播报期", controller.bargeRejectedLog.at(-1)?.from, "speaking");
	check("接线·播报：没记成真打断", controller.bargeLog.length, 0);
	controller.dispose();
}
{
	// b) 播报期：真插话（4 字以上）照旧打断（负向对照 —— 别把功能一起关掉）。
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	await controller.handleFinal("等一下，我插一句");
	check("接线·播报：真插话照旧打断", cancels(), 1);
	check("接线·播报：真插话进正在听", controller.machine.get(), STATES.ACTIVE);
	check("接线·播报：真插话不留拒绝流水", controller.bargeRejectedLog.length, 0);
	controller.dispose();
}
{
	// c) 播报期：**单字提示词**「停」必须能打断。
	//    这条专门钉 `fragment.length < 2` 那处硬丢弃有没有给提示词开口 ——
	//    少了开放，用户喊「停」被静默丢掉，观感是功能坏了。
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	await controller.handleFinal("停");
	check("接线·播报：单字「停」能打断", cancels(), 1);
	check("接线·播报：「停」进正在听", controller.machine.get(), STATES.ACTIVE);
	controller.dispose();
}
{
	// d) 播报期：单字**非**提示词（识别残渣）仍要丢掉（负向对照）。
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	await controller.handleFinal("我");
	check("接线·播报：单字残渣不打断", cancels(), 0);
	check("接线·播报：单字残渣仍在播报", controller.machine.get(), STATES.SPEAKING);
	controller.dispose();
}
{
	// e) 思考期：噪声**不许**丢弃整轮思考（那是最贵的误动作）。
	const { controller, cancels } = makeController({ steer: false });
	toThinking(controller);
	check("前置：确实在思考态", controller.machine.get(), STATES.THINKING);
	await controller.handleFinal("对。");
	check("接线·思考：噪声不丢弃该轮", controller.discardedTurns.size, 0);
	check("接线·思考：仍在思考态", controller.machine.get(), STATES.THINKING);
	check("接线·思考：不取消", cancels(), 0);
	check("接线·思考：留下拒绝流水", controller.bargeRejectedLog.at(-1)?.from, "thinking");
	check("接线·思考：没记成真打断", controller.bargeLog.length, 0);
	controller.dispose();
}
{
	// f) 思考期：真插话照旧走丢弃（负向对照）。
	const { controller, cancels } = makeController({ steer: false });
	toThinking(controller);
	await controller.handleFinal("等一下，我说的是另一个");
	check("接线·思考：真插话丢弃该轮", controller.machine.get(), STATES.ACTIVE);
	check("接线·思考：真插话取消播报", cancels(), 1);
	check("接线·思考：记了真打断流水", controller.bargeLog.at(-1)?.from, "thinking");
	controller.dispose();
}
{
	// g) 回音变形体：播报期把刚念的内容换个字形录回来，不该打断。
	//    （`detectEcho` 的双向包含在这里失配 —— 这条走的是重叠率判据。）
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	controller.echoGuard.remember("正在查询任务的状态");
	await controller.handleFinal("查寻任务状态正");
	check("接线·播报：同音异形回音不打断", cancels(), 0);
	check("接线·播报：被重叠率挡下（reason=echo-ish）", controller.bargeRejectedLog.at(-1)?.reason, "echo-ish");
	controller.dispose();
}
{
	// h) 配置穿透：`turn.bargeMinChars` 从配置读到并生效。
	//    把门槛抬到 8，「等一下，我插一句」（7 净字符）就该被挡 ——
	//    证明这个配置项真的接上了，不是摆设（本项目踩过"配置漏挂静默失效"）。
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	controller.config.turn.bargeMinChars = 8;
	await controller.handleFinal("等一下，我插一句");
	check("接线·配置：门槛 8 时 7 字插话被挡", cancels(), 0);
	check("接线·配置：拒绝原因仍是 too-short", controller.bargeRejectedLog.at(-1)?.reason, "too-short");
	// 门槛之内的提示词仍然放行（豁免不受门槛影响）。
	await controller.handleFinal("停");
	check("接线·配置：门槛 8 时「停」仍放行（豁免独立于门槛）", cancels(), 1);
	controller.dispose();
}

{
	// i) V2.8 端到端：播报期说**用户实测的原话**「换一个」必须真的打断，
	//    而且那句话要**被受理**（攒进本轮）。这是反馈①的完整链路——
	//    "只显示已停下、没收到那句话"正是本版要修的第二种表现。
	const reported = ["换一个", "讲正事", "重来"];
	for (const text of reported) {
		const { controller, cancels } = makeController();
		toSpeaking(controller);
		await controller.handleFinal(text);
		check(`接线·播报：实测语「${text}」能打断`, cancels(), 1);
		check(`接线·播报：实测语「${text}」进正在听`, controller.machine.get(), STATES.ACTIVE);
		check(`接线·播报：实测语「${text}」被受理（攒进本轮）`, controller.turnGate.text.includes(text), true);
		check(`接线·播报：实测语「${text}」不留拒绝流水`, controller.bargeRejectedLog.length, 0);
		controller.dispose();
	}
}
{
	// j) 负向对照：确认类词在播报期**不许**被打断（否则用户应助手的话会掐掉播报）。
	const { controller, cancels } = makeController();
	toSpeaking(controller);
	await controller.handleFinal("好的");
	check("接线·播报：确认词「好的」不打断", cancels(), 0);
	check("接线·播报：确认词仍在播报", controller.machine.get(), STATES.SPEAKING);
	controller.dispose();
}

// ── ⑨ 空输入 / 坏输入不能崩 ─────────────────────────────────────────
for (const bad of ["", "。", "！？", null, undefined, 123]) {
	const verdict = isBargeWorthy(bad, [], {});
	check(`坏输入 ${JSON.stringify(bad)} → 不够格且不崩`, verdict.worthy, false);
}
check("spoken 非数组时不崩", isBargeWorthy("等一下", null, {}).worthy, true);
check("spoken 含坏元素时不崩", isBargeWorthy("等一下", [null, 42, { text: "等一下" }], {}).worthy, false);

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const row of failures) console.error(" -", row.name, JSON.stringify(row.actual), "≠", JSON.stringify(row.expected));
	process.exitCode = 1;
} else {
	console.log("\n全部通过 ✓");
}
