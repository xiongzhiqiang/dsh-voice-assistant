#!/usr/bin/env node
/**
 * V2.6 阶段 1 真浏览器回归：`npm run probe:barge-thread`。
 *
 * 单测证明的是控制器逻辑；这一支证明**构建产物真的把新钩子接上了**：
 *   - bundle 里有 `bargeInfo` / `threadInfo` / `seedSpokenChunk`；
 *   - 真浏览器里 `handleFinal` 在播报态会停下播报、存断点；
 *   - TTS 自身回声不会被当成用户插话；
 *   - 断点提示能被 `takeResumeHint` 取出来（消费一次）。
 *
 * 全程只替 IO 缝：不碰真实麦克风，用 `__xfvDebug.feed()` 把文本送进真实
 * `handleFinal`；播报光标用 `seedSpokenChunk()` 直接摆好，不等 TTS 真的念。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9357;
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

const profileDir = mkdtempSync(join(tmpdir(), "dsh-barge-"));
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
		ready = await evaluate(
			"typeof globalThis.__xfvDebug !== 'undefined' && typeof __xfvDebug.bargeInfo === 'function' && typeof __xfvDebug.seedSpokenChunk === 'function' && typeof __xfvDebug.resumeHintFor === 'function'",
		).catch(() => false);
		if (ready === true) break;
		await sleep(500);
	}
	check("bundle 已含 V2.6 打断/话头钩子", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上（请重新构建并硬刷新）");
	await sleep(3000); // 等异步探测跑完，避免后台迁移干扰断言

	// 清掉上一次探针留下的断点，保证"有快照"确实来自本次打断。
	await evaluate(`(() => { const s = __xfvDebug.threadInfo().scope; localStorage.removeItem('xfv:v1:thread:' + s); return true; })()`);

	const boot = await evaluate(`JSON.stringify(__xfvDebug.bargeInfo())`);
	check("播报可打断默认开启", boot?.enabled === true, JSON.stringify(boot));
	check("初始没有断点", (await evaluate(`JSON.stringify(__xfvDebug.threadInfo().snapshot)`)) === null);

	// 摆到播报态：forceState 不触发迁移，正好避开真实麦克风权限。
	await evaluate(`__xfvDebug.forceState('speaking'); true`);
	const seeded = await evaluate(`JSON.stringify(__xfvDebug.seedSpokenChunk('第一段。第二段。', '第一段。'))`);
	check("播报光标已摆到第 1 句", JSON.stringify(seeded) === JSON.stringify(["第一段。"]), JSON.stringify(seeded));

	// ① 回声：助手刚念过的片段被录回来，不该打断自己。
	await evaluate(`__xfvDebug.remember('第一段。'); true`);
	await evaluate(`__xfvDebug.feed('第一段。')`);
	const afterEcho = await evaluate(`JSON.stringify(__xfvDebug.bargeInfo())`);
	check("回声不打断播报", afterEcho?.status === "speaking" && afterEcho?.log?.length === 0, JSON.stringify(afterEcho));

	// ② 真插话：非回声片段 → cancel + INTERRUPT + 存断点。
	await evaluate(`__xfvDebug.feed('等一下，我插一句')`);
	const afterBarge = await evaluate(`JSON.stringify(__xfvDebug.bargeInfo())`);
	check("插话后状态进「正在听」", afterBarge?.status === "active", JSON.stringify(afterBarge));
	check("插话记了 asr 流水", (afterBarge?.log ?? []).some((row) => row.from === "asr"), JSON.stringify(afterBarge?.log));

	const thread = await evaluate(`JSON.stringify(__xfvDebug.threadInfo())`);
	check("打断时存下已念前缀", thread?.snapshot?.spokenText === "第一段。", JSON.stringify(thread));
	check("打断时存下完整回答", thread?.snapshot?.answer === "第一段。第二段。", JSON.stringify(thread));
	check("断点按当前会话分桶", typeof thread?.scope === "string" && thread.scope.length > 0, thread?.scope);

	// ③ 续话提示：走真实 takeResumeHint，且只能取一次。
	const hint = await evaluate(`JSON.stringify(__xfvDebug.resumeHintFor('继续'))`);
	check("续话提示含断点", String(hint).includes("第一段。"), String(hint));
	check("续话提示含用户新话", String(hint).includes("继续"), String(hint));
	const afterHint = await evaluate(`JSON.stringify(__xfvDebug.threadInfo().snapshot)`);
	check("提示取过一次后快照消失", afterHint === null, afterHint);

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
console.log("\nV2.6 阶段 1 打断与话头真浏览器回归通过");
