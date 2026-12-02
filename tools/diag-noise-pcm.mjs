#!/usr/bin/env node
/**
 * 诊断：抓真浏览器送到 /asr/local 的 PCM，量化它的语音门控特征。
 *
 * 背景：合成的 16k 噪声 r1Std ≤ 0.066，但真实链路（getUserMedia 的
 * noiseSuppression/AGC + MediaRecorder webm/opus + wav.js 重采样归一化）
 * 产出的音频特征会漂移。`cdp-noise-gate-probe` 发现起伏噪声没被
 * silence-gate 拦下、走 fallback decode 幻觉出「。」，就必须把真实
 * 样本的特征打出来，才能定出不会误杀唤醒词的阈值。
 *
 * 在页面里内联一份与 lib/asr/speech-gate.js 等价的特征计算，只回传
 * 数字（不回传几百 KB 的 base64），避免 CDP 传输大字符串。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
/** noise = 起伏白噪声（负样本）；speech = 注入类语音波形（正样本）。 */
const MODE = process.argv.includes("--speech") ? "speech" : "noise";
const PORT = MODE === "speech" ? 9350 : 9349; // 两种模式可并行跑
const STATE = "C:/Users/xqz19/WorkBuddy/DSH_dev/dsh-voice-assistant/tools/_dsh-serve.json";
const WAIT_MS = 18000;

const state = JSON.parse(readFileSync(STATE, "utf8"));
let url = state.url ?? `http://127.0.0.1:${state.port ?? 3080}/`;
if (!/token=/.test(url) && typeof state.token === "string" && state.token !== "") {
	url += `${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(state.token)}`;
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-noise-pcm-"));
const chrome = spawn(CHROME, [
	"--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
	"--disable-extensions", "--autoplay-policy=no-user-gesture-required",
	"--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
	`--user-data-dir=${profileDir}`, `--remote-debugging-port=${PORT}`, "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const inject = `
(function () {
	var MODE = ${JSON.stringify(MODE)};
	var cap = { count: 0, mode: MODE, analyses: [], injectErrors: [], wavBase64: null };
	globalThis.__noiseCap = cap;
	function analyze(b64) {
		var bin = atob(b64);
		var n = Math.floor((bin.length - 44) / 2);
		var x = new Float32Array(n);
		var total = 0;
		for (var i = 0; i < n; i += 1) {
			var lo = bin.charCodeAt(44 + i * 2), hi = bin.charCodeAt(45 + i * 2);
			var v = lo | (hi << 8); if (v & 0x8000) v -= 0x10000;
			x[i] = v / 32768; total += x[i] * x[i];
		}
		var rms = n > 0 ? Math.sqrt(total / n) : 0;
		var FRAME = 320, frames = [];
		for (var off = 0; off + FRAME <= n; off += FRAME) {
			var e = 0, c = 0;
			for (var j = off; j < off + FRAME - 1; j += 1) { e += x[j] * x[j]; c += x[j] * x[j + 1]; }
			e += x[off + FRAME - 1] * x[off + FRAME - 1];
			frames.push({ rms: Math.sqrt(e / FRAME), r1: e > 1e-12 ? c / e : 0 });
		}
		var maxRms = 0, r1Mean = 0;
		for (var k = 0; k < frames.length; k += 1) { if (frames[k].rms > maxRms) maxRms = frames[k].rms; r1Mean += frames[k].r1; }
		if (frames.length) r1Mean /= frames.length;
		var r1Var = 0;
		for (var k = 0; k < frames.length; k += 1) r1Var += Math.pow(frames[k].r1 - r1Mean, 2);
		var r1Std = frames.length ? Math.sqrt(r1Var / frames.length) : 0;
		var voiced = 0, active = 0, activeR1 = [], weighted = 0, weightSum = 0;
		for (var k = 0; k < frames.length; k += 1) {
			weighted += frames[k].r1 * frames[k].rms;
			weightSum += frames[k].rms;
			if (frames[k].rms > maxRms * 0.15) {
				active += 1; activeR1.push(frames[k].r1);
				if (frames[k].r1 > 0.7) voiced += 1;
			}
		}
		var aMean = activeR1.length ? activeR1.reduce(function (a, b) { return a + b; }, 0) / activeR1.length : 0;
		var aVar = activeR1.length ? activeR1.reduce(function (a, b) { return a + Math.pow(b - aMean, 2); }, 0) / activeR1.length : 0;
		return {
			seconds: Number((n / 16000).toFixed(2)),
			bytes: bin.length,
			rms: Number(rms.toFixed(6)),
			maxRms: Number(maxRms.toFixed(6)),
			frames: frames.length,
			r1Mean: Number(r1Mean.toFixed(3)),
			r1Std: Number(r1Std.toFixed(4)),
			voicedRatio: Number((voiced / Math.max(1, frames.length)).toFixed(3)),
			active: active,
			activeR1Mean: Number(aMean.toFixed(3)),
			activeR1Std: Number(Math.sqrt(aVar).toFixed(4)),
			activeVoicedRatio: Number((voiced / Math.max(1, active)).toFixed(3)),
			energyWeightedR1: Number((weighted / Math.max(1e-9, weightSum)).toFixed(3))
		};
	}
	var origFetch = globalThis.fetch;
	if (typeof origFetch === 'function') {
		globalThis.fetch = function () {
			var u = String((arguments[0] && arguments[0].url) || arguments[0] || '');
			if (u.indexOf('/asr/local') >= 0 && arguments[1] && typeof arguments[1].body === 'string') {
				try {
					var body = JSON.parse(arguments[1].body);
					if (body.audioBase64) { cap.count += 1; cap.analyses.push(analyze(body.audioBase64)); if (!cap.wavBase64) cap.wavBase64 = body.audioBase64; }
				} catch (e) { cap.injectErrors.push(String(e)); }
			}
			return origFetch.apply(this, arguments);
		};
	}
	var proto = globalThis.AnalyserNode && globalThis.AnalyserNode.prototype;
	if (proto && typeof proto.getFloatTimeDomainData === 'function') {
		var orig = proto.getFloatTimeDomainData;
		var tick = 0;
		proto.getFloatTimeDomainData = function (arr) {
			try { orig.call(this, arr); } catch (e) {}
			try {
				if (!arr || !arr.length) return;
				tick += 1;
				if (MODE === 'speech') {
					// 类语音正样本：基频谐波 + 音节包络 + 轻噪声（48 kHz 时域）。
					var sr = 48000;
					for (var i = 0; i < arr.length; i += 1) {
						var t = (tick * arr.length + i) / sr;
						var local = (t % 0.3) / 0.3;
						var env = Math.max(0, Math.min(1, local * 12)) * Math.max(0, Math.min(1, (1 - local) * 5));
						var f0 = 180 + 14 * Math.sin(2 * Math.PI * 3 * t);
						var v = 0;
						for (var h = 1; h <= 8; h += 1) v += (1 / h) * Math.sin(2 * Math.PI * f0 * h * t);
						v += 0.7 * Math.sin(2 * Math.PI * 700 * t) * Math.exp(-2 * local);
						v += 0.3 * (Math.random() * 2 - 1);
						arr[i] = Math.max(-1, Math.min(1, v * env * 0.28));
					}
				} else {
					var t2 = tick * 0.05;
					var env2 = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t2));
					var amp = 0.05 * env2;
					for (var j = 0; j < arr.length; j += 1) arr[j] = amp * (Math.random() * 2 - 1);
				}
			} catch (e) {}
		};
	}
})();
`;

async function target() {
	for (let attempt = 0; attempt < 60; attempt += 1) {
		try {
			const r = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
			const page = (await r.json()).find((item) => item.type === "page");
			if (page !== undefined) return page;
		} catch { /* not ready */ }
		await sleep(200);
	}
	throw new Error("Chrome 调试端口未就绪");
}

const page = await target();
const socket = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
let nextId = 1;
function send(method, params = {}) {
	const id = nextId;
	nextId += 1;
	socket.send(JSON.stringify({ id, method, params }));
	return new Promise((resolve) => pending.set(id, resolve));
}
socket.addEventListener("message", (event) => {
	const message = JSON.parse(event.data);
	if (message.id !== undefined) { pending.get(message.id)?.(message.result ?? message.error); pending.delete(message.id); }
});
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
async function evaluate(expression) {
	const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
	if (r?.exceptionDetails !== undefined) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
	const v = r?.result?.value;
	if (typeof v !== "string") return v;
	try { return JSON.parse(v); } catch { return v; }
}

try {
	await send("Runtime.enable");
	await send("Page.enable");
	await send("Page.addScriptToEvaluateOnNewDocument", { source: inject });
	await send("Page.navigate", { url });
	let ready = false;
	for (let i = 0; i < 60; i += 1) {
		ready = await evaluate(`typeof globalThis.__xfvDebug !== 'undefined' && typeof __xfvDebug.wakeInfo === 'function'`).catch(() => false);
		if (ready === true) break;
		await sleep(500);
	}
	console.log("hook ready =", ready);
	await sleep(6000);
	await evaluate(`__xfvDebug.wake(); true`);
	await sleep(1000);
	await sleep(WAIT_MS);
	const cap = await evaluate(`JSON.stringify(globalThis.__noiseCap || {})`);
	console.log("\n=== 真实 /asr/local PCM 特征 ===");
	console.log(JSON.stringify({ ...cap, wavBase64: cap?.wavBase64 ? `<${cap.wavBase64.length} chars>` : null }, null, 2));
	if (cap?.wavBase64) {
		const out = `C:/Users/xqz19/AppData/Local/Temp/dsh-real-${MODE}.wav`;
		writeFileSync(out, Buffer.from(cap.wavBase64, "base64"));
		console.log(`真实 WAV 已保存: ${out}`);
	}
} catch (error) {
	console.error("诊断异常:", String(error?.message ?? error));
} finally {
	socket.close();
	chrome.kill();
	try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
