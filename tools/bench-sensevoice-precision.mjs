#!/usr/bin/env node
/**
 * 基准：SenseVoice int8 与 fp32 的**冷启动**与**单段推理**耗时对比。
 *
 * ## 为什么必须实测
 *
 * 需求原话是「下载最准确最大的 sensevoice 本地模型来优化语音识别」。
 * 但"最准确最大"是一笔**交易**：fp32 权重 937MB（int8 是 239MB，3.9 倍），
 * 且每次冷启动都要把这份权重读进内存 + 建 graph。项目的铁律 18 说过
 * 「超时是天花板不是耗时」—— 同理，**模型精度不是免费午餐**：
 * 若 fp32 让冷启动从 1s 变成 30s，那么"更准"换来的是每次开机都要多等
 * 半分钟，用户感受是**更差**。
 *
 * 所以先量、再决定默认值。这个脚本就是那把尺子：同一段音频、同一套
 * worker 参数（`threads:2` / `provider:cpu`），分别用两个模型跑一遍，
 * 打印 ① 加载耗时 ② 推理耗时 ③ 进程常驻内存增量 ④ 两者文本是否一致。
 *
 * 用法：`node tools/bench-sensevoice-precision.mjs [音频文件]`
 *   不给音频时用脚本内合成的"类语音"信号（与 diag-sensevoice-vad.mjs 同款）。
 *
 *   只测一个模型（**推荐**，RSS 才干净）：
 *     `node tools/bench-sensevoice-precision.mjs --model=fp32`
 *   顺带打印**退出前**的峰值 RSS，用来估"这个子进程常驻要占多少内存"。
 *   同进程里先后建两个 recognizer 会互相污染 RSS（上一个权重还没被 GC 回收），
 *   所以要量内存务必分两次进程跑。
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const VENDOR = join(ROOT, "vendor", "node_modules");
const DATA = join(ROOT, ".data", "asr", "sensevoice", "models");
const require = createRequire(join(VENDOR, "__noop__.cjs"));
const sherpa = require("sherpa-onnx-node");

const MODELS = {
	int8: join(DATA, "sensevoice-onnx", "model.int8.onnx"),
	fp32: join(DATA, "sensevoice-onnx", "model.onnx"),
};
const TOKENS = join(DATA, "sensevoice-onnx", "tokens.txt");
const VAD = join(DATA, "silero", "silero_vad.onnx");

/** 合成一段 1.6s 的"类语音"（基频 + 共振峰 + 音节包络 + 轻噪声）。 */
function synthSpeech(seconds = 1.6, sampleRate = 16000) {
	const n = Math.floor(seconds * sampleRate);
	const out = new Float32Array(n);
	for (let i = 0; i < n; i += 1) {
		const t = i / sampleRate;
		// 音节包络：每秒约 4 个音节。
		const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
		// 基频 120Hz + 两个共振峰，模拟元音。
		const f0 = 120 + 20 * Math.sin(2 * Math.PI * 2 * t);
		const v = 0.5 * Math.sin(2 * Math.PI * f0 * t)
			+ 0.3 * Math.sin(2 * Math.PI * 700 * t)
			+ 0.15 * Math.sin(2 * Math.PI * 1200 * t);
		out[i] = env * v * 0.3 + (Math.random() - 0.5) * 0.01;
	}
	return out;
}

/** 读 WAV（仅 PCM16 单声道 16k），与 worker 同口径。 */
function readWav(path) {
	const buf = readFileSync(path);
	// 找 data chunk。
	let off = 12;
	while (off + 8 <= buf.length) {
		const id = buf.toString("ascii", off, off + 4);
		const size = buf.readUInt32LE(off + 4);
		if (id === "data") {
			const samples = new Float32Array(Math.floor(size / 2));
			for (let i = 0; i < samples.length; i += 1) {
				samples[i] = buf.readInt16LE(off + 8 + i * 2) / 32768;
			}
			return samples;
		}
		off += 8 + size + (size % 2);
	}
	throw new Error("WAV 里没找到 data chunk");
}

function buildRecognizer(modelPath) {
	return new sherpa.OfflineRecognizer({
		featConfig: { sampleRate: 16000, featureDim: 80 },
		modelConfig: {
			senseVoice: { model: modelPath, language: "auto", useInverseTextNormalization: 1 },
			tokens: TOKENS,
			numThreads: 2,
			provider: "cpu",
			debug: 0,
		},
	});
}

function rssMb() {
	return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

const wavArg = process.argv.find((arg) => !arg.startsWith("--") && arg !== process.argv[0] && arg !== process.argv[1]);
const onlyArg = process.argv.find((arg) => arg.startsWith("--model="));
const only = onlyArg ? onlyArg.slice("--model=".length) : null;
if (only !== null && !Object.hasOwn(MODELS, only)) {
	console.error(`--model= 只认 ${Object.keys(MODELS).join(" / ")}，收到「${only}」`);
	process.exit(1);
}
const samples = wavArg ? readWav(wavArg) : synthSpeech();
const audioLabel = wavArg ? `${wavArg}（${(samples.length / 16000).toFixed(2)}s）` : `合成类语音（${(samples.length / 16000).toFixed(2)}s）`;

console.log(`音频：${audioLabel}\n`);
console.log("模型        加载(ms)   推理(ms)   常驻RSS增量(MB)   文本");
console.log("─".repeat(78));

const results = {};
const entries = only === null ? Object.entries(MODELS) : [[only, MODELS[only]]];
for (const [name, modelPath] of entries) {
	let sizeMb = 0;
	try {
		sizeMb = Math.round(readFileSync(modelPath).length / 1024 / 1024);
	} catch {
		console.log(`${name.padEnd(10)} 跳过：文件不存在（${modelPath}）`);
		continue;
	}
	const before = rssMb();
	const t0 = process.hrtime.bigint();
	const recognizer = buildRecognizer(modelPath);
	const t1 = process.hrtime.bigint();
	const loadMs = Number(t1 - t0) / 1e6;

	// 先跑一次热身（首次 decode 常含一次性的缓存/内存分配）。
	const warm = recognizer.createStream();
	warm.acceptWaveform({ sampleRate: 16000, samples });
	recognizer.decode(warm);

	const t2 = process.hrtime.bigint();
	const stream = recognizer.createStream();
	stream.acceptWaveform({ sampleRate: 16000, samples });
	recognizer.decode(stream);
	const t3 = process.hrtime.bigint();
	const inferMs = Number(t3 - t2) / 1e6;
	const text = String(stream.result?.text ?? "").trim();
	const delta = rssMb() - before;

	results[name] = { loadMs, inferMs, text, sizeMb, rssPeakMb: rssMb() };
	console.log(
		`${name.padEnd(10)} ${loadMs.toFixed(0).padStart(7)}   ${inferMs.toFixed(0).padStart(8)}   ${String(delta).padStart(12)}     ${JSON.stringify(text)}`,
	);
	if (only !== null) {
		console.log(`\n（单模型模式）加载完权重后进程 RSS：${results[name].rssPeakMb}MB。`);
		console.log("这就是 ASR 子进程的常驻代价 —— 宿主只在识别时才起它，闲置时不在内存里。");
	}
}

console.log("");
if (results.int8 && results.fp32) {
	const loadX = results.fp32.loadMs / Math.max(1, results.int8.loadMs);
	const inferX = results.fp32.inferMs / Math.max(1, results.int8.inferMs);
	console.log(`权重体积：fp32 ${results.fp32.sizeMb}MB / int8 ${results.int8.sizeMb}MB = ${(results.fp32.sizeMb / results.int8.sizeMb).toFixed(2)}×`);
	console.log(`冷启动：  fp32 / int8 = ${loadX.toFixed(2)}×`);
	console.log(`单段推理：fp32 / int8 = ${inferX.toFixed(2)}×`);
	console.log(`文本是否一致：${results.int8.text === results.fp32.text ? "是" : `否（int8=${JSON.stringify(results.int8.text)} fp32=${JSON.stringify(results.fp32.text)}）`}`);
	console.log("");
	console.log("判读：合成音频只测**代价**，不能判**准确率**（它的「语义」是假的）。");
	console.log("准确率要拿真机录音对比，见 README 的验收步骤。");
} else {
	console.log("两个模型没都在，无法对比。fp32 缺失时先跑 tools/setup-asr.mjs 或手工下载。");
}
