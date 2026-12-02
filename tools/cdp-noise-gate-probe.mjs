#!/usr/bin/env node
/**
 * V2.4.6 纵深防御真浏览器回归：起伏型噪声不再产生任何转录文本。
 *
 *     node tools/cdp-noise-gate-probe.mjs [url]
 *
 * ## 为什么这支探针不能省
 *
 * `cdp-silence-probe.mjs` 注入的是**恒定** 0.012 底噪，客户端 V2.4.6 第一版
 * 的 `envRange >= 1.6` 出站闸就能挡住，请求数直接是 0 —— 它验证不到新增的
 * **后端门控**。而用户实测「还是有噪音幻觉」的恰恰是**起伏型噪声**：调幅
 * 白噪声 / 低通风声的能量包络动态范围跟真语音一样大（4.13 / 2.22 vs 语音
 * 4.2~5.4），客户端闸会放行，只有后端 `lib/asr/worker.js` 里 decode 之前的
 * `speech-gate.js` 能拦。
 *
 * 所以这里注入 **3Hz 调幅白噪声**（确定能让客户端闸放行），并刻意断言
 * **至少发生过 1 次 `/asr/local` 请求** —— 否则「0 次请求」只是客户端闸
 * 又挡了，后端门控根本没被验证（假绿）。然后逐条检查后端响应：
 *   - `text === ""`（不产生转录文本，用户看到的「幻觉」消失）
 *   - `mode === "silence-gate"`（本次无有效转录；`gate.reason` 区分是信号闸
 *     在 decode 前拦下，还是信号闸漏过后由**文本闸**过滤掉幻觉文本）
 *
 * 修复前（旧 worker）跑这支探针应当是**红的**：响应里会有 `mode: "direct"`
 * 加一句幻觉文本。这是自证能抓 bug 的负向对照。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9348; // 与 cdp-silence-probe 错开，避免端口冲突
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
	} catch { /* fall through */ }
}
if (url === undefined) {
	console.error("用法: node tools/cdp-noise-gate-probe.mjs <url>（或从 _dsh-serve.json 读）");
	process.exit(2);
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-noise-gate-"));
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
	var stats = { injected: true, asrCalls: 0, responses: [], urls: [] };
	globalThis.__noiseStats = stats;
	var origFetch = globalThis.fetch;
	if (typeof origFetch === 'function') {
		globalThis.fetch = function () {
			var u = String((arguments[0] && arguments[0].url) || arguments[0] || '');
			if (u.indexOf('/asr/local') < 0) return origFetch.apply(this, arguments);
			stats.asrCalls += 1;
			stats.urls.push(u);
			return origFetch.apply(this, arguments).then(function (resp) {
				try {
					resp.clone().json().then(function (j) {
						stats.responses.push({ text: j.text, mode: j.mode, segments: j.segments, gate: j.gate });
					}).catch(function () {});
				} catch (e) {}
				return resp;
			});
		};
	}
	// 3Hz 调幅白噪声：包络动态范围 ~4，客户端 envRange 闸必然放行，
	// 但没有清浊交替（帧级 r1 标准差接近 0），后端门控必须拦下。
	var proto = globalThis.AnalyserNode && globalThis.AnalyserNode.prototype;
	if (proto && typeof proto.getFloatTimeDomainData === 'function') {
		var orig = proto.getFloatTimeDomainData;
		var tick = 0;
		proto.getFloatTimeDomainData = function (arr) {
			try { orig.call(this, arr); } catch (e) {}
			try {
				if (!arr || !arr.length) return;
				tick += 1;
				var t = tick * 0.05;
				var env = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t));
				var amp = 0.05 * env;
				for (var i = 0; i < arr.length; i += 1) arr[i] = amp * (Math.random() * 2 - 1);
			} catch (e) {}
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

	const injected = await evaluate(`globalThis.__noiseStats?.injected === true`);
	check("页面前置 hook 注入成功", injected === true, String(injected));

	await sleep(6000); // 等异步探测/换引擎跑完，避免首帧假象
	await evaluate(`__xfvDebug.wake(); true`);
	await sleep(1000);
	const info = await evaluate(`JSON.stringify(__xfvDebug.wakeInfo())`);
	check("待机时麦克风开着（排除假绿）", info?.engineWanted === true, JSON.stringify(info?.engineWanted));

	// 起伏噪声持续 18s：客户端闸会放行并打 /asr/local，后端门控必须拦下。
	await sleep(WAIT_MS);

	const stats = await evaluate(`JSON.stringify(globalThis.__noiseStats || {})`);
	const log = await evaluate(`JSON.stringify(__xfvDebug.asrLog())`);
	check("起伏噪声确实打到了 /asr/local（后端门控是唯一防线，排除假绿）", Number(stats?.asrCalls) >= 1, JSON.stringify(stats));
	check("每个 /asr/local 响应都不产生转录文本", Array.isArray(stats?.responses) && stats.responses.length > 0 && stats.responses.every((r) => r?.text === ""), JSON.stringify(stats?.responses));
	check("每个 /asr/local 响应都是 silence-gate（本次无有效转录）", Array.isArray(stats?.responses) && stats.responses.length > 0 && stats.responses.every((r) => r?.mode === "silence-gate"), JSON.stringify(stats?.responses));
	// 真实链路音频经 AGC/opus 后信号特征会漂移，信号闸可能漏过、由文本闸兜底。
	// 两种 reason 都合法，但必须标明是哪一层拦的（便于真机定位）。
	check("门控诊断标明是哪一层拦的", Array.isArray(stats?.responses) && stats.responses.length > 0 && stats.responses.every((r) => ["silence", "no-speech", "no-speech-text"].includes(r?.gate?.reason)), JSON.stringify(stats?.responses?.map((r) => r?.gate)));
	check("识别流水里没有任何成功转录", Array.isArray(log) && log.every((e) => e?.dropped === true || e?.text === "" || e?.text === undefined), JSON.stringify(log?.filter((e) => e?.text)));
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
console.log("\nV2.4.6 起伏噪声不转录（后端纵深门控）真浏览器回归通过");
