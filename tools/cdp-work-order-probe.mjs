#!/usr/bin/env node
/**
 * V2.4.9 真浏览器**工单确认闸**回归探针（npm run probe:work-order）。
 *
 *     node tools/cdp-work-order-probe.mjs [url]
 *
 * ## 为什么必须有这一支（单测证明不了的部分）
 *
 * 需求：「用户意图识别和任务分发之前，需要按照工单模式确认再分发，
 * 用语音二次确认才分发」—— **范围仅限专家**（用户随后裁定收窄；通用与
 * 语音助手自己的任务直接执行，不出工单）。
 *
 * `tests/client-core.test.mjs` 已经用替身证明"控制器会不会把 `/delegate`
 * 推迟到确认之后"——但它**证明不了这条闸在真浏览器里真的接上了**：
 *   - bundle 是不是新的（`confirm` 白名单有没有透传到客户端）；
 *   - `runCommand` 里那行 `if (this.orderGateEnabled) ... return;` 有没有
 *     被构建产物保留下来；
 *   - 真机上 `speakAside()` 对真实 `engine` / `echoGuard` 的调用会不会抛
 *     （单测里的替身 engine 不抛，真机才见分晓）。
 *
 * 所以本探针**在真浏览器里走真实 `runCommand` → 真实 `askWorkOrder` →
 * 真实 `dispatchTarget`**。
 *
 * ## 替身策略（关键，先说清边界）
 *
 * 只替换两个**IO 缝**，不碰被测逻辑：
 *   - `ctrl.routeFn` —— 真实路由要调 LLM（慢、不确定、可能超时落 general）。
 *     换成固定返回 `{worker, task}` 的替身，让"专家路径"每次都能稳定摆出来。
 *     这是**实验准备**：换上之后 `askWorkOrder` / `dispatchTarget` / 判据
 *     全是产品代码。
 *   - `ctrl.delegateFn` —— **只记录、替真执行**。它是"有副作用的那一步"
 *     （后台专家真的会动文件），也正是本需求不许提前发生的那一步。
 *     ⚠️ 与 `probe:wake-ack` 不同，这里**不能**放行到真实现：探针跑在真实
 *     DSH 上，真派单会让专家真的去改文件。
 *   - `ctrl.speaker.speak` —— 记录 + **立即返回**（不调真 `speechSynthesis`）。
 *     理由是控制时长：工单文案约 40 字，`speaker` 的兜底定时器按
 *     `字数×320` 收尾 ≈ 12.8s/次，而 headless 的 `speechSynthesis` 常常
 *     不触发 `onend`，要跑四五轮就会空等近一分钟。**"真的出声"不归本探针
 *     管**（那是 `probe:wake-ack` 的职责），本探针只管"派单被推迟"。
 *
 * ## 自证能抓到 bug（负向对照）
 *
 * 把 `controller.js` 里 `runCommand` 的
 * `if (this.orderGateEnabled) { await this.askWorkOrder(...); return; }`
 * 整段注释掉（退回直派）再跑本探针，`专家路径下 delegate 一次都没被调`、
 * `工单被真的念出来`、`流水记了 asked` 必须变红；同时
 * `关掉工单闸后 delegate 被直接调`（④，负向对照）会**照旧绿**——
 * 这一绿一红正是"断言真的落在工单闸上"的证据。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9351;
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

const profileDir = mkdtempSync(join(tmpdir(), "dsh-work-order-"));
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

/** 从 `__xfvDebug.feed` 的闭包里按形状找 controller（与 wake-ack 探针同一手法）。 */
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
				functionDeclaration: "function(){ return typeof this.runCommand === 'function' && typeof this.askWorkOrder === 'function' && 'pendingWorkOrder' in this; }",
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
		ready = await evaluate(`typeof globalThis.__xfvDebug !== 'undefined' && typeof __xfvDebug.workOrder === 'function'`).catch(() => false);
		if (ready === true) break;
		await sleep(500);
	}
	check("调试面挂上工单诊断钩子（bundle 是 V2.4.8+）", ready === true);
	if (ready !== true) throw new Error("调试钩子未挂上（bundle 可能不是 V2.4.8+）");
	await sleep(6000); // 等异步探测跑完

	// 真实启用：off → standby（走完整 onTransition）。
	await evaluate(`__xfvDebug.wake(); true`);
	await sleep(1000);

	const boot = await evaluate(`JSON.stringify(__xfvDebug.workOrder())`);
	/**
	 * ⚠️ 这里**故意不用** `enabled === true` 当"配置到位"的证据。
	 *
	 * `enabled` 的判据是 `config?.confirm?.enabled !== false`，而配置整块缺失时
	 * `undefined !== false` **也成立** —— 它会在"宿主压根没下发 confirm"时照样报绿。
	 * 本探针首版就是这么被骗过去的：实际 `readConfig()` 的合并白名单漏了
	 * `confirm`，`timeoutMs` 读到 `null`，而"开关默认开"那一条始终绿。
	 * 所以先钉 `configured`（配置块在不在），再钉各项参数。
	 */
	check("宿主下发了 confirm 配置块（堵掉 enabled 的假绿）", boot?.configured === true, JSON.stringify(boot));
	check("宿主下发了确认开关", boot?.enabled === true, JSON.stringify(boot?.enabled));
	check("宿主下发了确认时限", Number.isFinite(boot?.timeoutMs) && boot.timeoutMs > 0, JSON.stringify(boot?.timeoutMs));
	check("宿主下发了任务截断长度", Number.isFinite(boot?.maxTaskChars) && boot.maxTaskChars > 0, JSON.stringify(boot?.maxTaskChars));

	const controllerId = await findController();
	check("能从调试面闭包里定位 controller", controllerId !== null);
	if (controllerId === null) throw new Error("定位不到 controller，无法验证工单闸");

	/**
	 * 实验体。注意：这里**不改产品代码**，只替换三个 IO 缝（见文件头"替身策略"）。
	 */
	const experiment = `function () {
		const ctrl = this;
		return (async function () {
			const out = {};
			const spoken = [];
			const notices = [];
			const delegated = [];
			const asks = [];

			// 从**真实配置**里挑一位真专家，不硬编码（专家名单可由用户增删）。
			const workers = Array.isArray(ctrl.config?.routing?.workers) ? ctrl.config.routing.workers : [];
			const expert = workers.find(function (w) { return w.id !== 'general'; }) || null;
			const targetId = expert ? expert.id : 'general';
			const targetLabel = expert ? (expert.label || expert.id) : '';

			const origRoute = ctrl.routeFn;
			const origDelegate = ctrl.delegateFn;
			const origSpeak = ctrl.speaker.speak.bind(ctrl.speaker);
			const origNotice = ctrl.notice.bind(ctrl);
			const origAsk = ctrl.session.ask.bind(ctrl.session);
			// 保存**整个 config 引用**而不是单取 enabled：④ 会整体替换 config，
			// 还原时把引用放回去最稳（也就不必假设 confirm 一定存在）。
			const origConfig = ctrl.config;

			ctrl.routeFn = async function () {
				return { worker: targetId, task: '整理 D 盘的报表', via: 'stub' };
			};
			ctrl.delegateFn = async function (id, task) {
				delegated.push([id, task]);
				return { ok: true, openedSession: false };
			};
			// 记录 + 立即返回：见文件头"替身策略"（播报链路由 probe:wake-ack 管）。
			ctrl.speaker.speak = async function (text) {
				spoken.push(String(text ?? ''));
				return { spoken: true, reason: 'stub' };
			};
			ctrl.notice = function (text, level) {
				if (level === 'info') notices.push(String(text ?? ''));
				return origNotice(text, level);
			};
			ctrl.session.ask = async function (text) { asks.push(String(text)); return true; };

			const reset = function () {
				ctrl.discardWorkOrder('dropped', 'probe');
				ctrl.machine.state = 'active';
			};

			// ── ① 识别出目标 → **不许直接派单**，先念工单（本次需求的核心）──
			reset();
			const traceBefore = globalThis.__xfvDebug.trace().length;
			await ctrl.runCommand('帮我把 D 盘的报表整理一下');
			out.first = {
				delegated: delegated.slice(),
				asks: asks.slice(),
				spoken: spoken.slice(),
				notices: notices.slice(),
				pending: ctrl.getSnapshot().pendingWorkOrder,
				log: ctrl.workOrderLog.slice(-4),
				trace: globalThis.__xfvDebug.trace().slice(traceBefore),
				status: ctrl.machine.get(),
				echoArmed: ctrl.echoTimer !== null,
			};

			// ── ② 确认 → 这一轮真的派出去，派的是**工单里记的任务原文** ──
			spoken.length = 0;
			notices.length = 0;
			await ctrl.handleTurnCommit({ text: '确认', reason: 'silence' });
			out.confirmed = {
				delegated: delegated.slice(),
				asks: asks.slice(),
				pending: ctrl.getSnapshot().pendingWorkOrder,
				log: ctrl.workOrderLog.slice(-3),
			};

			// ── ③ 取消 → 不派 + 出声回执（用户不看屏幕）──
			delegated.length = 0;
			asks.length = 0;
			spoken.length = 0;
			reset();
			await ctrl.runCommand('帮我把 D 盘的报表整理一下');
			await ctrl.handleTurnCommit({ text: '算了，不用了', reason: 'silence' });
			out.cancelled = {
				delegated: delegated.slice(),
				asks: asks.slice(),
				spoken: spoken.slice(),
				pending: ctrl.getSnapshot().pendingWorkOrder,
				log: ctrl.workOrderLog.slice(-3),
			};

			// ── ④ 负向对照：关掉闸 → 退回**直接派单** ──
			// 这条绿了才说明①的拦截确实来自工单闸，而不是"碰巧没派"。
			//
			// ⚠️ 首版这里是「if (ctrl.config.confirm) ... enabled = false」——
			// 而当时 confirm 恰恰是 undefined（readConfig 合并白名单漏了它），
			// 于是赋值**从未执行**、闸还开着、本块也跟着红。那是同一个根因的
			// **连锁反应**，不是④本身的问题。现在先断言配置块存在，再整体替换
			// （整块替换更贴近"从宿主配置里关掉"的真实形态）。
			delegated.length = 0;
			asks.length = 0;
			reset();
			out.gateOffConfigPresent = ctrl.config.confirm !== undefined && ctrl.config.confirm !== null;
			ctrl.config = Object.assign({}, ctrl.config, { confirm: Object.assign({}, ctrl.config.confirm, { enabled: false }) });
			await ctrl.runCommand('帮我把 D 盘的报表整理一下');
			out.gateOff = {
				delegated: delegated.slice(),
				asks: asks.slice(),
				pending: ctrl.getSnapshot().pendingWorkOrder,
			};

			// ── ⑤ 唤醒分支同一条闸（三条确认入口之一）──
			// 走真实 handleFinal（唤醒 + 内联指令），再走真实提交入口。
			// 还原成宿主下发的原配置（连引用一起还原，见文件末尾）。
			ctrl.config = origConfig;
			delegated.length = 0;
			asks.length = 0;
			spoken.length = 0;
			reset();
			ctrl.machine.state = 'standby';
			ctrl.turnGate?.reset?.();
			await ctrl.handleFinal('小凤，帮我把 D 盘的报表整理一下');
			const inlineText = ctrl.turnGate?.text ?? '';
			await ctrl.handleTurnCommit({ text: inlineText, reason: 'silence' });
			out.inline = {
				inlineText: inlineText,
				delegated: delegated.slice(),
				spoken: spoken.slice(),
				pending: ctrl.getSnapshot().pendingWorkOrder,
				log: ctrl.workOrderLog.slice(-4),
			};

			// ── ⑤b 确认范围收窄：**通用路径不出工单、直接执行**（用户裁定）──
			// 把 routeFn 换成回 general，走真实 runCommand，验证它**不**进闸。
			// 反面（本次变更之前的旧行为）是它也念工单、等 20 秒 ——
			// 那样每句普通指令都会先被念一遍，助手显得又慢又啰嗦。
			delegated.length = 0;
			asks.length = 0;
			spoken.length = 0;
			const generalLogStart = ctrl.workOrderLog.length;
			reset();
			ctrl.routeFn = async function () {
				return { worker: 'general', task: '整理 D 盘的报表', via: 'stub' };
			};
			await ctrl.runCommand('帮我规划一下这周的学习安排');
			out.general = {
				delegated: delegated.slice(),
				asks: asks.length,
				spoken: spoken.slice(),
				pending: ctrl.getSnapshot().pendingWorkOrder,
				log: ctrl.workOrderLog.slice(generalLogStart),
				status: ctrl.machine.get(),
			};
			ctrl.routeFn = async function () {
				return { worker: targetId, task: '整理 D 盘的报表', via: 'stub' };
			};

			// ── ⑥ 作废入口：休眠必须把工单丢掉 ──
			reset();
			await ctrl.runCommand('帮我把 D 盘的报表整理一下');
			const beforeDrop = ctrl.getSnapshot().pendingWorkOrder !== null;
			ctrl.machine.state = 'active';
			ctrl.sleep();
			out.dropped = {
				hadOrder: beforeDrop,
				pending: ctrl.getSnapshot().pendingWorkOrder,
				log: ctrl.workOrderLog.slice(-3),
			};

			// 还原所有替身与开关。
			ctrl.routeFn = origRoute;
			ctrl.delegateFn = origDelegate;
			ctrl.speaker.speak = origSpeak;
			ctrl.notice = origNotice;
			ctrl.session.ask = origAsk;
			ctrl.config = origConfig;
			ctrl.discardWorkOrder('dropped', 'probe-end');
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
	// 核心断言：到确认之前，**有副作用的那一步一次都没发生**。
	check("① 识别出目标后 delegate 一次都没被调（这是核心）", (first.delegated ?? []).length === 0, JSON.stringify(first.delegated));
	check("① 也没直接写进会话", (first.asks ?? []).length === 0, JSON.stringify(first.asks));
	check("① 快照里挂着待确认工单", first.pending !== null && first.pending !== undefined, JSON.stringify(first.pending));
	check("① 工单同时念出了「任务」与「目标」",
		typeof first.pending?.speech === "string" && first.pending.speech.includes("整理 D 盘的报表") && first.pending.speech.includes("准备交给"),
		JSON.stringify(first.pending?.speech));
	check("① 工单被真的念出来（不是只在界面上写）", (first.spoken ?? []).length >= 1, JSON.stringify(first.spoken));
	check("① 界面提示与朗读同句（看到的等于听到的）",
		(first.notices ?? []).at(-1) === (first.spoken ?? []).at(-1), JSON.stringify({ notices: first.notices, spoken: first.spoken }));
	check("① 流水记了 asked", (first.log ?? []).some((row) => row.action === "asked"), JSON.stringify(first.log));
	/**
	 * 工单朗读**不经过播报态**：一进 `speaking` 就会关麦，而工单念完紧接着
	 * 就是用户那句「确认」—— 关麦等于把答案吞掉（V2.4.7 已为同一取舍付过学费）。
	 *
	 * ⚠️ 这条的**证明力有限，如实标注**：本探针把 `speaker.speak` 换成了
	 * 立即返回的替身，而加状态迁移的那行代码在 `askWorkOrder` 里 —— 若有人
	 * 真加了迁移，这里**能**观察到 `>speaking`；但若有人只加迁移而不动旁白
	 * 路径，本条的"读完后状态"仍然可能绿。所以它只当**防线**，不当核心证据。
	 * 核心证据是上面的 `delegate 一次都没被调`。
	 */
	check("① 工单朗读不经过播报态（否则会关麦吞掉「确认」）",
		!(first.trace ?? []).some((t) => String(t).includes(">speaking")) && first.status === "active",
		JSON.stringify({ trace: first.trace, status: first.status }));

	const confirmed = out.confirmed ?? {};
	check("② 确认后 delegate 被调了一次", (confirmed.delegated ?? []).length === 1, JSON.stringify(confirmed.delegated));
	check("② 派出去的是**任务原文**（不是截断过的朗读文案）", confirmed.delegated?.[0]?.[1] === "整理 D 盘的报表", JSON.stringify(confirmed.delegated));
	check("② 确认后工单清掉了", confirmed.pending === null, JSON.stringify(confirmed.pending));
	check("② 流水记了 dispatched", (confirmed.log ?? []).some((row) => row.action === "dispatched"), JSON.stringify(confirmed.log));

	const cancelled = out.cancelled ?? {};
	check("③ 取消后不派单", ((cancelled.delegated ?? []).length === 0 && (cancelled.asks ?? []).length === 0), JSON.stringify(cancelled));
	check("③ 取消后工单清掉了", cancelled.pending === null, JSON.stringify(cancelled.pending));
	check("③ 流水记了 cancelled", (cancelled.log ?? []).some((row) => row.action === "cancelled"), JSON.stringify(cancelled.log));
	check("③ 出声回了执", String((cancelled.spoken ?? []).at(-1) ?? "").includes("不派"), JSON.stringify(cancelled.spoken));

	const gateOff = out.gateOff ?? {};
	check("④ 关闸前确认块存在（否则关闸无效，本对照会假红）", out.gateOffConfigPresent === true, JSON.stringify(out.gateOffConfigPresent));
	check("④ 关掉闸后 delegate 被直接调（与①正好相反）",
		(gateOff.delegated ?? []).length + (gateOff.asks ?? []).length === 1, JSON.stringify(gateOff));
	check("④ 关掉闸后不生成工单", gateOff.pending === null, JSON.stringify(gateOff.pending));

	const inline = out.inline ?? {};
	check("⑤ 唤醒分支：内联指令被完整保留（没被旁白吞掉）", String(inline.inlineText ?? "").includes("报表"), JSON.stringify(inline.inlineText));
	check("⑤ 唤醒分支：指令进闸后也不直接派单", (inline.delegated ?? []).length === 0, JSON.stringify(inline.delegated));
	check("⑤ 唤醒分支：生成了工单并念了出来", (inline.pending !== null && inline.pending !== undefined) && (inline.spoken ?? []).length >= 1, JSON.stringify({ pending: inline.pending, spoken: inline.spoken }));

	const general = out.general ?? {};
	/**
	 * ⑤b 本次变更的**核心**：通用（general）路径**不进闸**。
	 *
	 * 用户裁定把确认范围收窄为「仅专家」—— 通用 / 语音助手自己的任务直接
	 * 执行，不再念工单、不再等 20 秒。这条断言在**改回宽范围**（V2.4.8 首版
	 * 行为）时必须变红，否则它测的其实是"碰巧没出工单"。
	 */
	check("⑤b 通用路径：**不**生成工单（用户裁定只对专家确认）", general.pending === null || general.pending === undefined, JSON.stringify(general.pending));
	check("⑤b 通用路径：零旁白（没念工单）", (general.spoken ?? []).length === 0, JSON.stringify(general.spoken));
	check("⑤b 通用路径：也没走委托", (general.delegated ?? []).length === 0, JSON.stringify(general.delegated));
	check("⑤b 通用路径：流水里没有 asked", !(general.log ?? []).some((row) => row.action === "asked"), JSON.stringify(general.log));

	const dropped = out.dropped ?? {};
	check("⑥ 休眠前确实有工单（否则这条对照无意义）", dropped.hadOrder === true, JSON.stringify(dropped.hadOrder));
	check("⑥ 休眠把工单一并丢掉", dropped.pending === null, JSON.stringify(dropped.pending));
	check("⑥ 流水记了 dropped", (dropped.log ?? []).some((row) => row.action === "dropped"), JSON.stringify(dropped.log));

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
console.log("\n工单确认闸真浏览器回归通过（V2.4.9：范围仅专家）");
