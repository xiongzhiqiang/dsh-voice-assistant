#!/usr/bin/env node
/**
 * V2.4.7 真浏览器**唤醒应答**回归探针（npm run probe:wake-ack）。
 *
 *     node tools/cdp-wake-ack-probe.mjs [url]
 *
 * ## 为什么必须有这一支
 *
 * 报障：「喊了『小凤』，语音球上只打字『我在，请说』，**不出声**」。
 * 根因是唤醒分支自 V1.0 起从不调用 `speaker.speak()` —— 而这类"少了一通
 * 调用"的缺陷，**单测覆盖不到真实链路**（`tests/client-core.test.mjs` 里
 * 的替身 speaker 只能证明"controller 调了那个替身"，证不了在真浏览器里
 * 真的接上了 `speechSynthesis`）。
 *
 * 本探针走**真实链路**、不打桩产品代码：
 *
 *   ① 从 `__xfvDebug.feed` 的闭包里按形状取出真实 controller（不依赖
 *      压缩后的变量名，与 `cdp-wake-chain-probe.mjs` 同一手法）；
 *   ② 包一层 `controller.speaker.speak` 记录真实调用（**只记录、不改行为**，
 *      原函数照常执行到 `speechSynthesis`），再 `feed('小凤')` 走真实
 *      `handleFinal` → `wakeAck()` → `speaker.speak()`；
 *   ③ 断言四件事：**真的调了播报器**（这是本次修复的核心）、界面提示与
 *      语音**同句**、状态**没经过 `speaking`**（关麦会吞掉用户的后半句
 *      指令，见 controller.wakeAck 的注释）、应答文本进了回声道。
 *
 * ## 自证能抓到 bug（负向对照）
 *
 * 把 `controller.js` 的 `await this.speaker.speak(ack);` 注释掉再跑本探针，
 * `真的调了播报器` 与 `界面与语音是同一句` 必须变红 —— 做不到这一点，
 * 这条探针就只是装饰。断言列表里刻意**包含**一条"状态是为了不关麦"的
 * 对照（`没经过 speaking`），它在打桩版本里是绿的：证明只断言状态是假绿。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9349;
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

const profileDir = mkdtempSync(join(tmpdir(), "dsh-wake-ack-"));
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

/** 从 `__xfvDebug.feed` 的闭包里按形状找 controller（与 wake-chain 探针同一手法）。 */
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
				functionDeclaration: "function(){ return typeof this.machine?.get === 'function' && typeof this.handleFinal === 'function' && typeof this.wakeAck === 'function'; }",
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
		ready = await evaluate(`typeof globalThis.__xfvDebug !== 'undefined' && typeof __xfvDebug.wakeAck === 'function'`).catch(() => false);
		if (ready === true) break;
		await sleep(500);
	}
	check("调试面挂上唤醒应答诊断钩子", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上（bundle 可能不是 V2.4.7）");
	await sleep(6000); // 等异步探测跑完

	// 真实启用：off → standby（走完整 onTransition，含 VAD 短档）。
	await evaluate(`__xfvDebug.wake(); true`);
	await sleep(1000);

	const boot = await evaluate(`JSON.stringify(__xfvDebug.wakeAck())`);
	check("宿主下发了应答开关（默认开）", boot?.enabled === true, JSON.stringify(boot));
	check("宿主下发了应答文案", typeof boot?.ackText === "string" && boot.ackText.trim() !== "", JSON.stringify(boot?.ackText));

	const controllerId = await findController();
	check("能从调试面闭包里定位 controller", controllerId !== null);
	if (controllerId === null) throw new Error("定位不到 controller，无法验证应答链路");

	/**
	 * 实验体：包一层 `speaker.speak` **只记录**、不改行为（原函数照常跑到
	 * `speechSynthesis`），这样既能看到"真的调了播报器"，又不至于让探针
	 * 自己把播报吞掉而失去真机意义。`notice` 同理，用来比对"界面与语音同句"。
	 */
	const experiment = `function () {
		const ctrl = this;
		return (async function () {
			const out = {};
			const spoken = [];
			const notices = [];

			const origSpeak = ctrl.speaker.speak.bind(ctrl.speaker);
			ctrl.speaker.speak = function (text) {
				spoken.push(String(text ?? ''));
				return origSpeak(text);
			};
			const origNotice = ctrl.notice.bind(ctrl);
			ctrl.notice = function (text, level) {
				if (level === 'info') notices.push(String(text ?? ''));
				return origNotice(text, level);
			};

			const before = globalThis.__xfvDebug.trace().length;
			let logStart = ctrl.wakeAckLog.length;

			// 走真实 handleFinal（唤醒分支），不是直接调 wakeAck —— 否则测的
			// 又是"模块对了"，而不是"接线对了"。
			ctrl.machine.state = 'standby';
			await ctrl.handleFinal('小凤');
			/**
			 * handleFinal 里是 void this.wakeAck()（不 await），而
			 * wakeAck() 内部的 speaker.speak() 会一直等到真的念完。
			 * headless Chrome 的 speechSynthesis 常常不触发 onend，
			 * 于是靠 speaker 自己的兜底定时器收尾（max(3000, 字数×320)），
			 * 所以这里必须等够 4500ms —— 首版只等 1500ms，结果
			 * record("spoken") 还没执行就断言，得到"流水为空"的假红。
			 */
			await new Promise(function (r) { setTimeout(r, 4500); });

			out.first = {
				spoken: spoken.slice(),
				notices: notices.slice(),
				trace: globalThis.__xfvDebug.trace().slice(before),
				status: ctrl.machine.get(),
				ackLog: ctrl.wakeAckLog.slice(logStart).map(function (e) { return { action: e.action, ack: e.ack }; }),
			};

			// ② 去重：同一句唤醒连喊两次，只应答一次（真会被 VAD 切成两段）。
			//    先把去重时钟归零 —— 这是**实验准备**（模拟"距上次唤醒已超过
			//    去重窗口"），被测的去重逻辑本身没有被绕过：连喊的两次之间
			//    没有任何重置，第二次照样要靠 WAKE_ACK_DEDUPE_MS 拦下。
			spoken.length = 0;
			notices.length = 0;
			logStart = ctrl.wakeAckLog.length;
			ctrl.lastWakeAckAt = 0;
			ctrl.machine.state = 'standby';
			await ctrl.handleFinal('小凤');
			await ctrl.handleFinal('小凤');
			await new Promise(function (r) { setTimeout(r, 4500); });
			out.repeat = { spoken: spoken.slice(), ackLog: ctrl.wakeAckLog.slice(logStart) };

			// ③ 带指令的唤醒：**不出声也不弹提示** —— 用户已经在说正事了，
			//    再念一句或闪一行字都是干扰（这是设计，不是缺陷）。同时指令
			//    必须完整留在轮次门槛里：这正是"应答不能关麦"的理由。
			spoken.length = 0;
			notices.length = 0;
			logStart = ctrl.wakeAckLog.length;
			ctrl.lastWakeAckAt = 0;
			ctrl.machine.state = 'standby';
			ctrl.turnGate?.reset?.();
			await ctrl.handleFinal('小凤，帮我打开项目文件夹');
			await new Promise(function (r) { setTimeout(r, 1200); });
			out.inline = {
				spoken: spoken.slice(),
				notices: notices.slice(),
				ackLog: ctrl.wakeAckLog.slice(logStart).map(function (e) { return e.action; }),
				turnText: ctrl.turnGate?.text ?? '',
				status: ctrl.machine.get(),
			};

			// 还原。
			ctrl.speaker.speak = origSpeak;
			ctrl.notice = origNotice;
			ctrl.machine.state = 'standby';
			ctrl.speaker.cancel();
			return JSON.stringify(out);
		})();
	}`;
	const r = await send("Runtime.callFunctionOn", {
		objectId: controllerId, functionDeclaration: experiment, returnByValue: true, awaitPromise: true,
	});
	if (r?.exceptionDetails !== undefined) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
	let out;
	try { out = JSON.parse(r?.result?.value); } catch { out = {}; }

	const first = out.first ?? {};
	check("喊唤醒词真的调了播报器（本次修复的核心）", Array.isArray(first.spoken) && first.spoken.length === 1, JSON.stringify(first));
	check("播报内容就是应答文案", typeof first.spoken?.[0] === "string" && first.spoken[0].trim() !== "", JSON.stringify(first.spoken));
	check("界面提示与语音是同一句", first.notices?.[0] === first.spoken?.[0], JSON.stringify({ notices: first.notices, spoken: first.spoken }));
	check("应答流水记为 spoken", first.ackLog?.some((e) => e.action === "spoken") === true, JSON.stringify(first.ackLog));
	check("应答真的进了回声道（防自问自答）", await evaluate(`(__xfvDebug.echo()?.tracked ?? 0) > 0`) === true);

	/**
	 * 状态断言：`standby>active:wake` —— **过程中没经过 `speaking`**。
	 *
	 * 这不是"顺便看看"，而是本次最关键的取舍：一旦走 `speaking` 就会触发
	 * "播报时关麦"，而唤醒短档 300ms 静音即收尾，「小凤，帮我打开…」会被
	 * 切成两段、后半句正好落进应答期被吞掉。所以这条断言在**打桩版本里
	 * 也是绿的**（见文件头的负向对照说明）—— 它的作用是防止后人"顺手"
	 * 把应答改成走 SPEAKING 而悄悄吞掉用户指令。
	 */
	check("唤醒应答不经过播报态（否则会关麦吞掉后半句指令）",
		(first.trace ?? []).some((t) => String(t).includes("standby>active:wake")) && !(first.trace ?? []).some((t) => String(t).includes(">speaking")),
		JSON.stringify(first.trace));
	check("应答后进入正在听", first.status === "active", String(first.status));

	const repeat = out.repeat ?? {};
	check("连喊两次唤醒：只应答一次（去重）", (repeat.spoken ?? []).length === 1, JSON.stringify(repeat));
	check("第二次被判为 deduped", (repeat.ackLog ?? []).filter((e) => e.action === "deduped").length >= 1, JSON.stringify(repeat.ackLog));

	const inline = out.inline ?? {};
	check("带指令的唤醒不出声（不打断用户正事）", (inline.spoken ?? []).length === 0, JSON.stringify(inline));
	check("带指令的唤醒也不留流水（应答分支压根没进）", (inline.ackLog ?? []).length === 0, JSON.stringify(inline.ackLog));
	check("指令被完整保留在轮次门槛里（没被关麦吞掉）",
		String(inline.turnText ?? "").includes("打开项目文件夹"), JSON.stringify(inline));
	check("带指令的唤醒直接进入正在听", inline.status === "active", String(inline.status));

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
console.log("\nV2.4.7 唤醒应答真浏览器回归通过");
