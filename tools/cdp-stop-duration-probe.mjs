/**
 * 真浏览器验证「停止时长」选项：面板渲染 → 切档即时生效 → 刷新保留 → 跟随配置回退。
 *
 * 用法：node tools/cdp-stop-duration-probe.mjs [url] [等待秒数]
 * URL 省略时按 mtime 从启动日志/状态文件取 token（不回显）。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9341;
const HERE = "C:/Users/xqz19/WorkBuddy/DSH_dev/dsh-voice-assistant/tools";
const KEY = "xfv:v1:stop-silence-ms";

/** 从最近更新的日志/状态文件里取带 token 的 URL，不打印 token。 */
function discoverUrl() {
	const candidates = [join(HERE, "_dsh-live.log"), join(HERE, "_dsh-serve.log"), join(HERE, "_dsh-serve.json")];
	const usable = [];
	for (const path of candidates) {
		try {
			usable.push({ path, time: statSync(path).mtimeMs, text: readFileSync(path, "utf8") });
		} catch {
			// 文件不存在：跳过。
		}
	}
	usable.sort((a, b) => b.time - a.time);
	for (const item of usable) {
		const token = /token=([A-Za-z0-9_-]+)/.exec(item.text)?.[1];
		if (token !== undefined) return `http://127.0.0.1:3080/?token=${token}`;
		if (item.path.endsWith(".json")) {
			try {
				const url = JSON.parse(item.text).url;
				if (typeof url === "string" && url.startsWith("http")) return url;
			} catch {
				// 坏 JSON：继续找下一个。
			}
		}
	}
	return null;
}

const first = process.argv[2];
const hasUrl = typeof first === "string" && /^https?:\/\//i.test(first);
const url = hasUrl ? first : process.env.DSH_URL ?? discoverUrl();
if (url === null || url === undefined) {
	console.error("没找到可用 URL：请先启动 DSH，或显式传入 <url>");
	process.exit(2);
}
const waitSeconds = Number((hasUrl ? process.argv[3] : process.argv[2]) ?? 15);

const profileDir = mkdtempSync(join(tmpdir(), "dsh-stopsil-"));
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
	for (let attempt = 0; attempt < 50; attempt += 1) {
		try {
			const response = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
			const page = (await response.json()).find((item) => item.type === "page");
			if (page !== undefined) return page;
		} catch {
			// 端口还没起。
		}
		await sleep(200);
	}
	throw new Error("Chrome 调试端口未就绪");
}

const failures = [];
const check = (label, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push(`${label}: ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
	console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

try {
	const page = await target();
	const socket = new WebSocket(page.webSocketDebuggerUrl);
	const pending = new Map();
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
		}
	});
	await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
	await send("Runtime.enable");
	await send("Page.enable");
	await send("Page.navigate", { url });
	await sleep(waitSeconds * 1000);

	const evaluate = async (expression) => {
		const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		return result?.result?.value;
	};

	// ① 宿主下发的 3 秒基准 + 调试面三值
	const boot = JSON.parse((await evaluate(`JSON.stringify({
		cfg: globalThis.__VOICE_ASSISTANT_CONFIG__?.turn?.silenceMs ?? null,
		debug: globalThis.__xfvDebug?.stopDuration?.() ?? null,
	})`)) ?? "{}");
	check("宿主下发静音阈值 3 秒", boot.cfg, 3000);
	check("调试面报出基准 3 秒", boot.debug?.baseMs, 3000);
	check("未选过时生效值等于基准", boot.debug?.effectiveMs, 3000);
	check("未选过时偏好为空", boot.debug?.preferenceMs, null);

	// ② 面板渲染：下拉框与五个档位
	await evaluate(`(() => {
		const orb = document.querySelector('.xfv-orb');
		if (orb) orb.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 700, clientY: 400 }));
		return true;
	})()`);
	await sleep(900);
	const panel = JSON.parse((await evaluate(`JSON.stringify((() => {
		const sel = document.querySelector('.xfv-panel [data-xfv="stop-duration"]');
		if (!sel) return { found: false };
		return {
			found: true,
			value: sel.value,
			options: [...sel.options].map(o => o.value),
			label: sel.closest('.xfv-asr-row')?.textContent ?? '',
		};
	})())`)) ?? "{}");
	check("面板出现停止时长选择器", panel.found, true);
	check("下拉含跟随配置 + 4 档", panel.options, ["0", "3000", "5000", "8000", "10000"]);
	check("默认选中跟随配置", panel.value, "0");

	// ③ 切到 5 秒：TurnGate、调试面、localStorage 三处同时更新
	await evaluate(`(() => {
		const sel = document.querySelector('.xfv-panel [data-xfv="stop-duration"]');
		if (!sel) return false;
		sel.value = '5000';
		sel.dispatchEvent(new Event('change', { bubbles: true }));
		return true;
	})()`);
	await sleep(700);
	const selected = JSON.parse((await evaluate(`JSON.stringify({
		debug: globalThis.__xfvDebug?.stopDuration?.() ?? null,
		turn: globalThis.__xfvDebug?.turn?.() ?? null,
		stored: (() => { try { return localStorage.getItem('${KEY}'); } catch { return null; } })(),
		row: [...document.querySelectorAll('.xfv-panel .xfv-row')].find(r => r.textContent.includes('完成判据'))?.textContent ?? '',
	})`)) ?? "{}");
	check("切档后生效值 5 秒", selected.debug?.effectiveMs, 5000);
	check("切档后 TurnGate 同步", selected.turn?.silenceMs, 5000);
	check("偏好已落 localStorage", selected.stored, "5000");
	check("面板完成判据行同步", selected.row.includes("静音 5 秒提交"), true);

	// ④ 刷新后偏好仍在（不是只活在当前内存）
	await send("Page.reload", { ignoreCache: false });
	await sleep(waitSeconds * 1000);
	const reloaded = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.stopDuration?.() ?? null)`)) ?? "null");
	check("刷新后仍为 5 秒", reloaded?.effectiveMs, 5000);
	check("刷新后偏好仍是 5 秒", reloaded?.preferenceMs, 5000);

	// ⑤ 「跟随配置」退回宿主值（不是退回写死的默认）
	await evaluate(`globalThis.__xfvDebug?.setStopDuration?.('config')`);
	await sleep(600);
	const reset = JSON.parse((await evaluate(`JSON.stringify({
		debug: globalThis.__xfvDebug?.stopDuration?.() ?? null,
		turn: globalThis.__xfvDebug?.turn?.() ?? null,
		stored: (() => { try { return localStorage.getItem('${KEY}'); } catch { return null; } })(),
	})`)) ?? "{}");
	check("跟随配置回到宿主 3 秒", reset.debug?.effectiveMs, 3000);
	check("跟随配置清掉偏好", reset.debug?.preferenceMs, null);
	check("跟随配置同步 TurnGate", reset.turn?.silenceMs, 3000);
	check("跟随配置删除 localStorage 键", reset.stored, null);
} catch (error) {
	failures.push(`探针异常: ${error?.message ?? String(error)}`);
}

console.log("\n=== 结果 ===");
if (failures.length > 0) {
	console.log(`${failures.length} 项失败:`);
	for (const failure of failures) console.log(`  - ${failure}`);
	process.exitCode = 1;
} else {
	console.log("停止时长选项真机验证通过");
}
chrome.kill();
await sleep(800);
try {
	rmSync(profileDir, { recursive: true, force: true });
} catch {
	// Windows 上 chrome 子进程可能短暂锁住 Crashpad 文件，忽略清理失败。
}
