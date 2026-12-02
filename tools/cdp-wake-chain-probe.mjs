#!/usr/bin/env node
/**
 * V2.4.3 真浏览器**全链路**唤醒回归探针（npm run probe:wake-chain）。
 *
 *     node tools/cdp-wake-chain-probe.mjs [url]
 *
 * ## 为什么必须有这一支（这次报障的根因就藏在这里）
 *
 * V2.4.2 的 `cdp-wake-probe.mjs` 全用 `__xfvDebug.feed(text)` —— 那是把
 * 识别结果**直接注入 handleFinal**，绕过了真实链路：
 *
 *   MediaRecorder webm → onSegmentReady → recognize → /asr/local → onFinal → handleFinal → WAKE
 *
 * 于是「23 种写法全命中」全绿，用户却仍唤不醒：宿主 worker 把短片段
 * 二次 VAD 切句后返回空文本，`onSegmentReady` 见空串就不调 `onFinal`，
 * 唤醒判定根本没机会跑。每层单看都对，接起来断。
 *
 * 本探针不改产品代码：用 CDP `Runtime.getProperties` 从 `__xfvDebug.feed`
 * 的闭包里按**形状**取出 controller（不依赖压缩后的变量名），然后：
 *   ① 造一段真实形状的 webm/opus Blob（就是 VAD 会产出的东西）；
 *   ② hook recognize 返回「小凤」，走真实 `onSegmentReady()`，
 *      断言 `onFinal → handleFinal → standby>active:wake` 接线完好；
 *   ③ 不 hook，跑真实 recognize，抓 `/asr/local` 响应，断言
 *      「短音频真的跑过 decode（segments>=1）」且真的发过请求。
 *
 * ## V2.4.6：③ 层曾靠幻觉假绿，已修正
 *
 * ③ 层送进后端的 blob 是 Chrome fake device 录的**固定蜂鸣**（非语音）——
 * `MediaRecorder(this.stream)` 录原始麦克风流，hook `AnalyserNode` 改不了
 * 录音内容。旧 worker 会对它幻觉出「。」「嗯。」，于是老断言
 * `text !== ""` / `mode=direct` 全绿，证明的却是「后端会幻觉」而非
 * 「唤醒词能识别」。文本闸上线后幻觉被过滤，老断言如实变红。
 *
 * 现在 ③ 层只钉链路事实：decode 真的执行、返回结构完整、非语音不产生
 * 幻觉转录。**真唤醒词「有文本」由 `smoke-wake-asr-http.mjs` 用类语音
 * WAV 验证**（HTTP 层），与本探针的 ①② 客户端接线断言互补。
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9346;
const HERE = "C:/Users/xqz19/WorkBuddy/DSH_dev/dsh-voice-assistant/tools";
const STATE = join(HERE, "_dsh-serve.json");

let url = process.argv[2];
if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
	const state = JSON.parse(readFileSync(STATE, "utf8"));
	url = state.url ?? `http://127.0.0.1:${state.port ?? 3080}/`;
	if (!/token=/.test(url) && typeof state.token === "string" && state.token !== "") {
		url += `${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(state.token)}`;
	}
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-wake-chain-"));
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

/** 从 `__xfvDebug.feed` 的闭包里按形状找 controller（不依赖变量名）。 */
async function findController() {
	const ev = await send("Runtime.evaluate", { expression: "__xfvDebug.feed", returnByValue: false });
	const fnId = ev?.result?.objectId;
	if (typeof fnId !== "string") return null;
	const fnProps = await send("Runtime.getProperties", { objectId: fnId, ownProperties: false });
	const scopesId = (fnProps?.internalProperties ?? []).find((p) => p.name === "[[Scopes]]")?.value?.objectId;
	if (typeof scopesId !== "string") return null;
	const scopes = await send("Runtime.getProperties", { objectId: scopesId, ownProperties: true });
	const candidates = [];
	for (const item of scopes?.result ?? []) {
		const sid = item?.value?.objectId;
		if (typeof sid !== "string") continue;
		const props = await send("Runtime.getProperties", { objectId: sid, ownProperties: true });
		for (const p of props?.result ?? []) {
			if (typeof p?.value?.objectId === "string") candidates.push(p.value.objectId);
		}
	}
	for (const oid of candidates) {
		try {
			const r = await send("Runtime.callFunctionOn", {
				objectId: oid,
				functionDeclaration: "function(){ return typeof this.machine?.get === 'function' && typeof this.engine?.onSegmentReady === 'function' && typeof this.handleFinal === 'function'; }",
				returnByValue: true,
			});
			if (r?.result?.value === true) return oid;
		} catch { /* 换下一个 */ }
	}
	return null;
}

const failures = [];
const check = (name, ok, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${detail}`}`);
	if (!ok) failures.push(name);
};

try {
	await send("Runtime.enable");
	await send("Page.enable");
	await send("Page.navigate", { url });

	let ready = false;
	for (let i = 0; i < 60; i += 1) {
		ready = await evaluate(`typeof globalThis.__xfvDebug !== 'undefined' && typeof __xfvDebug.wakeInfo === 'function'`).catch(() => false);
		if (ready === true) break;
		await sleep(500);
	}
	check("调试钩子已挂载", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上（bundle 可能不是当前版本）");
	await sleep(6000); // 等异步探测跑完，避免 available=false 的首帧假象

	// 真实启用：off → standby（走完整 onTransition，含 VAD 短档）。
	await evaluate(`__xfvDebug.wake(); true`);
	await sleep(1000);
	const info = await evaluate(`JSON.stringify(__xfvDebug.wakeInfo())`);
	check("待机用唤醒短档 VAD", info.profile?.hangover === 6 && info.profile?.minBlobBytes === 600, JSON.stringify(info.profile));
	check("待机时麦克风开着", info.engineWanted === true, String(info.engineWanted));

	const controllerId = await findController();
	check("能从调试面闭包里定位 controller", controllerId !== null);
	if (controllerId === null) throw new Error("定位不到 controller，无法验证全链路");

	const experiment = `function () {
		const ctrl = this;
		return (async function () {
			const result = {};
			const eng = ctrl.engine;

			// 造一段真实形状的 webm/opus Blob（VAD 产出的就是它）。
			let blob = null;
			try {
				const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
				const rec = new MediaRecorder(stream);
				const parts = [];
				rec.ondataavailable = function (e) { if (e.data && e.data.size > 0) parts.push(e.data); };
				const done = new Promise(function (resolve) { rec.onstop = resolve; });
				rec.start();
				await new Promise(function (r) { setTimeout(r, 600); });
				rec.stop();
				await done;
				for (const t of stream.getTracks()) t.stop();
				blob = new Blob(parts, { type: parts[0]?.type || 'audio/webm' });
				result.blob = { size: blob.size, type: blob.type };
			} catch (e) { result.blob = { error: String(e?.message ?? e) }; }

			// ① 接线层：hook recognize 返回「小凤」，走真实 onSegmentReady。
			//    这是 V2.4.2 探针完全没覆盖的一段（它们直接 feed 到 handleFinal）。
			const origRecognize = eng.recognize;
			const origHandleFinal = ctrl.handleFinal;
			const finalCalls = [];
			ctrl.handleFinal = function (text) { finalCalls.push(String(text)); return origHandleFinal.call(ctrl, text); };
			eng.recognize = async function () { return '小凤'; };
			ctrl.machine.state = 'standby';
			const before = globalThis.__xfvDebug.trace().length;
			eng.chunks = blob ? [blob] : [];
			let err = null;
			try { await eng.onSegmentReady(); } catch (e) { err = String(e?.message ?? e); }
			result.chain = {
				finalCalls: finalCalls,
				traceAdded: globalThis.__xfvDebug.trace().slice(before),
				status: ctrl.machine.get(),
				error: err,
			};
			ctrl.handleFinal = origHandleFinal;
			eng.recognize = origRecognize;

			// ② 后端层：不 hook，跑真实 recognize，抓 /asr/local 的响应。
			const origFetch = globalThis.fetch;
			const calls = [];
			globalThis.fetch = function () {
				const args = Array.prototype.slice.call(arguments);
				const u = String(args[0]?.url ?? args[0] ?? '');
				const entry = { url: u, method: (args[1] ?? {}).method ?? 'GET' };
				calls.push(entry);
				return origFetch.apply(this, args).then(function (res) {
					entry.status = res.status;
					try {
						res.clone().json().then(function (j) { entry.body = JSON.stringify(j).slice(0, 500); }).catch(function () {});
					} catch (e) {}
					return res;
				});
			};
			try {
				if (blob) await eng.recognize(blob);
			} catch (e) { calls.push({ recognizeError: String(e?.message ?? e) }); }
			finally { globalThis.fetch = origFetch; }
			await new Promise(function (r) { setTimeout(r, 300); });
			result.backend = { calls: calls.filter(function (c) { return /asr/.test(c.url ?? ''); }) };

			// 还原状态，不污染用户会话。
			ctrl.machine.state = 'standby';
			return JSON.stringify(result);
		})();
	}`;
	const r = await send("Runtime.callFunctionOn", {
		objectId: controllerId, functionDeclaration: experiment, returnByValue: true, awaitPromise: true,
	});
	if (r?.exceptionDetails !== undefined) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
	let out;
	try { out = JSON.parse(r?.result?.value); } catch { out = {}; }

	check("造出真实形状的 webm Blob（>600B，不会被短档丢掉）", Number(out.blob?.size) > 600, JSON.stringify(out.blob));
	check("onSegmentReady 走通并调 onFinal", Array.isArray(out.chain?.finalCalls) && out.chain.finalCalls.includes("小凤"), JSON.stringify(out.chain));
	check("真实链路触发 standby>active:wake", (out.chain?.traceAdded ?? []).some((t) => String(t).includes(">active:wake")), JSON.stringify(out.chain?.traceAdded));
	check("onSegmentReady 无异常", out.chain?.error === null, String(out.chain?.error));

	const local = (out.backend?.calls ?? []).find((c) => String(c.url).includes("/asr/local"));
	const body = String(local?.body ?? "");
	let parsed = {};
	try { parsed = JSON.parse(body); } catch { /* 截断/非 JSON 时下面的断言会如实报红 */ }
	check("真实 recognize 调用了 /asr/local", local !== undefined, JSON.stringify(out.backend?.calls));
	check("/asr/local 返回 200", Number(local?.status) === 200, String(local?.status));

	/**
	 * V2.4.6 断言修正：不再要求 `mode=direct` / `text !== ""`。
	 *
	 * 这一层送进后端的 blob 是 **Chrome fake device 录的固定蜂鸣**（非语音）：
	 * `MediaRecorder(this.stream)` 录的是原始麦克风流，hook `AnalyserNode`
	 * 只能控制 VAD 切段、改不了录音内容。旧 worker 会对这段蜂鸣幻觉出
	 * 「。」「嗯。」，于是老断言 `text !== ""` 竟然是绿的 —— 那证明的是
	 * 「后端会幻觉」，不是「唤醒词能被识别」，属于假绿。
	 *
	 * 真唤醒词的「有文本」由 `smoke-wake-asr-http.mjs` 用类语音 WAV 验证。
	 * 这里只钉住三件链路事实：真的跑过 decode（V2.4.3 核心：短音频没被
	 * Silero VAD 二次切句吞掉）、返回结构完整、非语音不产生幻觉转录。
	 * 文本闸生效后 `mode` 会是 `silence-gate`，但 `segments>=1` 说明 decode
	 * 确实执行了 —— 它是在 decode **之后**才拦的。
	 */
	check("短音频真的跑过 decode（segments>=1）", Number(parsed.segments) >= 1, body);
	check("后端返回结构完整（ok/text/via/engine）", parsed.ok === true && typeof parsed.text === "string" && parsed.via === "local", body);
	check("非语音片段不产生幻觉转录（text 为空）", parsed.text === "", body);

	const pluginErrors = consoleErrors.filter((e) => !/deepseek-account|SyntaxError/.test(e));
	check("无插件相关 JS 异常", pluginErrors.length === 0, JSON.stringify(pluginErrors.slice(0, 3)));
} catch (error) {
	check("探针执行无异常", false, String(error?.message ?? error));
} finally {
	try { await evaluate(`__xfvDebug.forceState?.('standby'); true`).catch(() => {}); } catch { /* ignore */ }
	socket.close();
	chrome.kill();
	try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：${failures.join(" / ")}`);
	process.exit(1);
}
console.log("\nV2.4.3 唤醒全链路真浏览器回归通过");
