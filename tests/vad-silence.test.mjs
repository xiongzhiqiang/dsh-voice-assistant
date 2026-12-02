/**
 * V2.4.6 回归：没有语音输入时，不许把片段送去识别。
 *
 * ## 钉住的那个 bug
 *
 * `HttpAsrEngine` 只看 RMS 能量 + 收敛极慢的噪声地板（上升系数 0.0005，
 * 时间常数约 100 秒）。风扇/空调/假麦克风正弦波这类**恒定能量**会：
 *   ① 稳定高于起音阈值 → 段起得来；
 *   ② 又高于收音阈值 `0.7 × threshold` → 段永远不收尾；
 *   ③ 只能等 `maxSegmentMs`（15s）强切，把纯噪声送去识别。
 *
 * 后端短音频是整段直推 decode（V2.4.3 为修唤醒词绕过 Silero VAD），
 * 对纯静音/正弦波/白噪声会幻觉出文本（实测「没。」「我。」「嗯。」），
 * 表现就是「没人说话，助手也一直转录」。
 *
 * ## 为什么必须走完整 VAD 路径
 *
 * 直接调 `onSegmentReady(blob)` 会绕过 `tick()`，拿不到能量统计 ——
 * 那正是 `tests/wake-vad.test.mjs` 和唤醒自检用的注入路径，**不能**被闸
 * 误伤。所以这里用假 analyser/recorder 驱动真实 `tick() → endSegment()
 * → onstop → onSegmentReady(stats)`，喂的是与真实产出同形状的帧序列。
 *
 * 同时钉住 VAD 两档参数没被改动（保护 V2.4.2~V2.4.4 的唤醒修复）。
 */
import { HttpAsrEngine } from "../src/client/core/engines/http.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

/** 假 MediaRecorder：stop() 同步产出 3000 字节片段并触发 onstop。 */
class FakeRecorder {
	constructor(stream, options) {
		void stream;
		void options;
		this.ondataavailable = null;
		this.onstop = null;
	}
	start() {}
	stop() {
		const bytes = 3000;
		this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]), size: bytes });
		this.onstop?.();
	}
}
FakeRecorder.isTypeSupported = () => true;
globalThis.MediaRecorder = FakeRecorder;

// `tick()` 用 Date.now() 判断 15s 强切；mock 掉才能在一瞬间跑完 20 秒。
let now = 1000;
Date.now = () => now;
const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeEngine(options = {}) {
	const stat = { recognize: 0, segments: [], finals: [] };
	const engine = new HttpAsrEngine({
		language: "zh-CN",
		maxSegmentMs: 15000,
		recognize: async () => {
			stat.recognize += 1;
			return "小凤";
		},
		onFinal: (text) => stat.finals.push(text),
		onSegment: (info) => stat.segments.push(info),
		...options,
	});
	engine.wanted = true;
	engine.buffer = new Float32Array(1024);
	return { engine, stat };
}

/** 按帧序列喂 RMS（每帧 50ms）。 */
function feed(engine, frames) {
	for (const rms of frames) {
		engine.analyser = { getFloatTimeDomainData: (buffer) => buffer.fill(rms) };
		now += 50;
		engine.tick();
	}
}

const steady = (n, value) => new Array(n).fill(value);
const alternating = (n, a, b) => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? a : b));

console.log("── 无语音输入：不许发起识别 ──");
{
	const { engine, stat } = makeEngine();
	engine.setWakeMode(true);
	feed(engine, steady(400, 0));
	await settle();
	check("真静音 20s：0 次识别", stat.recognize, 0);
	check("真静音 20s：无片段上报", stat.segments.length, 0);
	check("真静音 20s：不进入录音段", engine.inSpeech, false);
}
{
	const { engine, stat } = makeEngine();
	engine.setWakeMode(true);
	feed(engine, steady(400, 0.012));
	await settle();
	check("稳态底噪 0.012 / 20s：0 次识别", stat.recognize, 0);
	check("稳态底噪：片段被丢弃而非送识别", stat.segments.length > 0 && stat.segments.every((s) => s.dropped === true), true);
	check("稳态底噪：上报 reason=no-speech", stat.segments[0]?.reason, "no-speech");
	check("稳态底噪：动态范围≈1（恒定能量）", stat.segments[0]?.dynamicRange, 1);
	check("稳态底噪：没有最终文本", stat.finals, []);
}
{
	const { engine, stat } = makeEngine();
	engine.setWakeMode(false);
	feed(engine, steady(400, 0.02));
	await settle();
	check("稳态底噪 0.020 / normal 档：0 次识别", stat.recognize, 0);
	check("稳态底噪 0.020：仍留 no-speech 记录", stat.segments[0]?.reason, "no-speech");
}
{
	const { engine, stat } = makeEngine();
	engine.setWakeMode(true);
	// 轻微起伏但仍属稳态（比值 1.08 < 1.6），不能靠噪声抖动绕过闸。
	feed(engine, alternating(400, 0.012, 0.013));
	await settle();
	check("轻微起伏的稳态背景音：0 次识别", stat.recognize, 0);
	check("轻微起伏：仍被判 no-speech", stat.segments[0]?.reason, "no-speech");
}

console.log("── 真语音：必须照常送识别 ──");
{
	const { engine, stat } = makeEngine();
	engine.setWakeMode(true);
	// 带音节起伏 + 尾部静音（真语音段的形状）。
	feed(engine, [...alternating(20, 0.05, 0.03), ...steady(40, 0)]);
	await settle();
	check("真语音：发起 1 次识别", stat.recognize, 1);
	check("真语音：拿到最终文本", stat.finals, ["小凤"]);
	check("真语音：片段未被丢弃", stat.segments.some((s) => s.dropped !== true), true);
	check("真语音：动态范围远大于阈值", stat.segments.find((s) => s.dropped !== true)?.dynamicRange >= 1.6, true);
}

console.log("── 兼容性：直接注入 blob 的路径不受闸影响 ──");
{
	const { engine, stat } = makeEngine();
	engine.setWakeMode(true);
	engine.chunks = [new Blob([new Uint8Array(1200)])];
	await engine.onSegmentReady(); // 无 stats：自检/单测的注入路径
	await settle();
	check("直接注入 blob（无 VAD 统计）仍送识别", stat.recognize, 1);
	check("直接注入 blob 仍拿到文本", stat.finals, ["小凤"]);
}

console.log("── VAD 档位参数没被改动（保护唤醒修复）──");
{
	const { engine } = makeEngine();
	engine.setWakeMode(true);
	check("wake 档 onset/hangover/minBlobBytes", [engine.profile.onset, engine.profile.hangover, engine.profile.minBlobBytes], [1, 6, 600]);
	engine.setWakeMode(false);
	check("normal 档 onset/hangover/minBlobBytes", [engine.profile.onset, engine.profile.hangover, engine.profile.minBlobBytes], [3, 14, 2000]);
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} ≠ ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("\nV2.4.6 静音不转录自检全部通过");
