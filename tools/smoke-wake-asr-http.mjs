#!/usr/bin/env node
/**
 * V2.4.3 真机 HTTP 回归：短音频不再被宿主 Silero VAD 二次切句吞掉。
 *
 *     node tools/smoke-wake-asr-http.mjs
 *
 * ## 为什么这份冒烟不能省
 *
 * V2.4.2 的所有验证都绕过了真正的断点：
 *   - `cdp-wake-probe` 用 `__xfvDebug.feed(text)` **注入文本**到 handleFinal；
 *   - `smoke-local-asr-http` 喂 **1 秒静音 WAV**，只断言「不报错 + via=local」。
 * 两者都不会发现：宿主 worker 对「小凤」这种 0.5–0.9s 短片段用 Silero VAD
 * 二次切句 → 一个 segment 都不吐 → `decode()` 零次 → 返回 `text:""` →
 * 客户端 `onFinal` 不触发 → 用户喊破喉咙没反应。
 *
 * 这份冒烟喂**与真实唤醒片段同形状**的短音频（0.6s 类语音 + 0.3s 尾静音），
 * 直接断言后端真的跑了 decode：`mode === "direct"`、`segments >= 1`、
 * `text !== ""`、推理耗时明显大于 VAD 空转。同时用长音频确认 VAD 切句路径
 * 仍在（不能为了修唤醒把整句识别一起改坏）。
 *
 * 需要 DSH 正在运行；token 从 tools/_dsh-serve.json 取（勿回显）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const state = JSON.parse(readFileSync(join(HERE, "_dsh-serve.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const base = `http://127.0.0.1:${state.port}`;
const prefix = "/plugins/dsh-voice-assistant/api";

const login = await fetch(`${base}/?token=${state.token}`, { redirect: "manual" });
const cookie = String(login.headers.get("set-cookie") ?? "").split(";")[0];
if (login.status !== 303 || cookie === "") throw new Error(`login failed: ${login.status}`);
const headers = { cookie };

const get = async (path) => {
	const response = await fetch(`${base}${prefix}${path}`, { headers });
	if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${await response.text()}`);
	return response.json();
};
const post = async (path, body) => {
	const response = await fetch(`${base}${prefix}${path}`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!response.ok) throw new Error(`POST ${path}: ${response.status} ${await response.text()}`);
	return response.json();
};

/**
 * 造一段「类语音」PCM16 WAV：基频 + 共振峰 + 音节包络 + 轻噪声。
 * 目的不是让模型听懂，而是给 Silero VAD / SenseVoice 一段有语音结构的信号，
 * 好把「VAD 零段导致空文本」这个链路 bug 暴露出来。
 * @param speechMs - 有声部分时长。
 * @param tailMs - 尾部静音时长。
 */
function speechWav(speechMs, tailMs) {
	const sr = 16000;
	const speechFrames = Math.round((speechMs / 1000) * sr);
	const tailFrames = Math.round((tailMs / 1000) * sr);
	const total = speechFrames + tailFrames;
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
		const sample = Math.max(-1, Math.min(1, value * envelope * 0.28));
		buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
	}
	return buffer;
}

/**
 * 造「非语音」PCM16 WAV（V2.4.6 纵深门控的负样本）。
 *
 * 关键在 `am` / `low`：它们的**能量包络动态范围**跟真语音一样大，客户端
 * V2.4.6 第一版按 envRange 判 `no-speech` 会放行，正是「还是有噪音幻觉」
 * 漏过来的那类。后端必须用帧级 r1 标准差把它们挡在 decode 之前。
 */
function noiseWav(kind, seconds) {
	const sr = 16000;
	const total = Math.round(sr * seconds);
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
	let seed = 777;
	const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
	let y = 0;
	for (let i = 0; i < total; i += 1) {
		const t = i / sr;
		let v = 0;
		if (kind === "white") v = 0.06 * rand();
		else if (kind === "am") v = 0.06 * (0.25 + 0.75 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t))) * rand();
		else if (kind === "low") { y = y * 0.94 + rand() * 0.06; v = 0.96 * y; }
		else if (kind === "sine") v = 0.06 * Math.sin(2 * Math.PI * 440 * t);
		buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2);
	}
	return buffer;
}

const failures = [];
const check = (name, ok, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${detail}`}`);
	if (!ok) failures.push(name);
};

const health = await get("/health");
check("health 版本与 package.json 一致", health.version === pkg.version, `${health.version} / ${pkg.version}`);
check("routing 无 problems", (health.routing?.problems ?? []).length === 0, JSON.stringify(health.routing?.problems ?? []));

const status = await get("/asr/status");
check("内置 SenseVoice 可用", status.sensevoice?.available === true, JSON.stringify(status.sensevoice));

// ① 真实唤醒片段形状：0.6s 语音 + 0.3s 尾静音 = 0.9s（远小于 3s 阈值）。
const shortWav = speechWav(600, 300).toString("base64");
const shortOut = await post("/asr/local", { engine: "sensevoice", audioBase64: shortWav, language: "zh" });
console.log("  短音频响应:", JSON.stringify(shortOut));
check("短音频走直推 decode（mode=direct）", shortOut.mode === "direct", JSON.stringify(shortOut));
check("短音频真的跑过 decode（segments>=1）", Number(shortOut.segments) >= 1, String(shortOut.segments));
check("短音频不再静默返回空文本", typeof shortOut.text === "string" && shortOut.text !== "", JSON.stringify(shortOut.text));
check("推理耗时远大于 VAD 空转（>10ms）", Number(shortOut.inferenceSeconds) > 0.01, String(shortOut.inferenceSeconds));

// ② 长音频仍保留 Silero VAD 切句（不能为修唤醒把整句识别改坏）。
const longWav = speechWav(3200, 800).toString("base64");
const longOut = await post("/asr/local", { engine: "sensevoice", audioBase64: longWav, language: "zh" });
console.log("  长音频响应:", JSON.stringify(longOut));
check("长音频走 VAD 切句（mode=vad 或 fallback）", longOut.mode === "vad" || longOut.mode === "fallback", JSON.stringify(longOut));
check("长音频 ok=true", longOut.ok === true, JSON.stringify(longOut));

// ③ V2.4.6：静音 / 各类噪声都必须在 decode 之前被后端门控拦下。
// 旧断言写的是「静音走 direct 不报错」（V2.4.3 时代语义），现在正好反过来：
// 静音恰恰不该跑 decode —— SenseVoice 在纯静音上会幻觉出「没。」。
// 起伏型噪声（am / low）是客户端 envRange 闸漏过来、用户实测仍幻觉的那类。
const noiseCases = [
	["静音", "silence", 1.0],
	["白噪声", "white", 1.0],
	["调幅噪声 3Hz", "am", 1.0],
	["低通风声", "low", 1.0],
	["正弦 440Hz", "sine", 1.0],
];
for (const [label, kind, seconds] of noiseCases) {
	const wav = kind === "silence" ? Buffer.alloc(44 + 16000 * seconds * 2) : noiseWav(kind, seconds);
	if (kind === "silence") {
		wav.write("RIFF", 0, "ascii");
		wav.writeUInt32LE(36 + 16000 * seconds * 2, 4);
		wav.write("WAVE", 8, "ascii");
		wav.write("fmt ", 12, "ascii");
		wav.writeUInt32LE(16, 16);
		wav.writeUInt16LE(1, 20);
		wav.writeUInt16LE(1, 22);
		wav.writeUInt32LE(16000, 24);
		wav.writeUInt32LE(32000, 28);
		wav.writeUInt16LE(2, 32);
		wav.writeUInt16LE(16, 34);
		wav.write("data", 36, "ascii");
		wav.writeUInt32LE(16000 * seconds * 2, 40);
	}
	const out = await post("/asr/local", { engine: "sensevoice", audioBase64: wav.toString("base64"), language: "zh" });
	check(`${label} 被门控拦下（mode=silence-gate）`, out.mode === "silence-gate", JSON.stringify(out));
	check(`${label} 不产生转录文本`, out.text === "", JSON.stringify(out.text));
	check(`${label} 没有跑 decode（segments=0）`, Number(out.segments) === 0, String(out.segments));
	check(`${label} 带 gate 诊断`, typeof out.gate?.reason === "string", JSON.stringify(out.gate));
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：${failures.join(" / ")}`);
	process.exit(1);
}
console.log("\nV2.4.3 短音频识别链路 + V2.4.6 后端静音门控冒烟通过");
