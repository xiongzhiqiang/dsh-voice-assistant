/**
 * V2.7 本地规则库（常用闲聊 / 基础控制免 LLM 应答）的单测。
 *
 * ## 这组断言在防什么
 *
 * 规则库的失败方向**全在"多认"这一侧**，而且都是静默的：
 *
 *   - 判据一旦退化成**子串包含**，「你好，帮我查一下任务 7」会被当问候
 *     回掉 —— 用户真正的指令**凭空消失**，界面上看起来"助手答了话"，
 *     用户几乎不可能怀疑是规则库吞的。这是最坏的一类缺陷。
 *   - 词表一旦与**工单闸**的词表相交（「好」「好的」「确认」「可以」…），
 *     用户对工单说一句「好的」会被这里当闲聊回掉，工单**永远等不到确认**，
 *     20 秒后超时作废。两条链路各自看都正常，坏在交叉点。
 *   - 回复一旦短于 **4 个净字符**，念出去被麦克风录回来时越不过
 *     `echo.js` 的回声下限，会被当成用户的新指令再走一轮 ——
 *     助手自己跟自己说话，停不下来。
 *
 * 所以下面三层都钉住：判据形状、词表交叉、回复长度。
 */
import {
	classifySmallTalk, normalizeSmallTalk, SMALL_TALK_RULES,
} from "../src/client/core/small-talk.js";
import { CONFIRM_WORDS, CANCEL_WORDS, normalizeOrderReply } from "../src/client/core/work-order.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── ① 命中：常用话必须被本地接住 ──────────────────────────────────────
const HIT_CASES = [
	["你好", "greeting"],
	["你好呀", "greeting"],
	["您好", "greeting"],
	["哈喽", "greeting"],
	["早上好", "greeting"],
	["谢谢", "thanks"],
	["谢谢你啊", "thanks"],
	["辛苦了", "thanks"],
	["再见", "bye"],
	["拜拜", "bye"],
	["你是谁", "identity"],
	["你叫什么名字", "identity"],
	["你能做什么", "ability"],
	["你在吗", "attendance"],
	["听得见吗", "attendance"],
	["休眠", "sleep"],
	["晚安", "sleep"],
	["别说了", "stop"],
	["停止播报", "stop"],
];
for (const [text, expectedId] of HIT_CASES) {
	check(`命中「${text}」`, classifySmallTalk(text)?.id, expectedId);
}
check("身份自我介绍为壹号", classifySmallTalk("你是谁")?.reply, "我是壹号，你的语音助手。");
for (const greet of ["你好壹号", "你好一号", "你好1号", "壹号在吗"]) {
	check(`点名问候「${greet}」回壹号在线`, classifySmallTalk(greet)?.reply, "你好，壹号在线，请说。");
}

// 归一化要吃掉标点与空白（识别器最爱乱加）。
for (const variant of ["你好。", "你好，", "你 好", "你好！"]) {
	check(`标点/空白变体仍命中「${variant}」`, classifySmallTalk(variant)?.id, "greeting");
}
// 大小写（英文/混合输入）。
check("英文大小写归一", normalizeSmallTalk("OK"), "ok");
// 归一化**不许**剥助词：剥了会让词表键失真（`睡觉吧`→`睡觉`，与 `睡觉`
// 撞成同一个键，后写的永不生效）。这条是直接钉住，不依赖上一条查重的副作用。
check("归一化不剥助词（剥了会把词表键剥坏）", normalizeSmallTalk("睡觉吧"), "睡觉吧");
check("归一化不剥助词 2", normalizeSmallTalk("你好呀"), "你好呀");

// ── ② 不命中：**真指令绝不能被吞**（最关键的一组）─────────────────────
const MISS_CASES = [
	// 问候打头但后面跟着真指令 —— 子串包含的实现会把它们判成问候。
	"你好，帮我查一下任务 7",
	"你好，把日志清理一下",
	"谢谢，顺便把报告也生成了",
	"你好壹号帮我看看磁盘",
	// 否定 / 疑问形态，绝不能剥成肯定。
	"你好不好",
	"你好吗",
	// 普通指令（与词表无交集）。
	"帮我打开 D 盘",
	"查一下今天的运行日志",
	"把报告发给我",
	// 空串与纯符号。
	"",
	"。",
	// 带编号的点名句（它自带新意图，更不该被当成闲聊）。
	"任务 7 追加：换成 hg38",
];
for (const text of MISS_CASES) {
	check(`不命中「${text}」`, classifySmallTalk(text), null);
}
// 反向钉住判据形状：**删除子串包含**后这三条必须红。
check("子串形态：问候+指令不是问候", classifySmallTalk("你好啊帮我看看")?.id ?? null, null);
check("子串形态：谢谢+指令不是道谢", classifySmallTalk("谢谢你然后帮我删掉")?.id ?? null, null);

// ── ③ 词表交叉：绝不能与工单闸的词表相交（否则工单永远等不到确认）────
const orderWords = new Set(
	[...CONFIRM_WORDS, ...CANCEL_WORDS].map((word) => normalizeOrderReply(word)).filter((key) => key !== ""),
);
for (const rule of SMALL_TALK_RULES) {
	for (const phrase of rule.phrases) {
		const key = normalizeSmallTalk(phrase);
		check(`规则「${rule.id}:${phrase}」不与工单闸冲突`, orderWords.has(key), false);
	}
}
// 逐条钉住工单闸最常被回答的那几句，**必须**落不到规则库（regression 兜底）。
for (const word of ["好的", "好", "确认", "可以", "对", "是的", "取消", "不要", "算了", "不是", "行"]) {
	check(`工单回答「${word}」不被规则库抢走`, classifySmallTalk(word), null);
}

// ── ④ 回复长度：必须 ≥ 4 净字符（否则自回声越不过下限）──────────────
for (const rule of SMALL_TALK_RULES) {
	const net = normalizeSmallTalk(rule.reply).length;
	check(`回复「${rule.reply}」净字符 ≥ 4`, net >= 4, true);
}

// ── ⑤ 动作集合与词表自洽 ────────────────────────────────────────────
const ACTIONS = new Set(SMALL_TALK_RULES.map((rule) => rule.action));
check("动作只有 reply/sleep/stop 三种", [...ACTIONS].sort(), ["reply", "sleep", "stop"]);
for (const rule of SMALL_TALK_RULES) {
	check(`规则「${rule.id}」词表非空`, rule.phrases.length > 0, true);
	check(`规则「${rule.id}」有 id`, typeof rule.id, "string");
}
// 词表内**不得有重复**（后写的会永不生效，且很难发现）。
const seen = new Map();
for (const rule of SMALL_TALK_RULES) {
	for (const phrase of rule.phrases) {
		const key = normalizeSmallTalk(phrase);
		if (seen.has(key)) failures.push({ name: `词表重复「${phrase}」`, actual: `${seen.get(key)} / ${rule.id}`, expected: "无重复" });
		seen.set(key, rule.id);
	}
}
console.log(`${seen.size} 条词表已查重`);

// ── ⑥ 遍历命中面：每一条词表都要真的能被自己命中 ──────────────────────
// （防"写了词但被别的规则先吃掉"这类隐性失效。）
for (const rule of SMALL_TALK_RULES) {
	for (const phrase of rule.phrases) {
		check(`词表「${phrase}」命中自己所属的 ${rule.id}`, classifySmallTalk(phrase)?.id, rule.id);
	}
}

// ── ⑦ 控制台接线：判据对了不等于**接上了** ──────────────────────────
//
// 这是本项目踩过多次的假绿第三形态：纯函数全绿、接线漏了或顺序错了，
// 功能"看着正常"但从来不生效。所以这里用真实 `handleTurnCommit` 走一遍，
// 钉住两件事：
//   a) 命中规则库时**不再走 runCommand**（否则省 LLM 这件事根本没发生）；
//   b) 规则库排在**所有上下文判据之后** —— 工单在等确认时说「好的」，
//      必须还是走工单闸，不能被规则库抢走（否则工单永远等不到确认）。
const { VoiceController } = await import("../src/client/core/controller.js");

function memoryStorage() {
	const map = new Map();
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(key, String(value)),
		removeItem: (key) => map.delete(key),
		_keys: () => [...map.keys()],
	};
}

function makeController({ smallTalk = true, confirmEnabled = false } = {}) {
	globalThis.localStorage = memoryStorage();
	const spoken = [];
	const commands = [];
	/** 有序事件流 —— 用来钉"先掐后念"这类**顺序**约束（终态分辨不出）。 */
	const events = [];
	const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} };
	const controller = new VoiceController({
		ctx,
		config: {
			asr: { engine: "none", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: confirmEnabled },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-test", steer: true, rootPreset: "none", memory: { global: false } },
			session: { mode: "persistent" },
			turn: { silenceMs: 3000, echoGuard: true, barge: true, steerWhileThinking: true },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: smallTalk },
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
	controller.speaker.cancel = () => { cancels += 1; events.push("cancel"); };
	// 替身**按输入分派**（不是恒返常量）：记下被念的文本，也记下发布指令。
	controller.speaker.speak = async (text) => {
		spoken.push(String(text));
		events.push(`speak:${String(text)}`);
		return { spoken: true, reason: "stub" };
	};
	controller.runCommand = async (text, options = {}) => {
		commands.push({ text, resumeHint: options.resumeHint ?? "" });
	};
	controller.machine.send(EVENTS.START);
	return { controller, spoken, commands, events, cancels: () => cancels };
}

const { EVENTS } = await import("../src/client/core/constants.js");

{
	// a) 命中：本地接住，当场回话，**不进 runCommand**（这才叫省了 LLM）。
	const { controller, spoken, commands } = makeController();
	controller.machine.send(EVENTS.WAKE);
	await controller.handleTurnCommit({ text: "你好", reason: "silence" });
	check("接线：命中即回话", spoken, ["你好，我在。"]);
	check("接线：没有走 runCommand（省掉两次 LLM 往返）", commands.length, 0);
	check("接线：留下命中流水（可排障）", controller.smallTalkLog.at(-1)?.id, "greeting");
	check("接线：状态回到正在听（旁白不迁状态机）", controller.machine.get(), "active");
	controller.dispose();
}
{
	// b) 不命中：原样落到 runCommand（负向对照，防"规则库把所有话都吞了"）。
	const { controller, spoken, commands } = makeController();
	controller.machine.send(EVENTS.WAKE);
	await controller.handleTurnCommit({ text: "帮我打开 D 盘", reason: "silence" });
	check("接线：不命中时照常走 runCommand", commands.length, 1);
	check("接线：不命中时不乱回话", spoken.length, 0);
	check("接线：不命中时不留流水", controller.smallTalkLog.length, 0);
	controller.dispose();
}
{
	// c) 真指令带问候：**绝不能**被规则库抢走（最关键的一条）。
	const { controller, commands } = makeController();
	controller.machine.send(EVENTS.WAKE);
	await controller.handleTurnCommit({ text: "你好，帮我查一下任务 7", reason: "silence" });
	check("接线：问候+真指令照常下发", commands.length, 1);
	check("接线：原话完整保留", commands[0]?.text, "你好，帮我查一下任务 7");
	controller.dispose();
}
{
	// d) stop：**先掐播报再回话**（顺序反了会两句话叠着念）。
	//    同样必须看顺序：只看终态的话，"先掐后念"与"先念后掐"完全一样。
	const { controller, spoken, events, cancels } = makeController();
	controller.machine.send(EVENTS.WAKE);
	await controller.handleTurnCommit({ text: "别说了", reason: "silence" });
	check("接线：stop 掐掉播报", cancels(), 1);
	check("接线：stop 仍出声确认", spoken, ["好，我停下。"]);
	check("接线：stop 的顺序是「先掐后念」", events, ["cancel", "speak:好，我停下。"]);
	controller.dispose();
}
{
	// e) sleep：回一句**之后**才休眠（先睡就等于没念）。
	//
	// 断言必须看**顺序**，不能只看终态：`sleep()` 内部会 `speaker.cancel()`，
	// 而正确实现末尾**也**会调 `sleep()` —— 于是"先睡后念"与"先念后睡"
	// 在终态上完全一样（cancels 都是 1、状态都是 sleeping、spoken 都有那句）。
	// 唯一能分辨的是事件次序，所以这里记一条有序事件流。
	const { controller, spoken, events } = makeController();
	controller.machine.send(EVENTS.WAKE);
	await controller.handleTurnCommit({ text: "晚安", reason: "silence" });
	check("接线：sleep 念了告别", spoken, ["好，我先休息。"]);
	check("接线：sleep 真的进了休眠", controller.machine.get(), "sleeping");
	check("接线：sleep 的顺序是「先念再睡」（先睡就等于没念）", events, ["speak:好，我先休息。", "cancel"]);
	controller.dispose();
}
{
	// f) 开关：`smallTalk.enabled=false` 时整条短路必须失效（逃生口）。
	const { controller, commands, spoken } = makeController({ smallTalk: false });
	controller.machine.send(EVENTS.WAKE);
	await controller.handleTurnCommit({ text: "你好", reason: "silence" });
	check("接线：关掉规则库后「你好」走 runCommand", commands.length, 1);
	check("接线：关掉规则库后本地不回话", spoken.length, 0);
	controller.dispose();
}
{
	// g) 顺序：工具类判据必须**先于**规则库。规则库若被提到前面，一句
	//    「好的」会被当闲聊回掉，工单**永远等不到确认**（20 秒后作废）。
	//
	//    断言不能只靠"词表不相交"（那是判据层的约束，见第 ③ 节）；这里要证明
	//    **接线顺序**对 —— 所以挂一张真的工单，看「好的」会不会派单。
	const { controller, commands, spoken } = makeController({ confirmEnabled: true });
	controller.machine.send(EVENTS.WAKE);
	let dispatched = 0;
	controller.dispatchTarget = async () => { dispatched += 1; };
	controller.pendingWorkOrder = {
		id: "order-test", task: "查日志", workerId: "w1", workerLabel: "专家A", routeVia: "x",
		speech: "交给专家A查日志，确认吗？", createdAt: Date.now(), timeoutMs: 20000, grace: 0, state: "pending",
	};
	await controller.handleTurnCommit({ text: "好的", reason: "silence" });
	check("接线·顺序：「好的」没被规则库消费", controller.smallTalkLog.length, 0);
	check("接线·顺序：「好的」走了工单闸并派单", dispatched, 1);
	check("接线·顺序：工单已清", controller.pendingWorkOrder, null);
	check("接线·顺序：没走普通指令链路", commands.length, 0);
	check("接线·顺序：没乱回闲聊话", spoken.length, 0);
	controller.dispose();
}
{
	// g2) 对照：**挂着一张工单**时用户说「你好」—— 工单闸先判、判为 unclear
	//     → 作废该工单并继续往下走 → 这时才轮到规则库接住「你好」。
	//     这条既证明顺序（工单闸确实在前面跑过），也证明规则库在后面仍生效。
	const { controller, spoken } = makeController({ confirmEnabled: true });
	controller.machine.send(EVENTS.WAKE);
	controller.dispatchTarget = async () => { throw new Error("不该派单"); };
	controller.pendingWorkOrder = {
		id: "order-test2", task: "查日志", workerId: "w1", workerLabel: "专家A", routeVia: "x",
		speech: "确认吗？", createdAt: Date.now(), timeoutMs: 20000, grace: 0, state: "pending",
	};
	await controller.handleTurnCommit({ text: "你好", reason: "silence" });
	check("接线·顺序2：工单闸先跑过（工单被作废）", controller.pendingWorkOrder, null);
	check("接线·顺序2：规则库随后接住「你好」", controller.smallTalkLog.at(-1)?.id, "greeting");
	check("接线·顺序2：回了问候", spoken, ["你好，我在。"]);
	controller.dispose();
}

// 尾部剥离的**两道**保险，各自都钉住（只留一道时另一道就成了死代码）：
//   ① `normalized === ""` 提前返回（空输入不进规则循环）；
//   ② 循环条件 `out.length > filler.length`（剥完不许是空串）。
// 单独破坏 ① 或 ② 都能被下面这条抓住 —— 否则那句守卫就是不可达的死代码。
for (const murmur of ["嗯", "啊", "呀", "吧", "了", "嘛", "哦"]) {
	check(`纯助词「${murmur}」不匹配任何规则（剥完不许是空串）`, classifySmallTalk(murmur), null);
}
// 边界：剥后至少要留一个字。这里用「好呀」——剥掉「呀」后剩「好」，
// 而「好」不在词表里（它属工单闸），所以仍是 null；关键是**不崩、不误匹配**。
check("尾部剥离不越界：剥后至少留一个字", classifySmallTalk("好呀")?.id ?? null, null);
check("尾部剥离：剥后剩一个字且命中 → 仍要能命中", classifySmallTalk("谢谢啊")?.id, "thanks");

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const row of failures) console.error(" -", row.name, JSON.stringify(row.actual), "≠", JSON.stringify(row.expected));
	process.exitCode = 1;
} else {
	console.log("\n全部通过 ✓");
}
