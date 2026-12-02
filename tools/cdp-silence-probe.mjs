#!/usr/bin/env node
/**
 * V2.4.6 真浏览器回归：没有语音输入时，不许打 `/asr/local`。
 *
 *     node tools/cdp-silence-probe.mjs [url]
 *
 * ## 为什么必须开真浏览器
 *
 * `tests/vad-silence.test.mjs` 用假 analyser/recorder 驱动真实 `tick()`，
 * 能确定性钉住出站闸的判据，但证明不了**真页面里**这条链路真的没把
 * 音频送出去（换引擎、首帧探测、真实 MediaRecorder 都可能绕开单测）。
 *
 * 本探针在页面脚本执行前注入两个 hook：
 *   ① `fetch` 计数 `/asr/local` —— 真链路的"有没有转录"硬指标；
 *   ② `AnalyserNode.getFloatTimeDomainData` 恒定填 0.012 —— 模拟风扇/
 *      空调/假麦克风正弦波这类**稳态底噪**（不依赖假设备是否恰好被
 *      noiseSuppression 压掉，避免"什么都没发生"的假绿）。
 *
 * 稳态能量会让 VAD 起音却永不收尾，15s 后 `maxSegmentMs` 强切一段：
 *   - 修复前：这段纯噪声被送去识别，SenseVoice 幻觉出「没。」「我。」；
 *   - 修复后：出站闸判 `no-speech` 丢弃，`/asr/local` 调用数应为 0。
 *
 * 断言里必须同时看到 `asrLog` 有 `dropped/no-speech` 条目 —— 否则
 * 「0 次请求」可能只是麦克风根本没开、VAD 根本没跑（假绿）。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9347;
const STATE = "C:/Users/xqz19/WorkBuddy/DSH_dev/dsh-voice-assistant/tools/_dsh-serve.json";
const WAIT_MS = 18000; // > maxSegmentMs(15000)，保证强切至少发生一次

const argUrl = process.argv[2];
let url = typeof argUrl === "string" && /^https?:\/\//i.test(argUrl) ? argUrl : undefined;
if (url === undefined) {
	try {
		const state = JSON.parse(readFileSync(STATE, "utf8"));
		url = state.url ?? `http://127.0.0.1:${state.port ?? 3080}/`;
		if (!/token=/.test(url) && typeof state.token === "string" && state.token !== "") {
			url += `${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(state.token)}`;
		}
	} catch {
		// fall through
	}
}
if (url === undefined) {
	console.error("用法: node tools/cdp-silence-probe.mjs <url>（或从 _dsh-serve.json 读）");
	process.exit(2);
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-silence-"));
const chrome = spawn(
	CHROME,
	[
		"--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
		"--disable-extensions", "--autoplay-policy=no-user-gesture-required",
		"--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
		`--user-data-dir=${profileDir}`, `--remote-debugging-port=${PORT}`, "about:blank",
	],
	{ stdio: "ignore" },
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const inject = `
(function () {
	var stats = { injected: true, asrCalls: 0, urls: [] };
	globalThis.__silenceStats = stats;
	var origFetch = globalThis.fetch;
	if (typeof origFetch === 'function') {
		globalThis.fetch = function () {
			var u = String((arguments[0] && arguments[0].url) || arguments[0] || '');
			if (u.indexOf('/asr/local') >= 0) { stats.asrCalls += 1; stats.urls.push(u); }
			return origFetch.apply(this, arguments);
		};
	}
	var proto = globalThis.AnalyserNode && globalThis.AnalyserNode.prototype;
	if (proto && typeof proto.getFloatTimeDomainData === 'function') {
		var orig = proto.getFloatTimeDomainData;
		proto.getFloatTimeDomainData = function (arr) {
			try { orig.call(this, arr); } catch (e) {}
			try { if (arr && arr.fill) arr.fill(0.012); } catch (e) {}
		};
	}
})();
`;

async function target() {
	for (let attempt = 0; attempt < 60; attempt += 1) {
		try {
			const response = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
			const page = (await response.json()).find((item) => item.type === "page");
			if (page !== undefined) return page;
		} catch { /* 端口还没起 */ }
		await sleep(200);
	}
	throw new Error("Chrome 调试端口未就绪");
}

const page = await target();
const socket = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
const consoleErrors = [];
let nextId = 1;
function send(method, params = {}) {
	const id = nextId;
	nextId += 1;
	socket.send(JSON.stringify({ id, method, params }));
	return new Promise((resolve) => pending.set(id, resolve));
}
socket.addEventListener("message", (event) => {
	const message = JSON.parse(event.data);
	if (message.id !== undefined) {
		pending.get(message.id)?.(message.result ?? message.error);
		pending.delete(message.id);
		return;
	}
	if (message.method === "Runtime.exceptionThrown") {
		consoleErrors.push(String(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text));
	}
});
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));

async function evaluate(expression) {
	const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
	if (r?.exceptionDetails !== undefined) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
	const value = r?.result?.value;
	if (typeof value !== "string") return value;
	try { return JSON.parse(value); } catch { return value; }
}

const failures = [];
const check = (name, ok, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${detail}`}`);
	if (!ok) failures.push(name);
};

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
	check("调试钩子已挂载", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上（bundle 可能不是当前版本）");

	const injected = await evaluate(`globalThis.__silenceStats?.injected === true`);
	check("页面前置 hook 注入成功", injected === true, String(injected));

	await sleep(6000); // 等异步探测/换引擎跑完，避免首帧假象
	await evaluate(`__xfvDebug.wake(); true`);
	await sleep(1000);
	const info = await evaluate(`JSON.stringify(__xfvDebug.wakeInfo())`);
	check("待机时麦克风开着（排除假绿）", info?.engineWanted === true, JSON.stringify(info?.engineWanted));
	check("待机用唤醒短档 VAD", info?.profile?.hangover === 6, JSON.stringify(info?.profile));

	// 稳态底噪持续 18s：修复前这里会至少强切一次并打 /asr/local。
	await sleep(WAIT_MS);

	const stats = await evaluate(`JSON.stringify(globalThis.__silenceStats || {})`);
	const log = await evaluate(`JSON.stringify(__xfvDebug.asrLog())`);
	check("稳态底噪 18s：0 次 /asr/local（不转录）", stats?.asrCalls === 0, JSON.stringify(stats));
	check("VAD 确实切过段且被出站闸丢弃（排除假绿）", Array.isArray(log) && log.some((e) => e?.dropped === true && e?.reason === "no-speech"), JSON.stringify(log?.slice(0, 4)));
	check("识别流水里没有任何成功转录", Array.isArray(log) && log.every((e) => e?.dropped === true), JSON.stringify(log?.filter((e) => e?.dropped !== true)));
	const pluginErrors = consoleErrors.filter((e) => !/deepseek-account|SyntaxError/.test(e));
	check("无插件相关 JS 异常", pluginErrors.length === 0, JSON.stringify(pluginErrors.slice(0, 3)));
} catch (error) {
	check("探针执行无异常", false, String(error?.message ?? error));
} finally {
	socket.close();
	chrome.kill();
	try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：${failures.join(" / ")}`);
	process.exit(1);
}
console.log("\nV2.4.6 静音不转录真浏览器回归通过");
