/**
 * V2.4.4 换引擎后监听策略回归探针（npm run probe:engine-swap）。
 *
 * ## 钉住的那个 bug
 *
 * 唤醒短档（300ms 收尾 / 600 字节下限）只在**状态迁移**时下发过一次；
 * `swapEngine()` 建了新引擎却只恢复"之前是否在听"，**没重新下发档位**。
 * 新引擎于是用构造时的常规档（700ms / 2000 字节）听「小凤」——
 * 0.4–0.6 秒的片段被 2000 字节下限直接丢掉，而且**不报错**。
 *
 * 换引擎几乎总发生在待机中：
 *   ① 首帧探测是异步的（`speech.available` 先 false，几秒后 true 才 swap）；
 *   ② 用户就是在面板里把识别方式切成「本地 SenseVoice」。
 *
 * 于是症状是「浏览器识别能唤醒、本地 SenseVoice 怎么喊都没反应」——
 * 看着像识别不准，实际是音频根本没送出去。Web Speech 不走这套 VAD，
 * 所以只有本地引擎这一侧会挂。
 *
 * ## 为什么必须用真浏览器
 *
 * 纯单测（tests/listen-policy.test.mjs）只能证明判据函数对，证不了
 * `swapEngine()` 真的把判据重下发到了引擎上 —— 上一版就是"判据写对了，
 * 却只在一个调用点用过"。这里在真页面上触发真实的换引擎路径，
 * 直接读引擎内部的 VAD 档位。
 *
 * 用法：node tools/cdp-engine-swap-probe.mjs [url]
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9346;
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
	console.error("用法: node tools/cdp-engine-swap-probe.mjs <url>（或从 _dsh-serve.json 读）");
	process.exit(2);
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-engine-swap-"));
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

/** 唤醒档的两个特征值。 */
const isWakeProfile = (profile) => profile?.hangover === 6 && profile?.minBlobBytes === 600 && profile?.onset === 1;
/** 常规档的两个特征值。 */
const isNormalProfile = (profile) => profile?.hangover === 14 && profile?.minBlobBytes === 2000;

try {
	await send("Runtime.enable");
	await send("Page.enable");
	await send("Page.navigate", { url });

	let ready = false;
	for (let i = 0; i < 60; i += 1) {
		ready = await evaluate(
			`typeof globalThis.__xfvDebug !== 'undefined' && typeof __xfvDebug.selectAsr === 'function' && typeof __xfvDebug.wakeInfo === 'function'`,
		).catch(() => false);
		if (ready === true) break;
		await sleep(500);
	}
	check("调试钩子（含 selectAsr）已挂载", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上，后面无法验证");

	// 异步探测跑完再断言，否则 available=false 只是时序假象。
	await sleep(6000);

	// 基准：先确保在待机，读到的档位应是唤醒档（状态迁移路径下发过）。
	const standby = await evaluate(`(async () => {
		__xfvDebug.wake();
		await new Promise(r => setTimeout(r, 800));
		__xfvDebug.forceState('standby');
		return JSON.stringify({ info: __xfvDebug.wakeInfo(), policy: __xfvDebug.enginePolicy() });
	})()`);
	check("基准：待机用唤醒短档", isWakeProfile(standby.info?.profile), JSON.stringify(standby.info?.profile));

	// ── 核心复现：待机中换引擎（真实 swapEngine 路径）─────────────────
	// 先切到另一个引擎，再切回本地 SenseVoice —— 这样第二次是**真的重建引擎**，
	// 而不是 selectAsr 发现同名提前 return。
	const swapped = await evaluate(`(async () => {
		__xfvDebug.forceState('standby');
		__xfvDebug.selectAsr('webspeech');
		await new Promise(r => setTimeout(r, 200));
		__xfvDebug.selectAsr('sensevoice');
		await new Promise(r => setTimeout(r, 600));
		return JSON.stringify({ engine: __xfvDebug.asr().engine, info: __xfvDebug.wakeInfo(), policy: __xfvDebug.enginePolicy() });
	})()`);
	check("换引擎后确实落在本地 SenseVoice", swapped.engine === "sensevoice", String(swapped.engine));
	check(
		"换引擎后待机仍是唤醒短档（本次报障的根因）",
		isWakeProfile(swapped.info?.profile),
		JSON.stringify(swapped.info?.profile),
	);
	check("换引擎后麦克风仍在监听", swapped.info?.engineWanted === true, String(swapped.info?.engineWanted));
	check("换引擎后策略回报 wake=true", swapped.policy?.wake === true && swapped.policy?.listen === true, JSON.stringify(swapped.policy));

	// ── 反向：已唤醒态换引擎要保持常规档（整句指令不被切碎）────────────
	const activeSwap = await evaluate(`(async () => {
		__xfvDebug.forceState('active');
		__xfvDebug.selectAsr('webspeech');
		await new Promise(r => setTimeout(r, 200));
		__xfvDebug.selectAsr('sensevoice');
		await new Promise(r => setTimeout(r, 600));
		return JSON.stringify({ info: __xfvDebug.wakeInfo(), policy: __xfvDebug.enginePolicy() });
	})()`);
	check("已唤醒态换引擎用常规档", isNormalProfile(activeSwap.info?.profile), JSON.stringify(activeSwap.info?.profile));
	check("已唤醒态策略回报 wake=false", activeSwap.policy?.wake === false, JSON.stringify(activeSwap.policy));

	// ── 诊断面自身可用（下次失败不再靠猜）─────────────────────────────
	const surface = await evaluate(`(() => JSON.stringify({
		hasAsrLog: typeof __xfvDebug.asrLog === 'function',
		logLen: Array.isArray(__xfvDebug.asrLog()) ? __xfvDebug.asrLog().length : -1,
		hasSelfCheck: typeof __xfvDebug.selfCheck === 'function',
	}))()`);
	check("识别流水可读（asrLog）", surface.hasAsrLog === true && surface.logLen >= 0, JSON.stringify(surface));
	check("唤醒自检钩子可用（selfCheck）", surface.hasSelfCheck === true, JSON.stringify(surface));

	// ── 「唤醒自检」按钮真的能用（点得动 + 有反馈）─────────────────────
	// 这是把"唤不醒只有一个表现"这个黑洞堵掉的入口，坏了就等于没修。
	await evaluate(`(() => { document.querySelector('.xfv-orb')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); return true; })()`);
	await sleep(700);
	const button = await evaluate(`(() => {
		const el = document.querySelector('[data-xfv="self-check"]');
		return JSON.stringify({ exists: el !== null, text: el?.textContent ?? "" });
	})()`);
	check("面板里有「唤醒自检」按钮", button.exists === true, JSON.stringify(button));

	if (button.exists === true) {
		await evaluate(`(() => { document.querySelector('[data-xfv="self-check"]').click(); return true; })()`);
		// 录 3 秒 + 一次本地识别：给足 20 秒（首帧可能还要加载模型）。
		let hint = "";
		for (let i = 0; i < 40; i += 1) {
			await sleep(500);
			hint = await evaluate(`(() => {
				const btn = document.querySelector('[data-xfv="self-check"]');
				return btn?.parentElement?.querySelector('.xfv-asr-hint')?.textContent ?? "";
			})()`);
			if (typeof hint === "string" && hint !== "" && hint !== "点一下，说「小凤」" && !hint.includes("正在录")) break;
		}
		check("点自检后给了结果反馈（不再只有\"没反应\"）", typeof hint === "string" && hint !== "点一下，说「小凤」" && !hint.includes("正在录"), String(hint));
	}
	await evaluate(`(() => { document.querySelector('.xfv-panel .xfv-close')?.click(); return true; })()`);
	await sleep(300);

	check("无插件相关 JS 异常", consoleErrors.filter((e) => !e.includes("deepseek-account")).length === 0, JSON.stringify(consoleErrors.slice(0, 3)));
} catch (error) {
	check("探针执行无异常", false, String(error?.message ?? error));
} finally {
	try {
		await evaluate(`__xfvDebug.forceState?.('standby'); true`).catch(() => {});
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
console.log("\nV2.4.4 换引擎监听策略回归通过");
