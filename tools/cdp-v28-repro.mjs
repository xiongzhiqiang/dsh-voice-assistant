#!/usr/bin/env node
/**
 * V2.8 复现探针：拿**用户实测的原话**去撞网关，看它到底挡在哪里。
 *
 * 用户反馈：
 *   ① 「播报的时候打不断，打断后反应迟钝（只显示『已停下，请讲』，没有接收到
 *      我打断它的语音，比如『换一个』『讲正事』）」
 *   ② 「语音接收比较慢，前几个语音会漏掉」
 *
 * ## 做法：不猜，直接把原话喂进真实 `handleFinal`
 *
 * 用 `forceState("speaking")` 把状态摆好（它**不触发 `onTransition`**，所以
 * `bargeArmUntil` 保持 0、时间窗不会干扰 —— 这一轮只想单独看**资格判据**），
 * 然后 `feed(原话)`，读三样东西：
 *   1. 状态有没有离开 `speaking`（= 打没打断）；
 *   2. `bargeRejectedLog` 有没有新增（= 被哪条判据挡的、净化后几个字）；
 *   3. `turnGate` 里有没有攒下这句话（= 打断成功之后，话有没有真的被受理）。
 *
 * 第 3 条是"反应迟钝"的关键：只显示「已停下，请讲」却没收下这句话，
 * 就是**既没打断、也没受理**，用户只能再说一遍。
 *
 * 用 `at >= 本次起点` 的时间戳过滤流水，而不是数长度 —— `bargeRejectedLog`
 * 上限 12 条，跑八轮就会 `shift`，数长度必然错。
 *
 * 用法：`node tools/cdp-v28-repro.mjs [url]`。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9365;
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

const profile = mkdtempSync(join(tmpdir(), "xfv-repro-"));
const chrome = spawn(CHROME, [
	`--remote-debugging-port=${PORT}`,
	`--user-data-dir=${profile}`,
	"--headless=new",
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-gpu",
	"--autoplay-policy=no-user-gesture-required",
	"--use-fake-ui-for-media-stream",
	url,
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function cdpTargets() {
	for (let i = 0; i < 60; i += 1) {
		try {
			const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
			const list = await res.json();
			const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
			if (page !== undefined) return page;
		} catch {
			// 还没起来
		}
		await sleep(500);
	}
	throw new Error("CDP 连不上");
}

const target = await cdpTargets();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
	ws.addEventListener("open", resolve, { once: true });
	ws.addEventListener("error", reject, { once: true });
});
let seq = 0;
const pending = new Map();
ws.addEventListener("message", (event) => {
	const msg = JSON.parse(event.data);
	if (msg.id !== undefined && pending.has(msg.id)) {
		const { resolve, reject } = pending.get(msg.id);
		pending.delete(msg.id);
		if (msg.error) reject(new Error(JSON.stringify(msg.error)));
		else resolve(msg.result);
	}
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
	seq += 1;
	pending.set(seq, { resolve, reject });
	ws.send(JSON.stringify({ id: seq, method, params }));
});
async function evaluate(expression) {
	const result = await send("Runtime.evaluate", {
		expression: `(async () => { ${expression} })()`,
		awaitPromise: true,
		returnByValue: true,
	});
	if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
	return result.result?.value;
}

let cleanedUp = false;
function cleanup() {
	if (cleanedUp) return;
	cleanedUp = true;
	try { ws.close(); } catch { /* ignore */ }
	try { chrome.kill(); } catch { /* ignore */ }
	try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}

try {
	await send("Runtime.enable");
	await sleep(2500);
	let ready = false;
	for (let i = 0; i < 40; i += 1) {
		ready = await evaluate("return Boolean(globalThis.__xfvDebug && globalThis.__xfvDebug.bargeInfo);");
		if (ready === true) break;
		await sleep(500);
	}
	if (ready !== true) throw new Error("bundle 没挂 __xfvDebug.bargeInfo");

	const gate = await evaluate("return { minChars: globalThis.__xfvDebug.bargeInfo().minChars };");
	console.log(`== 生效门槛：bargeMinChars=${gate.minChars} ==\n`);
	// ⚠️ 把静音阈值临时抬到 5 秒（**合法档位**：500/1000/2000/3000/5000）：
	// 默认 500ms 会在我们的观测窗口内**先把片段提交掉**，于是 `pending` 归 false、
	// 看起来像"没受理"，其实只是"已经提交了"。传非合法档位会被归一化成 null
	// 并回落宿主基准值（我第一次传 6000 就踩了这个），等于没改。
	await evaluate("globalThis.__xfvDebug.setStopDuration(5000); return true;");

	// ── 症状①：播报期说下面这些话 ─────────────────────────────────────
	const CASES = [
		"换一个", "讲正事", "换一下", "重来", "不对", "说说别的", "讲重点",
		"等一下，我说的是别的",   // 对照：V2.7 声称能打断的
		"停",                     // 对照：提示词豁免
	];
	let bugCount = 0;
	for (const text of CASES) {
		// 每轮先把门槛里的旧片段清干净，否则"上一句还在攒"会让本轮看起来也受理了。
		await evaluate("globalThis.__xfvDebug.submit(); return true;");
		await sleep(120);
		const t0 = await evaluate(`
			const d = globalThis.__xfvDebug;
			d.forceState("speaking");
			return Date.now();
		`);
		await sleep(60);
		await evaluate(`globalThis.__xfvDebug.feed(${JSON.stringify(text)}); return true;`);
		await sleep(650);
		const out = await evaluate(`
			const d = globalThis.__xfvDebug;
			const info = d.bargeInfo();
			const turn = d.turn();
			const fresh = info.rejected.filter((row) => row.at >= ${t0});
			const last = fresh.at(-1) ?? null;
			return {
				status: info.status,
				rejReason: last?.reason ?? null,
				rejChars: last?.chars ?? null,
				pending: turn.pending,
				pendingText: turn.text,
				fragments: turn.fragments,
			};
		`);
		const interrupted = out.status === "active";
		// 受理的判据是"这句话真的进了本轮累积"。
		const captured = out.pendingText.includes(text);
		const ok = interrupted && captured;
		if (!ok) bugCount += 1;
		console.log(
			`${ok ? "OK " : "BUG"} 「${text}」` +
			`→ 打断=${interrupted ? "是" : "否"}` +
			` 是否受理这句话=${captured ? `是("${out.pendingText}")` : "否"}` +
			`｜拒绝原因=${out.rejReason ?? "-"} 净化字数=${out.rejChars ?? "-"}` +
			`｜片段数=${out.fragments} 累积="${out.pendingText}"`,
		);
	}

	console.log(`\n症状①小结：${bugCount}/${CASES.length} 条"打不断或没受理"。`);

	// ── 症状②：连说几句，看门槛有没有丢前几句 ────────────────────────
	await evaluate(`globalThis.__xfvDebug.forceState("active"); return true;`);
	for (const line of ["帮我打开项目文件夹", "然后把日志也带上", "最后再建一个子目录"]) {
		await evaluate(`globalThis.__xfvDebug.feed(${JSON.stringify(line)}); return true;`);
		await sleep(140);
	}
	await sleep(200);
	const multi = await evaluate(`
		const d = globalThis.__xfvDebug;
		const t = d.turn();
		return { pending: t.pending, fragments: t.fragments, text: t.text, trace: d.trace(12) };
	`);
	console.log(`\n症状②（连说三句）：pending=${multi.pending} 片段数=${multi.fragments} 累积="${multi.text}"`);
	console.log(`  状态轨迹：${multi.trace.join(" ")}`);

	// ── 引擎侧：识别在途时会不会整段丢（busy 门）────────────────────
	const engine = await evaluate(`
		const d = globalThis.__xfvDebug;
		return { engine: d.snapshot().engine, segments: (d.asrLog() ?? []).length };
	`);
	console.log(`\n识别引擎：${engine.engine}；识别流水 ${engine.segments} 条`);
} catch (error) {
	console.error("复现探针异常：", error?.message ?? error);
} finally {
	cleanup();
}
console.log("\n复现完毕。");
