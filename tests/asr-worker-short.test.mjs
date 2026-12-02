/**
 * V2.4.3 回归：worker 级验证「短音频真的跑了 decode」。
 *
 * `tests/asr-short-utterance.test.mjs` 只钉住策略纯函数；这份用**假的
 * sherpa-onnx-node** 驱动真实的 `createSensevoiceTranscriber`，证明接线：
 *   - 短音频（唤醒词 0.9s）→ mode=direct，decode 真的被调用，文本非空；
 *   - 长音频 → 仍走 Silero VAD 切句（不为了修唤醒把整句识别改坏）；
 *   - VAD 零段（无论长音频还是别的原因）→ fallback，绝不静默返回空文本。
 *
 * 不加载 native：worker.js 只在 `process.send` 存在时才跑 main()，单测 import
 * 安全；sherpa 由参数注入。
 */
import { createSensevoiceTranscriber } from "../lib/asr/worker.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};
const report = () => {
	if (failures.length > 0) {
		console.error(`\n${failures.length} 项失败：`);
		for (const item of failures) console.error(`  - ${item.name}: ${JSON.stringify(item.actual)} / 期望 ${JSON.stringify(item.expected)}`);
		process.exitCode = 1;
	} else {
		console.log("全部通过");
	}
};

/**
 * 造 16 kHz 单声道 PCM16 WAV，内容是**类语音**（基频+共振峰+音节包络）。
 *
 * V2.4.6 之前这里用 `Buffer.alloc` 全零静音，只判「走哪条 decode 路径」。
 * 但后端加了语音有效性门控后，静音会被拦成 `mode=silence-gate`，所有路径
 * 断言都会变红 —— 而且「注入静音的断言再全，也证明不了真开口链路通」。
 * 所以改成与真实唤醒片段同形状的信号：既保住原有 mode 断言，又顺带证明
 * 门控**没有误杀**短语音。真机同款造法见 tools/smoke-wake-asr-http.mjs。
 */
function wav(seconds) {
	const sr = 16000;
	const total = Math.round(sr * seconds);
	const speechFrames = Math.round(total * 0.75); // 后 25% 留尾静音
	const buffer = Buffer.alloc(44 + total * 2);
	buffer.write("RIFF", 0, "ascii");
	buffer.writeUInt32LE(36 + total * 2, 4);
	buffer.write("WAVE", 8, "ascii");
	buffer.write("fmt ", 12, "ascii");
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(sr, 24);
	buffer.writeUInt32LE(sr * 2, 28);
	buffer.writeUInt16LE(2, 32);
	buffer.writeUInt16LE(16, 34);
	buffer.write("data", 36, "ascii");
	buffer.writeUInt32LE(total * 2, 40);
	let seed = 12345;
	const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
	const half = Math.floor(speechFrames / 2);
	for (let i = 0; i < speechFrames; i += 1) {
		const t = i / sr;
		const syllable = i < half ? 0 : 1;
		const local = (i - syllable * half) / Math.max(1, half);
		const envelope = Math.max(0, Math.min(1, local * 12)) * Math.max(0, Math.min(1, (1 - local) * 5));
		const f0 = 170 + syllable * 25 + 12 * Math.sin(2 * Math.PI * 3 * t);
		let value = 0;
		for (let harmonic = 1; harmonic <= 8; harmonic += 1) {
			value += (1 / harmonic) * Math.sin(2 * Math.PI * f0 * harmonic * t);
		}
		value += 0.7 * Math.sin(2 * Math.PI * (syllable === 0 ? 700 : 500) * t) * Math.exp(-2 * local);
		value += 0.5 * Math.sin(2 * Math.PI * (syllable === 0 ? 1200 : 1800) * t) * Math.exp(-3 * local);
		value += 0.3 * rand();
		buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value * envelope * 0.28)) * 32767), 44 + i * 2);
	}
	return buffer;
}

/**
 * 假 native：记录 decode 次数与 VAD 是否被调用，可配置 VAD 吐不吐 segment。
 * @param vadSegments - VAD 要吐出的段数（0 = 复现「短片段被整段吞掉」）。
 */
function fakeSherpa(vadSegments = 1) {
	const state = { decodeCalls: 0, vadAccepts: 0, createdStreams: 0 };
	class FakeVad {
		constructor() { this.queue = []; }
		reset() { this.queue = []; }
		acceptWaveform(chunk) {
			state.vadAccepts += 1;
			// 只在第一个窗口吐一次段：真实 VAD 也是「一段语音一个 segment」，
			// 逐窗口吐段会把 texts 撑成几百个重复词，纯属假实现的 artifact。
			if (state.vadAccepts === 1) {
				for (let i = 0; i < vadSegments; i += 1) this.queue.push({ start: 0, samples: chunk });
			}
		}
		isEmpty() { return this.queue.length === 0; }
		front() { return this.queue[0]; }
		pop() { this.queue.shift(); }
		flush() {}
	}
	class FakeRecognizer {
		constructor() { this.config = null; }
		setConfig(config) { this.config = config; }
		createStream() { state.createdStreams += 1; return { acceptWaveform() {} }; }
		decode() { state.decodeCalls += 1; }
		getResult() { return { text: "小凤" }; }
	}
	return { sherpa: { Vad: FakeVad, OfflineRecognizer: FakeRecognizer }, state };
}

const config = (shortUtteranceSeconds = 3) => ({
	engine: "sensevoice",
	paths: { model: "fake.onnx", tokens: "fake.txt", vad: "fake-vad.onnx" },
	threads: 2,
	segmentSeconds: 30,
	shortUtteranceSeconds,
	vadThreshold: 0.5,
	minSilenceSeconds: 0.5,
	minSpeechSeconds: 0.25,
	vadOnsetPaddingSeconds: 0.3,
	maxAudioBytes: 4 * 1024 * 1024,
});

console.log("── 短音频：不再被 Silero VAD 吞掉 ──");
{
	const { sherpa, state } = fakeSherpa(0); // VAD 一个段都不吐 = 改动前的真实故障
	const transcribe = createSensevoiceTranscriber(config(), sherpa);
	const out = transcribe(wav(0.9), "zh");
	check("唤醒词 0.9s 走直推（mode=direct）", out.mode, "direct");
	check("真的跑了 decode（不是 VAD 空转）", state.decodeCalls, 1);
	check("短音频不碰 VAD", state.vadAccepts, 0);
	check("返回非空文本", out.text, "小凤");
	check("segments 记为 1", out.segments, 1);
	check("audioSeconds 正确", out.audioSeconds, 0.9);
	check("inferenceSeconds 是有限数", Number.isFinite(out.inferenceSeconds), true);
}

console.log("── 长音频：仍保留 Silero VAD 切句 ──");
{
	const { sherpa, state } = fakeSherpa(1);
	const transcribe = createSensevoiceTranscriber(config(), sherpa);
	const out = transcribe(wav(4), "zh");
	check("4s 长音频走 VAD（mode=vad）", out.mode, "vad");
	check("VAD 被调用过", state.vadAccepts > 0, true);
	check("VAD 吐段后跑了 decode", state.decodeCalls >= 1, true);
	check("返回文本非空", out.text, "小凤");
}

console.log("── VAD 零段兜底：绝不静默返回空文本 ──");
{
	const { sherpa, state } = fakeSherpa(0);
	const transcribe = createSensevoiceTranscriber(config(0.2), sherpa); // 阈值极小，强制走 VAD
	const out = transcribe(wav(4), "zh");
	check("VAD 零段触发 fallback", out.mode, "fallback");
	check("fallback 真的跑了 decode", state.decodeCalls, 1);
	check("fallback 返回非空文本", out.text, "小凤");
}

console.log("── 阈值可配置 ──");
{
	const { sherpa } = fakeSherpa(0);
	const transcribe = createSensevoiceTranscriber(config(5), sherpa);
	check("阈值调到 5s 时 4s 音频也走直推", transcribe(wav(4), "zh").mode, "direct");
}
{
	const { sherpa } = fakeSherpa(1);
	const transcribe = createSensevoiceTranscriber(config(0.5), sherpa);
	check("阈值调到 0.5s 时 0.9s 音频走 VAD", transcribe(wav(0.9), "zh").mode, "vad");
}

console.log("── 空配置回落默认阈值 ──");
{
	const { sherpa } = fakeSherpa(0);
	const transcribe = createSensevoiceTranscriber({ ...config(), shortUtteranceSeconds: undefined }, sherpa);
	check("缺阈值时 0.9s 仍走直推", transcribe(wav(0.9), "zh").mode, "direct");
}

report();
