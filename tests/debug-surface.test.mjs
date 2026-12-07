/**
 * 调试面契约自检：钩子名字不能被新增字段覆盖。
 *
 * ## 为什么单开一条
 *
 * V2.4.2 我给 `__xfvDebug` 加唤醒诊断面时，顺手取名 `wake`，把**原有的
 * 手动唤醒动作钩子 `wake: () => controller.wake()` 覆盖掉了**。后果极隐蔽：
 * 6 个既有冒烟/探针脚本里"先唤醒再测"的调用全部静默失效（拿回一个对象，
 * 不报错、不抛异常），真机断言于是假红。
 *
 * 这类 bug 单测抓不到（调试面只在真浏览器里挂），但**契约**可以钉：
 * 动作钩子必须是函数、诊断钩子必须是对象，且两者不能同名。
 */
import { setController, clearController } from "../src/client/core/instance.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

/** 够 setController 用的最小替身（不碰真实麦克风/网络）。 */
function stub() {
	const listeners = new Set();
	const machine = {
		state: "off",
		get() { return this.state; },
		subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
	};
	let woken = 0;
	const controller = {
		machine,
		config: {
			wake: { word: "小凤", aliases: ["小风", "晓凤"], inlineCommand: true, ackEnabled: true, ackText: "嗯，我在，您请说。" },
			sleep: { keepWakeWord: true },
		},
		engine: { profile: { onset: 2, hangover: 6, minBlobBytes: 600 }, wanted: true, setWakeMode() {} },
		turnGate: { inspect: () => null },
		echoGuard: { inspect: () => null, remember() {} },
		questions: { inspect: () => null },
		ledger: null,
		session: { describe: () => ({}), handleEvent() {}, steer: () => Promise.resolve(false) },
		getSnapshot: () => ({ status: machine.state, engine: "sensevoice" }),
		patch() {},
		wake() { woken += 1; },
		start() {},
		handleFinal() {},
		runCommand: () => Promise.resolve(),
		setKeepWakeWord(value) { return value === true; },
		get keepWakeWord() { return true; },
		setStopSilence(value) { return value === "config" ? 3000 : Number(value); },
		get stopSilenceMs() { return 3000; },
		get stopSilencePreference() { return null; },
		get baseSilenceMs() { return 3000; },
		get asrPreference() { return { engine: "auto", language: "auto", manual: false }; },
		get failLog() { return []; },
		get speechAvailable() { return true; },
		get speechVia() { return "local"; },
		get earsAvailable() { return true; },
		get earsVia() { return "local"; },
		get lastAnswerAttempt() { return null; },
		get wakeAckLog() { return [{ at: 1, ack: "嗯，我在，您请说。", action: "spoken" }]; },
		get lastWakeAckAt() { return 1; },
		get wakeAckSpeaking() { return false; },
	};
	return { controller, woken: () => woken };
}

try {
	const { controller, woken } = stub();
	setController(controller);
	const debug = globalThis.__xfvDebug;

	check("__xfvDebug 已挂载", typeof debug, "object");
	// ── 核心契约 ────────────────────────────────────────────────────
	check("wake 是动作钩子（函数）", typeof debug.wake, "function");
	check("wakeInfo 是诊断钩子（对象）", typeof debug.wakeInfo(), "object");
	check("两者不是同一个名字", debug.wake === debug.wakeInfo, false);

	const before = woken();
	debug.wake();
	check("调 wake() 真的触发 controller.wake()", woken(), before + 1);

	const info = debug.wakeInfo();
	check("诊断面报出当前状态", info.status, "off");
	check("诊断面报出常听开关", info.keepWakeWord, true);
	check("诊断面报出 VAD 档位", info.profile?.hangover, 6);
	check("诊断面报出麦克风状态", info.engineWanted, true);
	check("诊断面报出唤醒词", info.word, "小凤");

	// 「停止时长」新增钩子：动作是函数、诊断是对象，且不能互相同名覆盖。
	const stop = debug.stopDuration();
	check("setStopDuration 是动作钩子（函数）", typeof debug.setStopDuration, "function");
	check("stopDuration 是诊断钩子（对象）", typeof stop, "object");
	check("两者不是同一个名字", debug.setStopDuration === debug.stopDuration, false);
	check("诊断面报出停止时长三值", [stop.effectiveMs, stop.preferenceMs, stop.baseMs], [3000, null, 3000]);
	check("setStopDuration 走真实 setter", debug.setStopDuration("5000"), 5000);

	// V2.4.7 唤醒应答诊断面：同样是"诊断用对象"，不能覆盖任何动作钩子。
	const ack = debug.wakeAck();
	check("wakeAck 是诊断钩子（对象）", typeof ack, "object");
	check("wakeAck 与动作钩子 wake 不同名", debug.wakeAck === debug.wake, false);
	check("诊断面报出应答开关", ack.enabled, true);
	check("诊断面报出应答文案", ack.ackText, "嗯，我在，您请说。");
	check("诊断面报出应答流水", ack.log?.[0]?.action, "spoken");
	check("诊断面未在念", ack.speaking, false);

	// 既有脚本还会用到这些动作钩子，一并钉住别被后续新增字段覆盖。
	for (const key of ["feed", "ask", "snapshot", "trace", "forceState", "submit", "turnEnd", "setStopDuration", "wake"]) {
		check(`动作钩子 ${key} 仍是函数`, typeof debug[key], "function");
	}
} finally {
	clearController();
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} ≠ ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("\n调试面契约自检全部通过");
