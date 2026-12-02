/**
 * 诊断：内置 SenseVoice 前端的 Silero VAD 会不会把「短唤醒词片段」整段吞掉。
 *
 * 背景：浏览器侧 VAD 已经把「小凤」切成一个 0.4–0.6 秒的 webm 片段，
 * 转成 PCM16 WAV 后 POST 给 /asr/local。但宿主 worker 又用 Silero VAD
 * **再切一次句**（minSpeechDuration 0.25 / minSilenceDuration 0.5），
 * drian() 只在 VAD 吐出 segment 时才 recognize.decode()。
 * 若短片段尾部静音不足 0.5s，segment 永不闭合 → texts 为空 → 返回空文本
 * → 客户端 onFinal 不触发 → 用户喊「小凤」完全没反应。
 *
 * 本脚本直接加载 vendor 的 sherpa-onnx-node，用与 worker.js 完全相同的
 * 参数复现 transcriber，对同一段音频对比：
 *   ① 走 VAD 切句（现行 worker 行为）
 *   ② 绕过 VAD，整段直接 createStream + decode
 * 并打印 detector 到底吐了几个 segment、每个多长。
 *
 * 音频用「类语音」合成信号（基频 + 共振峰 + 音节包络 + 轻噪声），
 * 让 Silero VAD 有东西可判；重点看**时长**对出段的影响，而非识别准确率。
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const VENDOR = join(ROOT, "vendor", "node_modules");
const DATA = join(ROOT, ".data", "asr", "sensevoice", "models");
const require = createRequire(join(VENDOR, "__noop__.cjs"));
const sherpa = require("sherpa-onnx-node");

const paths = {
	model: join(DATA, "sensevoice-onnx", "model.int8.onnx"),
	tokens: join(DATA, "sensevoice-onnx", "tokens.txt"),
	vad: join(DATA, "silero", "silero_vad.onnx"),
};

const nativeConfig = {
	featConfig: { sampleRate: 16000, featureDim: 80 },
	modelConfig: {
		senseVoice: { model: paths.model, language: "auto", useInverseTextNormalization: 1 },
		tokens: paths.tokens,
		numThreads: 2,
		provider: "cpu",
		debug: 0,
	},
};

/** 与 worker.js 完全相同的 VAD 参数。 */
function makeVad(overrides = {}) {
	return new sherpa.Vad(
		{
			sileroVad: {
				model: paths.vad,
				threshold: overrides.threshold ?? 0.5,
				minSilenceDuration: overrides.minSilenceDuration ?? 0.5,
				minSpeechDuration: overrides.minSpeechDuration ?? 0.25,
				maxSpeechDuration: overrides.segmentSeconds ?? 30,
				windowSize: 512,
			},
			sampleRate: 16000,
			numThreads: 2,
			provider: "cpu",
			debug: 0,
		},
		(overrides.segmentSeconds ?? 30) + (overrides.minSilenceDuration ?? 0.5) + 1,
	);
}

/**
 * 造一段「类语音」PCM： syllable 包络 × (基频谐波 + 两个共振峰 + 轻噪声)。
 * 让 Silero VAD 把它当人声；够用即可，不追求可懂。
 * @param speechMs - 有声部分时长。
 * @param tailMs - 尾部静音时长。
 */
function makeSpeech(speechMs, tailMs) {
	const sr = 16000;
	const speechFrames = Math.round((speechMs / 1000) * sr);
	const tailFrames = Math.round((tailMs / 1000) * sr);
	const total = speechFrames + tailFrames;
	const out = new Float32Array(total);
	let seed = 12345;
	const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
	// 两个音节（「小」「凤」），各约一半，中间短间隙。
	const half = Math.floor(speechFrames / 2);
	for (let i = 0; i < speechFrames; i += 1) {
		const t = i / sr;
		const syl = i < half ? 0 : 1;
		const local = (i - syl * half) / Math.max(1, half);
		// 音节包络：起音快、收尾慢，中间留 15ms 间隙。
		const env = Math.max(0, Math.min(1, local * 12)) * Math.max(0, Math.min(1, (1 - local) * 5));
		const f0 = 170 + syl * 25 + 12 * Math.sin(2 * Math.PI * 3 * t);
		let v = 0;
		for (let h = 1; h <= 8; h += 1) v += (1 / h) * Math.sin(2 * Math.PI * f0 * h * t);
		// 共振峰：用带通近似（几个固定频率的正弦），模拟 /x/ /iao/ /f/ /eng/。
		v += 0.7 * Math.sin(2 * Math.PI * (syl === 0 ? 700 : 500) * t) * Math.exp(-2 * local);
		v += 0.5 * Math.sin(2 * Math.PI * (syl === 0 ? 1200 : 1800) * t) * Math.exp(-3 * local);
		v += 0.3 * rand();
		out[i] = Math.max(-1, Math.min(1, v * env * 0.28));
	}
	return out;
}

const recognizer = new sherpa.OfflineRecognizer(nativeConfig);

function runWithVad(samples, overrides) {
	const detector = makeVad(overrides);
	detector.reset();
	const segments = [];
	const started = performance.now();
	for (let offset = 0; offset < samples.length; offset += 512) {
		detector.acceptWaveform(samples.subarray(offset, offset + 512));
		while (!detector.isEmpty()) {
			const segment = detector.front(false);
			segments.push({ start: segment.start, frames: segment.samples.length });
			detector.pop();
		}
	}
	detector.flush();
	while (!detector.isEmpty()) {
		const segment = detector.front(false);
		segments.push({ start: segment.start, frames: segment.samples.length, fromFlush: true });
		detector.pop();
	}
	// 真正 decode 计数：与 worker 的 drain() 同步做。
	let decoded = 0;
	const texts = [];
	const detector2 = makeVad(overrides);
	detector2.reset();
	const drain = () => {
		while (!detector2.isEmpty()) {
			const segment = detector2.front(false);
			const stream = recognizer.createStream();
			stream.acceptWaveform({ sampleRate: 16000, samples: segment.samples });
			recognizer.decode(stream);
			texts.push(recognizer.getResult(stream).text.trim());
			decoded += 1;
			detector2.pop();
		}
	};
	for (let offset = 0; offset < samples.length; offset += 512) {
		detector2.acceptWaveform(samples.subarray(offset, offset + 512));
		drain();
	}
	detector2.flush();
	drain();
	return { segments, decoded, texts, ms: Math.round(performance.now() - started) };
}

function runDirect(samples) {
	const started = performance.now();
	const stream = recognizer.createStream();
	stream.acceptWaveform({ sampleRate: 16000, samples });
	recognizer.decode(stream);
	const text = recognizer.getResult(stream).text.trim();
	return { text, ms: Math.round(performance.now() - started) };
}

const cases = [
	["短唤醒词 0.5s + 0.3s 尾静音（浏览器 wake 档实际产出）", 500, 300],
	["短唤醒词 0.5s + 0.6s 尾静音", 500, 600],
	["短唤醒词 0.5s + 1.0s 尾静音", 500, 1000],
	["整句 2.0s + 0.6s 尾静音", 2000, 600],
	["整句 2.0s + 1.0s 尾静音", 2000, 1000],
];

console.log("=== 现行 worker 参数：threshold 0.5 / minSpeech 0.25 / minSilence 0.5 ===");
for (const [label, speechMs, tailMs] of cases) {
	const samples = makeSpeech(speechMs, tailMs);
	const vad = runWithVad(samples, {});
	const direct = runDirect(samples);
	console.log(`\n${label}  (总 ${((speechMs + tailMs) / 1000).toFixed(2)}s)`);
	console.log(`  VAD    : segments=${vad.segments.length} decoded=${vad.decoded} ms=${vad.ms} texts=${JSON.stringify(vad.texts)}`);
	console.log(`           ${JSON.stringify(vad.segments.slice(0, 6))}`);
	console.log(`  DIRECT : text=${JSON.stringify(direct.text)} ms=${direct.ms}`);
}

console.log("\n=== 放宽参数对照：minSilence 0.2 / minSpeech 0.1 ===");
for (const [label, speechMs, tailMs] of cases.slice(0, 3)) {
	const samples = makeSpeech(speechMs, tailMs);
	const vad = runWithVad(samples, { minSilenceDuration: 0.2, minSpeechDuration: 0.1 });
	console.log(`  ${label}: segments=${vad.segments.length} decoded=${vad.decoded} texts=${JSON.stringify(vad.texts)}`);
}
