/**
 * V2.4.6 纵深防御回归：后端 decode 前的「语音有效性」门控。
 *
 * 上一版只在客户端 `HttpAsrEngine` 按 RMS 动态范围判 `no-speech`，挡不住
 * **起伏型噪声**（调幅白噪声 / 低通风声的包络动态范围跟真语音一样大），
 * 用户反馈「还是有噪音幻觉」。这份测试钉住两件事：
 *   ① 静音 / 白噪 / 调幅噪 / 正弦 / 低通风声 / 键盘瞬态一律不跑 decode；
 *   ② 短唤醒词、整句必须放行（门控绝不能把 V2.4.3 修好的唤醒链路吞回去）。
 *
 * 判据是帧级 lag-1 自相关的标准差 `r1Std`（见 lib/asr/speech-gate.js）。
 * 不加载 native：sherpa 由参数注入，decode 次数可数。
 */
import {
	SPEECH_GATE_DEFAULTS,
	analyzeSpeechLikelihood,
	hasMeaningfulText,
	samplesFromPcm16Wav,
} from "../lib/asr/speech-gate.js";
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

const SR = 16000;
const randFactory = (seed) => {
	let s = seed;
	return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
};
const silence = (sec) => new Float32Array(Math.round(sec * SR));
const white = (sec, amp = 0.06) => {
	const r = randFactory(11), n = Math.round(sec * SR), o = new Float32Array(n);
	for (let i = 0; i < n; i += 1) o[i] = amp * r();
	return o;
};
/** 起伏型噪声：客户端 envRange 闸挡不住的就是它。 */
const amNoise = (sec, modHz = 3, amp = 0.06) => {
	const r = randFactory(22), n = Math.round(sec * SR), o = new Float32Array(n);
	for (let i = 0; i < n; i += 1) {
		const env = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(2 * Math.PI * modHz * (i / SR)));
		o[i] = amp * env * r();
	}
	return o;
};
const sine = (sec, hz = 440, amp = 0.06) => {
	const n = Math.round(sec * SR), o = new Float32Array(n);
	for (let i = 0; i < n; i += 1) o[i] = amp * Math.sin(2 * Math.PI * hz * (i / SR));
	return o;
};
/** 低通风声（空调/风噪）：能量集中在低频，容易被误当成「有声音」。 */
const lowNoise = (sec, amp = 0.08) => {
	const r = randFactory(44), n = Math.round(sec * SR), o = new Float32Array(n);
	let y = 0;
	for (let i = 0; i < n; i += 1) { y = y * 0.94 + r() * 0.06; o[i] = amp * 12 * y; }
	return o;
};
const clicks = (sec) => {
	const r = randFactory(33), n = Math.round(sec * SR), o = new Float32Array(n);
	const period = Math.round(0.16 * SR);
	for (let i = 0; i < n; i += 1) {
		const k = i % period;
		if (k < 160) o[i] = 0.25 * Math.exp(-k / 40) * r();
	}
	return o;
};
/** 类语音：与 tools/smoke-wake-asr-http.mjs 同款（真链路正样本）。 */
const speech = (speechMs, tailMs) => {
	const sf = Math.round((speechMs / 1000) * SR);
	const out = new Float32Array(sf + Math.round((tailMs / 1000) * SR));
	const rand = randFactory(12345);
	const half = Math.floor(sf / 2);
	for (let i = 0; i < sf; i += 1) {
		const t = i / SR;
		const syl = i < half ? 0 : 1;
		const local = (i - syl * half) / Math.max(1, half);
		const env = Math.max(0, Math.min(1, local * 12)) * Math.max(0, Math.min(1, (1 - local) * 5));
		const f0 = 170 + syl * 25 + 12 * Math.sin(2 * Math.PI * 3 * t);
		let v = 0;
		for (let h = 1; h <= 8; h += 1) v += (1 / h) * Math.sin(2 * Math.PI * f0 * h * t);
		v += 0.7 * Math.sin(2 * Math.PI * (syl === 0 ? 700 : 500) * t) * Math.exp(-2 * local);
		v += 0.5 * Math.sin(2 * Math.PI * (syl === 0 ? 1200 : 1800) * t) * Math.exp(-3 * local);
		v += 0.3 * rand();
		out[i] = Math.max(-1, Math.min(1, v * env * 0.28));
	}
	return out;
};

/** Float32 → canonical 16 kHz 单声道 PCM16 WAV。 */
function wav(samples) {
	const b = Buffer.alloc(44 + samples.length * 2);
	b.write("RIFF", 0, "ascii");
	b.writeUInt32LE(36 + samples.length * 2, 4);
	b.write("WAVE", 8, "ascii");
	b.write("fmt ", 12, "ascii");
	b.writeUInt32LE(16, 16);
	b.writeUInt16LE(1, 20);
	b.writeUInt16LE(1, 22);
	b.writeUInt32LE(SR, 24);
	b.writeUInt32LE(SR * 2, 28);
	b.writeUInt16LE(2, 32);
	b.writeUInt16LE(16, 34);
	b.write("data", 36, "ascii");
	b.writeUInt32LE(samples.length * 2, 40);
	for (let i = 0; i < samples.length; i += 1) {
		b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
	}
	return b;
}

console.log("── 纯函数：噪声与语音的分离度 ──");
const rejects = [
	["静音 0.9s", silence(0.9), "silence"],
	["白噪声 0.9s", white(0.9), "no-speech"],
	["调幅噪声 2Hz 0.9s", amNoise(0.9, 2), "no-speech"],
	["调幅噪声 5Hz 0.9s", amNoise(0.9, 5), "no-speech"],
	["正弦 440Hz 0.9s", sine(0.9, 440), "no-speech"],
	["正弦 220Hz 2.6s", sine(2.6, 220), "no-speech"],
	["低通风声 2.6s", lowNoise(2.6), "no-speech"],
	["键盘瞬态 2.6s", clicks(2.6), "no-speech"],
];
for (const [label, x, reason] of rejects) {
	const a = analyzeSpeechLikelihood(x);
	check(`${label} → 拒绝 (${reason})`, [a.speech, a.reason], [false, reason]);
}
const passes = [
	["短唤醒词 0.5s+0.3s", speech(500, 300)],
	["短唤醒词 0.5s+0.6s", speech(500, 600)],
	["极短唤醒词 0.4s+0.2s", speech(400, 200)],
	["整句 2.0s+0.6s", speech(2000, 600)],
];
for (const [label, x] of passes) {
	const a = analyzeSpeechLikelihood(x);
	check(`${label} → 放行`, [a.speech, a.reason], [true, "speech"]);
}

console.log("── 判据自证：r1Std 真的在起作用（负向对照内置）──");
{
	const x = amNoise(0.9, 3);
	const normal = analyzeSpeechLikelihood(x);
	const disabled = analyzeSpeechLikelihood(x, { minR1Std: 0 });
	check("默认阈值下起伏噪声被拒", normal.speech, false);
	check("minR1Std=0 时起伏噪声被放行（证明判据是 r1Std）", disabled.speech, true);
	check("语音侧 r1Std 显著高于噪声", normal.r1Std < 0.15 && analyzeSpeechLikelihood(speech(500, 300)).r1Std > 0.3, true);
}
{
	// 用「非静音的极短信号」：纯静音会先命中 silence 判据，测不到帧数分支。
	const a = analyzeSpeechLikelihood(white(0.05)); // 800 samples = 2 帧
	check("数据不足时放宽行（不误杀极短片段）", [a.speech, a.reason], [true, "too-short"]);
}
{
	check("默认阈值集中在导出常量", typeof SPEECH_GATE_DEFAULTS.minR1Std, "number");
	const known = Float32Array.from([0, 0.5, -0.5, 1, -1, 0.25]);
	const restored = Array.from(samplesFromPcm16Wav(wav(known))).slice(0, known.length);
	check("WAV 采样还原正确（非零值逐一钉住）", restored.map((v) => Number(v.toFixed(4))), [0, 0.5, -0.5, 1, -1, 0.25]);
}

console.log("── worker 集成：门控拦下时 decode 一次都不跑 ──");
function fakeSherpa(text = "小凤") {
	const state = { decodeCalls: 0, vadAccepts: 0 };
	class FakeVad {
		constructor() { this.queue = []; }
		reset() { this.queue = []; }
		acceptWaveform(chunk) { state.vadAccepts += 1; if (state.vadAccepts === 1) this.queue.push({ start: 0, samples: chunk }); }
		isEmpty() { return this.queue.length === 0; }
		front() { return this.queue[0]; }
		pop() { this.queue.shift(); }
		flush() {}
	}
	class FakeRecognizer {
		setConfig() {}
		createStream() { return { acceptWaveform() {} }; }
		decode() { state.decodeCalls += 1; }
		getResult() { return { text }; }
	}
	return { sherpa: { Vad: FakeVad, OfflineRecognizer: FakeRecognizer }, state };
}
const config = (extra = {}) => ({
	engine: "sensevoice",
	paths: { model: "fake.onnx", tokens: "fake.txt", vad: "fake-vad.onnx" },
	threads: 2,
	segmentSeconds: 30,
	shortUtteranceSeconds: 3,
	vadThreshold: 0.5,
	minSilenceSeconds: 0.5,
	minSpeechSeconds: 0.25,
	vadOnsetPaddingSeconds: 0.3,
	maxAudioBytes: 4 * 1024 * 1024,
	...extra,
});
const run = (samples, extra, decodedText = "小凤") => {
	const { sherpa, state } = fakeSherpa(decodedText);
	const out = createSensevoiceTranscriber(config(extra), sherpa)(wav(samples), "zh");
	return { out, state };
};

for (const [label, x] of [
	["静音", silence(0.9)],
	["白噪声", white(0.9)],
	["调幅噪声 3Hz", amNoise(0.9, 3)],
	["低通风声", lowNoise(0.9)],
	["正弦 440Hz", sine(0.9, 440)],
	["键盘瞬态", clicks(0.9)],
]) {
	const { out, state } = run(x);
	check(`${label} → mode=silence-gate`, out.mode, "silence-gate");
	check(`${label} → 空文本`, out.text, "");
	check(`${label} → decode 0 次`, state.decodeCalls, 0);
	check(`${label} → segments=0`, out.segments, 0);
	check(`${label} → gate 诊断齐全`, [typeof out.gate?.reason, typeof out.gate?.r1Std, typeof out.gate?.voicedRatio], ["string", "number", "number"]);
}

console.log("── worker 集成：真语音绝不误杀 ──");
{
	const { out, state } = run(speech(600, 300));
	check("短唤醒词仍走直推 decode", out.mode, "direct");
	check("短唤醒词 decode 1 次", state.decodeCalls, 1);
	check("短唤醒词文本非空", out.text, "小凤");
	check("短唤醒词不带 gate 字段", out.gate, undefined);
}
{
	const { out, state } = run(speech(3200, 800));
	check("长整句仍走 VAD 切句", out.mode, "vad");
	check("长整句 decode >= 1 次", state.decodeCalls >= 1, true);
}
{
	const { out } = run(silence(0.9), { speechGate: { enabled: false } });
	check("应急开关关闭门控后静音回到 direct（旋钮有效）", out.mode, "direct");
}
{
	const { out } = run(amNoise(0.9, 3), { speechGate: { enabled: false } });
	check("应急开关关闭门控后起伏噪声回到 direct", out.mode, "direct");
}

console.log("── 文本闸：幻觉文本与有效指令 ──");
for (const t of ["。", "嗯。", "我。", "没。", "呃。", "", "  ", "…", "、", "！"]) {
	check(`幻觉「${t}」被拒`, hasMeaningfulText(t), false);
}
/**
 * V2.4.7：英文幻觉家族。
 *
 * 真机探针喂 fake device 蜂鸣时 SenseVoice 幻觉出 **「The.」** ——
 * 归一化 3 字母，旧的「实义字符 >= 2」判据直接放行，于是
 * `cdp-wake-chain-probe.mjs` 的「非语音片段不产生幻觉转录」如实变红。
 * 修法是补一条「不含汉字时至少 LATIN_MIN_CHARS 个字符」。
 *
 * 代价是**显式接受**的：本产品是中文语音助手，正常指令必带汉字；
 * 而短数字答案（"1"、"2"）在 V2.4.6 就已被 `minChars >= 2` 拒掉，
 * 这条规则没有引入新的能力损失。
 */
for (const t of ["The.", "you", "yes", "no", "OK", "oh", "uh", "and"]) {
	check(`英文幻觉「${t}」被拒（V2.4.7）`, hasMeaningfulText(t), false);
}
for (const t of ["小凤", "打开D盘", "帮我写一份报告", "你好", "把 D 盘的文件整理一下", "Thank you very much"]) {
	check(`有效「${t}」放行`, hasMeaningfulText(t), true);
}
check("最小字符数可配置", [hasMeaningfulText("小凤", 3), hasMeaningfulText("小凤", 2)], [false, true]);
check("不含汉字的长度阈值可配置",
	[hasMeaningfulText("The.", 2, 3), hasMeaningfulText("The.", 2, 4)],
	[true, false]);

console.log("── worker 集成：文本闸拦住信号闸漏过的真实链路噪声 ──");
for (const t of ["。", "嗯。", "我。", "没。"]) {
	const { out, state } = run(speech(600, 300), undefined, t);
	check(`decode 吐「${t}」→ 返回 silence-gate`, out.mode, "silence-gate");
	check(`decode 吐「${t}」→ 空文本`, out.text, "");
	check(`decode 吐「${t}」→ gate.reason=no-speech-text`, out.gate?.reason, "no-speech-text");
	check(`decode 吐「${t}」→ 如实记 segments=1`, out.segments, 1);
	check(`decode 吐「${t}」→ 确实跑过 decode`, state.decodeCalls, 1);
}
{
	const { out } = run(speech(600, 300), undefined, "小凤");
	check("有效文本不被文本闸误杀", [out.mode, out.text], ["direct", "小凤"]);
}
{
	// 应急开关必须同时关掉两层；否则「关闭门控」仍会吞掉单字结果。
	const { out } = run(speech(600, 300), { speechGate: { enabled: false } }, "。");
	check("应急开关关闭时文本闸也关闭", [out.mode, out.text], ["direct", "。"]);
}

report();
