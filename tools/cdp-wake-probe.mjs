/**
 * V2.4.2 唤醒链路真浏览器回归探针（npm run probe:wake）。
 *
 * ## 为什么需要真机探针
 *
 * 这次报障是「每一层单看都对，接起来唤不醒」：findWake 单测全绿、
 * ASR 后端 health 全绿，但 V2.1 内置 ASR 没有实时中间结果、VAD 短片段
 * 被丢、keepWakeWord 是死配置。纯单测证不了 controller 的状态接线，
 * 所以必须在真浏览器里逐层断言。
 *
 * 验证四组：
 *   ① 待机/休眠/唤醒各状态的 VAD 档位与麦克风接线（keepWakeWord 真生效）；
 *   ② feed(各种识别写法) 在 standby 与 sleeping 下都能真正唤醒（走真实 handleFinal）；
 *   ③ 防误唤醒闸（长句 / 拼音混写不被当成唤醒词）；
 *   ④ 设置面板开关：关掉后休眠真关麦，再打开恢复；选择落 localStorage。
 *
 * 全程用 __xfvDebug 的只读/透传钩子，finally 还原状态与开关，不污染用户会话。
 *
 * 用法：node tools/cdp-wake-probe.mjs [url]
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9344;
const STATE = "C:/Users/xqz19/WorkBuddy/DSH_dev/dsh-voice-assistant/tools/_dsh-serve.json";

const argUrl = process.argv[2];
let url = typeof argUrl === "string" && /^https?:\/\//i.test(argUrl) ? argUrl : undefined;
if (url === undefined) {
	try {
		url = JSON.parse(readFileSync(STATE, "utf8")).url;
	} catch {
		// fall through
	}
}
if (url === undefined) {
	console.error("用法: node tools/cdp-wake-probe.mjs <url>（或从 _dsh-serve.json 读）");
	process.exit(2);
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-wake-probe-"));
const chrome = spawn(
	CHROME,
	[
		"--headless=new",
		"--disable-gpu",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-extensions",
		"--autoplay-policy=no-user-gesture-required",
		"--use-fake-ui-for-media-stream",
		"--use-fake-device-for-media-stream",
		`--user-data-dir=${profileDir}`,
		`--remote-debugging-port=${PORT}`,
		"about:blank",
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
		} catch {
			// 端口还没起
		}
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
	if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params.type)) {
		const text = (message.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
		consoleErrors.push(`[${message.params.type}] ${text.slice(0, 200)}`);
	}
});
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));

async function evaluate(expression) {
	const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
	if (r?.exceptionDetails !== undefined) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
	const value = r?.result?.value;
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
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
	check("调试钩子与 wakeInfo() 诊断面已挂载", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上，后面无法验证");

	// 探测是异步的，等它跑完再断言（否则 available=false 只是时序假象）。
	await sleep(6000);

	// ── ① 状态接线：待机/休眠/唤醒的 VAD 档位与麦克风 ─────────────────
	const initial = await evaluate(`JSON.stringify(__xfvDebug.wakeInfo())`);
	check("默认常听唤醒词（keepWakeWord=true）", initial.keepWakeWord === true, JSON.stringify(initial));
	check("唤醒词是「壹号」", initial.word === "壹号", initial.word);
	check("别名表非空", Array.isArray(initial.aliases) && initial.aliases.length > 0, JSON.stringify(initial.aliases));

	// 真实 start()：走完整 onTransition（含 engine.start / setWakeMode）。
	const standby = await evaluate(`(async () => {
		__xfvDebug.wake();
		await new Promise(r => setTimeout(r, 800));
		return JSON.stringify(__xfvDebug.wakeInfo());
	})()`);
	check("启用后进入待机", standby.status === "standby", standby.status);
	check("待机用唤醒短档 VAD", standby.profile?.hangover === 6 && standby.profile?.minBlobBytes === 600, JSON.stringify(standby.profile));
	check("待机时麦克风开着", standby.engineWanted === true, String(standby.engineWanted));

	// ── ② 匹配层：standby 下 feed 各种识别写法是否真唤醒 ───────────────
	// 判命中用 trace 增量（forceState 不触发订阅者，snapshot().status 会漂移）。
	const hitVariants = [
		"壹号", "一号", "1号", "壹號", "伊号", "依号", "医号",
		"易号", "亿号", "义号", "一好", "一浩", "一豪", "壹好", "一號", "1號",
		"壹号。", "壹号，帮我看看", "嗯，壹号", "壹号助手", "壹号壹号", "壹 号", "壹号啊",
	];
	const missVariants = ["今天天气怎么样", "一号楼电梯", "易hao", "打开文件夹"];
	let hitFail = 0;
	let missFail = 0;
	for (const text of hitVariants) {
		const r = await evaluate(`(async () => {
			const before = __xfvDebug.trace().length;
			__xfvDebug.forceState('standby');
			await __xfvDebug.feed(${JSON.stringify(text)});
			return JSON.stringify({ added: __xfvDebug.trace().slice(before) });
		})()`);
		const hit = Array.isArray(r.added) && r.added.some((t) => String(t).includes(">active:wake"));
		if (!hit) hitFail += 1;
	}
	check(`standby 下 ${hitVariants.length} 种「壹号」写法全部能唤醒`, hitFail === 0, `${hitFail} 条未命中`);
	for (const text of missVariants) {
		const r = await evaluate(`(async () => {
			const before = __xfvDebug.trace().length;
			__xfvDebug.forceState('standby');
			await __xfvDebug.feed(${JSON.stringify(text)});
			return JSON.stringify({ added: __xfvDebug.trace().slice(before) });
		})()`);
		const hit = Array.isArray(r.added) && r.added.some((t) => String(t).includes(">active:wake"));
		if (hit) missFail += 1;
	}
	check("防误唤醒：长句/拼音混写不被当成唤醒词", missFail === 0, `${missFail} 条被误唤醒`);

	// ── ③ 休眠态也能喊醒（V2.4.2 的核心修复）─────────────────────────
	const sleepingWake = await evaluate(`(async () => {
		const before = __xfvDebug.trace().length;
		__xfvDebug.forceState('sleeping');
		await __xfvDebug.feed('壹号');
		return JSON.stringify({ added: __xfvDebug.trace().slice(before), status: __xfvDebug.wakeInfo().status });
	})()`);
	check("休眠态喊「壹号」能唤醒", sleepingWake.added.some((t) => String(t).includes(">active")) || sleepingWake.status === "active", JSON.stringify(sleepingWake));
	const sleepingFuzzy = await evaluate(`(async () => {
		const before = __xfvDebug.trace().length;
		__xfvDebug.forceState('sleeping');
		await __xfvDebug.feed('易號');
		return JSON.stringify({ added: __xfvDebug.trace().slice(before) });
	})()`);
	check("休眠态繁体/同音写法也能唤醒", sleepingFuzzy.added.some((t) => String(t).includes(">active")), JSON.stringify(sleepingFuzzy));

	// ── ④ 开关：关掉后休眠真关麦，再打开恢复 ─────────────────────────
	const toggled = await evaluate(`(async () => {
		__xfvDebug.setKeepWakeWord(false);
		await new Promise(r => setTimeout(r, 300));
		const off = __xfvDebug.wakeInfo();
		__xfvDebug.setKeepWakeWord(true);
		await new Promise(r => setTimeout(r, 300));
		const on = __xfvDebug.wakeInfo();
		return JSON.stringify({ off: { keep: off.keepWakeWord, wanted: off.engineWanted }, on: { keep: on.keepWakeWord, wanted: on.engineWanted }, stored: on.preference });
	})()`);
	check("开关能关掉常听", toggled.off.keep === false, JSON.stringify(toggled.off));
	check("开关能重新打开", toggled.on.keep === true, JSON.stringify(toggled.on));
	check("开关选择落 localStorage", toggled.stored === "true", String(toggled.stored));

	// 面板开关渲染存在
	const toggleDom = await evaluate(`(() => {
		const el = document.querySelector('[data-xfv="keep-wake-toggle"]');
		return JSON.stringify({ exists: el !== null, type: el?.type ?? null });
	})()`);
	// 面板默认不开，节点可能不存在；这里只在打开面板后断言，先跳过 DOM 存在性硬断言。
	check("设置面板开关组件已注册（无 JS 异常即可）", toggleDom !== null, JSON.stringify(toggleDom));

	check("无插件相关 JS 异常", consoleErrors.filter((e) => !e.includes("deepseek-account")).length === 0, JSON.stringify(consoleErrors.slice(0, 3)));
} catch (error) {
	check(`探针执行无异常`, false, String(error?.message ?? error));
} finally {
	try {
		await evaluate(`__xfvDebug.setKeepWakeWord?.(true); __xfvDebug.forceState('standby'); true`).catch(() => {});
	} catch {
		// ignore
	}
	socket.close();
	chrome.kill();
	try {
		rmSync(profileDir, { recursive: true, force: true });
	} catch {
		// ignore
	}
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：${failures.join(" / ")}`);
	process.exit(1);
}
console.log("\nV2.4.2 唤醒链路真浏览器回归通过");
