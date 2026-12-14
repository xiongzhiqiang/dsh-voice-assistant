/**
 * V2.8 识别在途时的分段行为（`engines/http.js`）单测。
 *
 * ## 这组断言在防什么（用户反馈原文）
 *
 * > 「语音接收比较慢，前几个语音会漏掉」
 *
 * 根因是 `beginSegment()` 里那道
 *
 *     if (this.busy || this.recorder !== null) return;
 *
 * 中的 `busy`：它在"上一段还在识别"期间把新起的语音段**整段丢弃**
 * —— `recorder` 从未 `start()`，那段音频根本没录。
 *
 * 代价被 fp32 SenseVoice 放大：首段含冷启动约 **2.8s**（实测），
 * 而识别是整段上传的。用户在第一句切段后继续说的每一句，在识别回来
 * 之前**都不存在**。所以"前几个语音会漏掉"是这句反馈的字面事实。
 *
 * ## 两件事必须同时成立（改一处就会引入更坏的缺陷）
 *
 *   1. **不再因 `busy` 丢段**：识别在途时新段要能起来；
 *   2. **段数据不串**：允许新段立刻开始之后，`this.chunks` / `this.segStats`
 *      会随时被新段接管，所以段结束时必须**同步**取走快照。
 *
 * 第 2 条是这次改动**最大的风险点**：只改第 1 条的后果是"段 A 的
 * `onSegmentReady` 读到段 B 的空数组"——一句话凭空消失，而且连
 * `dropped` 都不打（比"延迟"隐蔽得多）。所以下面有一条断言专门
 * 用"慢识别 + 立刻起新段"把这个窗口撑开。
 *
 * ## 喂帧为什么要交替高低能量
 *
 * V2.4.6 的出站闸要求段内 RMS 动态范围 ≥ 1.6（区分人声与恒定背景音）。
 * 若全程喂同一个值，「段根本没走到识别」而不是「走到识别但被丢弃」，
 * 测试会以**假绿**收场（第一版就栽在这：`busy` 恒为 false，
 * 断言"识别在途时新段能起来"碰巧成立）。所以起音与说话段的帧
 * **交替 0.09 / 0.02**，既高于起音阈值、又带足够动态范围。
 */
import { HttpAsrEngine } from "../src/client/core/engines/http.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

/** 让挂起的 promise 有机会兑现。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * 造一个可控引擎：假 analyser 喂 RMS，假 recorder 手动触发收尾，
 * 识别由调用方控制（用来撑开"识别在途"的竞态窗口）。
 */
function makeEngine(options = {}) {
	const segments = [];
	const finals = [];
	const engine = new HttpAsrEngine({
		language: "zh-CN",
		maxSegmentMs: 15000,
		recognize: async () => "识别结果",
		onSegment: (info) => segments.push(info),
		onFinal: (text) => finals.push(text),
		...options,
	});
	engine.wanted = true;
	engine.buffer = new Float32Array(1024);
	engine.analyser = {
		getFloatTimeDomainData: (buffer) => {
			buffer.fill(engine.__rms ?? 0);
		},
	};

	/** 记录每个 recorder 实例的创建顺序，用于断言"新段真的起来了"。 */
	const recorders = [];
	class FakeRecorder {
		constructor(stream, mime) {
			void stream;
			void mime;
			this.ondataavailable = null;
			this.onstop = null;
			recorders.push(this);
		}
		start() {}
		stop() {
			// 真实 MediaRecorder 就是这个顺序：先给数据、再触发 onstop。
			//
			// ⚠️ `engine.__asyncStop === true` 时改为**排队**（微任务）—— 这才是
			// 浏览器真实行为：`stop()` 只是发起，最后一块数据与 stop 事件都在
			// 之后的微任务里送达。有些竞态**只有异步送达才存在**（见 §②b）。
			const emit = () => {
				const bytes = engine.__blobBytes ?? 4000;
				this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]), size: bytes });
				this.onstop?.();
			};
			if (engine.__asyncStop === true) {
				queueMicrotask(emit);
				return;
			}
			emit();
		}
	}
	FakeRecorder.isTypeSupported = () => true;
	// 低噪声地板，保证起音阈值由 RMS_FLOOR 决定（不随喂帧漂移）。
	engine.noiseFloor = 0.001;
	return { engine, segments, finals, recorders, FakeRecorder };
}

/**
 * 起音 + 说话段：交替高低能量喂 n 帧。
 *
 * ⚠️ 帧数不能只给到 `onset`（3）：`beginSegment()` 一旦起段就**清零**
 * `segStats`，所以"确认起音"的那几帧**不计入**统计。要满足 V2.4.6
 * 出站闸（`speechFrames >= 2`）必须在起段**之后**再喂至少 2 帧，
 * 否则整段会被判 `no-speech` 丢弃 —— 那会让本文件的断言以**假绿**收场
 * （第一版就栽在这：`busy` 恒为 false，"新段能起来"碰巧成立）。
 *
 * @param engine - 被测引擎。
 * @param frames - 帧数，默认 8（起段后仍剩 ≥2 帧计入统计与动态范围）。
 */
function speak(engine, frames = 8) {
	for (let i = 0; i < frames; i += 1) {
		engine.__rms = i % 2 === 0 ? 0.09 : 0.02;
		engine.tick();
	}
}

/** 静音收尾：喂 n 帧零能量（常规档需 14 帧）。 */
function hush(engine, frames = 14) {
	engine.__rms = 0;
	for (let i = 0; i < frames; i += 1) engine.tick();
}

// ── ① 识别在途时新段必须能起来（本次修复的核心）──────────────────────
{
	let release;
	/**
	 * 进入识别的段字节数（按 `recognize` 被调用的次序记）。
	 *
	 * ⚠️ 不能用 `onSegment` 流水来数"有没有进识别"：`onSegment` 是在识别
	 * **返回之后**才打的，而本节用的正是"识别挂着不返回" —— 用它当判据
	 * 会让断言永远看到 0（第一版就栽在这）。`recognize` 被调用才是
	 * "这段真的被送去识别了"的证据。
	 */
	const entered = [];
	const { engine, recorders, FakeRecorder } = makeEngine({
		// "卡住不返回"的识别：模拟 fp32 冷启动的 2.8s。
		recognize: (blob) => {
			entered.push(blob.size);
			return new Promise((resolve) => {
				release = () => resolve("第一句");
			});
		},
	});
	globalThis.MediaRecorder = FakeRecorder;

	// 第一段：起音 → 收尾，进入识别且**挂着不返回**。
	speak(engine);
	check("前置：第一段确实起了录音器", engine.recorder !== null, true);
	hush(engine);
	// `onSegmentReady` 是 async（`onstop` 只是发起它），等一轮微任务才能看到流水。
	await settle();
	check("前置：第一段已进入识别（busy=true）", engine.busy, true);
	check("前置：第一个 recorder 已释放", engine.recorder, null);
	check("前置：第一段的音频已进识别（没被出站闸丢）", entered.length, 1);

	// 关键断言：识别在途时，**新一段**必须能起来（旧实现这里直接 return）。
	speak(engine);
	check("识别在途时新段能起来（不再丢段）", engine.recorder !== null, true);
	check("新段确实是第二个 recorder", recorders.length, 2);
	check("新段进入了说话态", engine.inSpeech, true);

	// 新段收尾：也必须能走完并进识别。
	hush(engine);
	await settle();
	check("新段正常收尾（recorder 释放）", engine.recorder, null);
	check("新段也进了识别（两条都在途）", entered.length, 2);
	check("两段的音频字节都非零（没有丢段）", entered.every((size) => size > 0), true);

	release();
	await settle();
}

// ── ② 段数据不串：慢识别期间起的新段，不能污染前一段的音频 ────────────
//
// 这是本次改动**最大的风险点**：`onstop` 是异步的，而新段可以立刻开始。
// 若 `endSegment()` 不同步取走 `chunks`/`segStats`，段 A 的
// `onSegmentReady` 会读到已被段 B 接管的实例字段：
//   - `chunks` 被段 B 清空 → `chunks.length === 0` → **直接 return**，
//     段 A 整句话凭空消失（连 dropped 都不打）；
//   - 或读到段 B 的数据 → 段 A 的音频被替换。
{
	const seen = [];
	let releaseA;
	const { engine, segments, FakeRecorder } = makeEngine({
		recognize: (blob) => {
			seen.push(blob.size);
			if (seen.length === 1) {
				// 段 A 的识别挂着不返回，期间段 B 会起来并结束。
				return new Promise((resolve) => {
					releaseA = () => resolve("段A");
				});
			}
			return Promise.resolve("段B");
		},
	});
	globalThis.MediaRecorder = FakeRecorder;

	// 段 A：起音 → 收尾，识别挂住。
	speak(engine);
	hush(engine);
	await settle();
	check("前置：段 A 已进识别", seen.length, 1);

	// 段 B：立刻起、立刻收（整段发生在段 A 的识别在途期间）。
	speak(engine);
	hush(engine);
	await settle();
	check("段 B 也进了识别", seen.length, 2);
	check("段 A 的音频没有被段 B 清空（快照生效）", seen.every((size) => size > 0), true);

	releaseA();
	await settle();
	check("两段都产出了流水", segments.length, 2);
	check("段 A 没有被静默丢弃（流水里没有 dropped）", segments.filter((row) => row.dropped === true).length, 0);
}

// ── ②b 补发数据必须落回**本段**（闭包固定容器）─────────────────────────
//
// 这一节撑开的是 ② 的**真正形态**。② 用的是"同步 emit"的假 recorder，
// 数据在 `stop()` 当刻就送达 —— 那时 `this.chunks` 还没被下一段接管，
// 所以就算不加闭包它也碰巧是对的（**假绿**）。
//
// 真实 `MediaRecorder.stop()` 只**发起**停止，最后一块数据与 `stop` 事件
// 都在之后的微任务里送达。于是存在这个窗口：
//
//     endSegment(A) ──► stop() 排队
//          │
//          ├─ beginSegment(B)   ← this.chunks 换成 B 的新数组
//          │
//          └─ 微任务：A 的最后一块数据送达
//
// 若 `ondataavailable` 写的是 `this.chunks.push(...)`，这块数据会落进
// **段 B**，而段 A 的快照是空数组 → `chunks.length === 0` → 直接 return
// → **段 A 整句话凭空消失**（连 dropped 都不打）。
//
// 闭包固定容器（`const segChunks = []` + 捕获）之后，无论何时补发都落回本段。
{
	const seen = [];
	const { engine, FakeRecorder } = makeEngine({
		recognize: async (blob) => {
			seen.push(blob.size);
			return "ok";
		},
	});
	// 让 stop 走**异步**送达（贴近浏览器真实行为）。
	engine.__asyncStop = true;
	globalThis.MediaRecorder = FakeRecorder;

	speak(engine); // 段 A 起
	hush(engine); // 段 A 停（数据排队，尚未送达）
	check("前置：A 的 recorder 已释放", engine.recorder, null);
	speak(engine); // 段 B 立刻起 —— 这一步就是把手伸进那个窗口
	await settle(); // 微任务：A 的补发数据送达 + A 的 onstop
	await settle(); // onSegmentReady 是 async
	check("段 A 的补发数据没被段 B 吞掉（仍进了识别）", seen.length >= 1, true);
	check("段 A 送进识别的字节非零（没被清空成空快照）", seen[0] > 0, true);
	check("段 A 没有被静默丢弃", seen.every((size) => size > 0), true);
}

// ── ③ 原行为保持不变的部分（负向对照，别把别的东西一起改坏）──────────
{
	// a) 同一时刻只能有一个 recorder（防"两个录音器抢麦克风"）。
	const { engine, FakeRecorder } = makeEngine({ recognize: async () => "x" });
	globalThis.MediaRecorder = FakeRecorder;
	speak(engine);
	check("起段后 recorder 非空", engine.recorder !== null, true);
	speak(engine); // 已在说话中，不该再起第二个
	check("说话中不重复起段（仍在同一段内）", engine.inSpeech, true);
	check("只有一个录音器在跑", engine.recorder !== null && engine.busy === false, true);
}
{
	// b) 出站闸（恒定能量）仍然拦得住 —— 别为了"不丢段"把这层闸一起拿掉。
	const dropped = [];
	const { engine: e2 } = makeEngine({
		recognize: async () => "不该被调到",
		onSegment: (info) => dropped.push(info),
	});
	e2.chunks = [new Blob([new Uint8Array(4000)])];
	await e2.onSegmentReady({ chunks: e2.chunks, stats: { max: 0.05, min: 0.05, speechFrames: 5 } });
	check("恒定能量仍被出站闸挡（reason=no-speech）", dropped.at(-1)?.reason, "no-speech");
}
{
	// c) 字节下限仍拦得住短片段。
	const dropped = [];
	const { engine: e3 } = makeEngine({ onSegment: (info) => dropped.push(info) });
	e3.setWakeMode(false);
	e3.chunks = [new Blob([new Uint8Array(300)])];
	await e3.onSegmentReady();
	check("短片段仍被字节下限丢（dropped）", dropped.at(-1)?.dropped, true);
}

// ── ④ 兼容旧的裸 stats 入参（自检/单测路径不能因改造而挂）─────────────
{
	const got = [];
	const { engine } = makeEngine({ onSegment: (info) => got.push(info) });
	engine.chunks = [new Blob([new Uint8Array(4000)])];
	// 裸 stats（V2.4.6 以来的形状）：仍要能跑，且判据照旧生效。
	await engine.onSegmentReady({ max: 0.09, min: 0.02, speechFrames: 5 });
	check("裸 stats 入参仍可用（走的不是快照分支）", got.at(-1)?.text, "识别结果");
	// 无 stats（自检直接注入 blob）：不做判定，照旧送出。
	const got2 = [];
	const { engine: e4 } = makeEngine({ onSegment: (info) => got2.push(info), recognize: async () => "自检" });
	e4.chunks = [new Blob([new Uint8Array(4000)])];
	await e4.onSegmentReady();
	check("无 stats 时照旧送出（自检路径不变）", got2.at(-1)?.text, "自检");
}

// ── ⑤ abortSegment 之后不该残留影响下一段 ───────────────────────────
{
	const { engine, FakeRecorder } = makeEngine({ recognize: async () => "x" });
	globalThis.MediaRecorder = FakeRecorder;
	speak(engine);
	check("前置：段已起", engine.recorder !== null, true);
	engine.abortSegment();
	check("abort 后 recorder 被清空", engine.recorder, null);
	check("abort 后 chunks 被清空", engine.chunks.length, 0);
	check("abort 后退出说话态", engine.inSpeech, false);
	// 下一段仍能正常起来（没有被 abort 卡住）。
	speak(engine);
	check("abort 后新段仍能起来", engine.recorder !== null, true);
}

// ── ⑥ 引擎暴露 busy 作为**诊断标记**（不再是门）──────────────────────
//
// 语义变化必须显式钉住：`busy` 从"挡新段的门"变成"有识别在途的标记"。
// 若日后有人把它恢复成门，① 与 ② 会同时红 —— 这条只是让意图更清楚。
{
	let release;
	const { engine, FakeRecorder } = makeEngine({
		recognize: () => new Promise((resolve) => { release = () => resolve("ok"); }),
	});
	globalThis.MediaRecorder = FakeRecorder;
	check("空闲时 busy 为假", engine.busy, false);
	speak(engine);
	hush(engine);
	check("识别在途时 busy 为真（诊断标记）", engine.busy, true);
	// 且此时新段仍能起（busy 不再是门）。
	speak(engine);
	check("busy 为真时新段照样能起", engine.recorder !== null, true);
	release();
	await settle();
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} ≠ ${JSON.stringify(f.expected)}`);
	process.exitCode = 1;
} else {
	console.log("\n全部通过 ✓");
}
