#!/usr/bin/env node
/**
 * V2.7 真浏览器回归：`npm run probe:v27`。
 *
 * 单测证明的是模块逻辑；这一支证明**构建产物真的把新钩子接上了、宿主真的
 * 把新配置下发了** —— 两者是本项目最容易出现"看着正常但静默失效"的地方
 * （`readConfig()` 白名单漏挂过 `confirm`，见 README）。
 *
 * 覆盖三件事，各自对应一条 V2.7 需求：
 *   ① 打断资格（需求"别被环境打断"）：bundle 里有 `bargeInfo`，真浏览器里
 *      噪声片段（「嗯。」）**不打断**播报、真插话**能打断**，且被挡的进
 *      `bargeRejectedLog`（带 reason，可排障）；
 *   ② 本地规则库（需求"思考更快"）：bundle 里有 `smallTalkInfo`，`configured`
 *      为 true（证明 `runtime.js` 白名单**没漏挂** —— 漏挂时它会静默失效），
 *      且 `feed("你好")` 真的被本地接住（`log` 有记录、`enabled` 为真）；
 *   ③ SenseVoice fp32（需求"识别更准"）：这一条不查浏览器，直接查宿主
 *      `/api/asr/status` 的 `sensevoice.precision === "fp32"`（识别在宿主侧）。
 *
 * 全程只替 IO 缝：不碰真实麦克风，用 `__xfvDebug.feed()` 把文本送进真实
 * `handleFinal`；播报光标用 `seedSpokenChunk()` 直接摆好，不等 TTS 真的念。
 *
 * 用法：`node tools/cdp-v27-probe.mjs [url]`（不给 url 就读 `_dsh-serve.json`）。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9361;
const HERE = "C:/Users/xqz19/WorkBuddy/DSH_dev/dsh-voice-assistant/tools";
const STATE = join(HERE, "_dsh-serve.json");

let url = process.argv[2];
let state = null;
if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
	state = JSON.parse(readFileSync(STATE, "utf8"));
	url = state.url ?? `http://127.0.0.1:${state.port ?? 3080}/`;
	if (!/token=/.test(url) && typeof state.token === "string" && state.token !== "") {
		url += `${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(state.token)}`;
	}
}

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── ③ SenseVoice fp32：宿主侧状态（不需要浏览器）────────────────────
if (state !== null) {
	const base = `http://127.0.0.1:${state.port ?? 3080}`;
	const res = await fetch(`${base}/plugins/dsh-voice-assistant/api/asr/status`, {
		headers: { Authorization: `Bearer ${state.token}` },
	}).catch((error) => ({ ok: false, error }));
	if (res.ok === true) {
		const body = await res.json();
		check("fp32：识别精度是 fp32", body.sensevoice?.precision, "fp32");
		check("fp32：模型名标了 fp32", body.sensevoice?.model, "SenseVoice Small fp32");
		check("fp32：SenseVoice 可用", body.sensevoice?.available, true);
		check("fp32：清单里是 model.onnx（不是 int8）", body.sensevoice?.files?.[0]?.key, "model.onnx");
		check("fp32：全部文件校验通过", body.sensevoice?.files?.every((f) => f.ok === true), true);
	} else {
		failures.push({ name: "fp32：宿主 ASR 状态接口不可达", actual: String(res.error ?? res.status), expected: "200" });
		console.log("FAIL fp32：宿主 ASR 状态接口不可达，跳过这三条");
	}
} else {
	console.log("（给了外部 url，跳过宿主 ASR 状态检查）");
}

// ── 起浏览器 ──────────────────────────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), "xfv-v27-"));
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
	throw new Error("CDP 连不上（Chrome 没起来？）");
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

/** 在页面里求值（返回 JSON 化结果）。 */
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

	// 等前端把 __xfvDebug 挂上（bundle 加载完才有）。
	let ready = false;
	for (let i = 0; i < 40; i += 1) {
		ready = await evaluate("return Boolean(globalThis.__xfvDebug && globalThis.__xfvDebug.bargeInfo);");
		if (ready === true) break;
		await sleep(500);
	}
	check("bundle：__xfvDebug.bargeInfo 已暴露（新模块打进产物了）", ready, true);
	if (ready !== true) throw new Error("bundle 没把 __xfvDebug 挂上，后续断言无意义");

	// ── ① 打断资格 ────────────────────────────────────────────────────
	const info = await evaluate("return globalThis.__xfvDebug.bargeInfo();");
	check("bargeInfo：读到门槛 minChars", info?.minChars, 4);
	check("bargeInfo：带 rejected 流水字段", Array.isArray(info?.rejected), true);

	// 造一段"播报中"：直接用调试面把状态摆好（不碰真实麦克风与 TTS）。
	const setup = await evaluate(`
		const d = globalThis.__xfvDebug;
		return {
			hasSeed: typeof d.seedSpokenChunk === "function",
			hasFeed: typeof d.feed === "function",
			hasForce: typeof d.forceState === "function",
			hasRemember: typeof d.remember === "function",
		};
	`);
	check("调试面：有 seedSpokenChunk（摆播报光标）", setup?.hasSeed, true);
	check("调试面：有 feed（把文本送进 handleFinal）", setup?.hasFeed, true);
	check("调试面：有 forceState（直接摆状态机）", setup?.hasForce, true);
	check("调试面：有 remember（登记助手说过的话）", setup?.hasRemember, true);

	// 噪声片段：不该打断播报。
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.forceState("speaking");
		return true;
	`);
	await sleep(300);
	const before = await evaluate(`
		const d = globalThis.__xfvDebug;
		return { rejected: d.bargeInfo().rejected.length, status: d.bargeInfo().status };
	`);
	check("前置：确实在播报态", before.status, "speaking");
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.feed("嗯。");
		return true;
	`);
	await sleep(600);
	const afterNoise = await evaluate(`
		const d = globalThis.__xfvDebug;
		const info = d.bargeInfo();
		const last = info.rejected.at(-1) ?? null;
		return { rejected: info.rejected.length, reason: last?.reason ?? null, from: last?.from ?? null, status: info.status, log: info.log.length };
	`);
	check("噪声「嗯。」：留下了拒绝流水（证明判据真的跑了）", afterNoise.rejected > before.rejected, true);
	check("噪声「嗯。」：拒绝原因是 too-short", afterNoise.reason, "too-short");
	check("噪声「嗯。」：流水标明来自播报期", afterNoise.from, "speaking");
	check("噪声「嗯。」：状态仍是播报（没被打断）", afterNoise.status, "speaking");
	check("噪声「嗯。」：没记成真打断", afterNoise.log, 0);

	// 真插话：必须具备打断能力（负向对照 —— 别把功能一起关掉）。
	const beforeReal = await evaluate(`
		const d = globalThis.__xfvDebug;
		d.forceState("speaking");
		return d.bargeInfo().rejected.length;
	`);
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.feed("等一下，我说的是另一个");
		return true;
	`);
	await sleep(800);
	const afterReal = await evaluate(`
		const d = globalThis.__xfvDebug;
		const info = d.bargeInfo();
		return { rejected: info.rejected.length, status: info.status, log: info.log.length };
	`);
	check("真插话：没有新增拒绝流水（够格打断）", afterReal.rejected, beforeReal);
	check("真插话：确实打断了（状态进正在听）", afterReal.status, "active");
	check("真插话：记了真打断流水", afterReal.log > 0, true);

	// 提示词豁免：「停」只有 1 个字，但必须能打断（本会话抓出的接线缺陷）。
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.forceState("speaking");
		return true;
	`);
	await sleep(300);
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.feed("停");
		return true;
	`);
	await sleep(800);
	const afterCue = await evaluate(`
		const d = globalThis.__xfvDebug;
		const info = d.bargeInfo();
		return { status: info.status, lastRejected: info.rejected.at(-1)?.text ?? null };
	`);
	check("提示词「停」：单字仍能打断（豁免生效）", afterCue.status, "active");

	// ── ② 本地规则库 ──────────────────────────────────────────────────
	const st0 = await evaluate("return globalThis.__xfvDebug.smallTalkInfo();");
	check("smallTalkInfo：已暴露（新模块打进产物了）", st0 !== null && st0 !== undefined, true);
	check("smallTalkInfo：configured 为 true（白名单没漏挂）", st0?.configured, true);
	check("smallTalkInfo：默认开启", st0?.enabled, true);
	check("smallTalkInfo：带 log 流水字段", Array.isArray(st0?.log), true);

	const beforeLog = (st0?.log ?? []).length;
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.forceState("active");
		d.feed("你好");
		return true;
	`);
	await sleep(1200);
	const st1 = await evaluate("return globalThis.__xfvDebug.smallTalkInfo();");
	check("规则库：说「你好」被本地接住（命中流水有记录）", (st1?.log ?? []).length > beforeLog, true);
	check("规则库：命中 id 是 greeting", st1?.log?.at(-1)?.id, "greeting");

	// 负向对照：真指令**不能**被规则库吞掉（这是最坏失败）。
	const beforeLog2 = (st1?.log ?? []).length;
	await evaluate(`
		const d = globalThis.__xfvDebug;
		d.forceState("active");
		d.feed("你好，帮我查一下任务 7");
		return true;
	`);
	await sleep(1500);
	const st2 = await evaluate("return globalThis.__xfvDebug.smallTalkInfo();");
	check("规则库：带真指令的「你好，帮我…」没被本地接住", (st2?.log ?? []).length, beforeLog2);
} catch (error) {
	failures.push({ name: "探针执行异常", actual: String(error?.message ?? error), expected: "无异常" });
	console.error("探针异常：", error?.message ?? error);
} finally {
	cleanup();
}

console.log("");
if (failures.length > 0) {
	console.error(`${failures.length} 项失败：`);
	for (const row of failures) console.error(" -", row.name, JSON.stringify(row.actual), "≠", JSON.stringify(row.expected));
	process.exit(1);
}
console.log("V2.7 真机回归全部通过 ✓");
