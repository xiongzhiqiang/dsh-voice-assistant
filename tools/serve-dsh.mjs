/**
 * 常驻启动 DSH 并**保持存活**，直到被显式停掉。
 *
 * ## 为什么需要它（与 `start-dsh.mjs` / `run-live.mjs` 的分工）
 *
 * 本机有一条硬约束：**Bash 工具调用结束时，会收掉该调用派生的整棵进程树**。
 * 于是三种起法各有分工：
 *
 * | 脚本 | 用途 | 能不能活过调用 |
 * |---|---|---|
 * | `run-live.mjs` | 「起 DSH → 跑一个验证脚本 → 收尾」一条龙 | 不需要活过（同进程内跑完） |
 * | `start-dsh.mjs` | 早期尝试用 `detached` 常驻 | **不能**（实测：报了就绪，调用一结束端口就没了） |
 * | 本脚本 | 真正常驻，供人打开浏览器用 | **能** —— 前提是**以后台任务方式运行** |
 *
 * 关键差别不在 `detached`，而在**由谁持有它**：`detached` 只是脱开父进程组，
 * 但本机的回收是按进程树做的，脱开了照样被收。只有当它挂在一个**由宿主托管的
 * 后台任务**上（`run_in_background`）时，才不会被那次调用带下去。
 *
 * ## 它做什么
 *
 * 1. 起 DSH（剔掉大小写重复的代理变量 —— 本机 `HTTP_PROXY`/`http_proxy` 会撞车）；
 * 2. 等端口就绪，把 token 与**可直接打开的 URL** 打到磁盘（`_dsh-serve.json`）+ stdout；
 * 3. **不退出**，一直挂着（每 10s 打一次心跳），直到进程被杀。
 *
 * ## 怎么用
 *
 * 以**后台任务**方式跑（在支持后台执行的工具里标 `run_in_background`），
 * 然后另起一次调用读 `tools/_dsh-serve.json` 拿 URL。
 * 停：按任务 id 停掉即可（本机建议再确认 3080 无监听）。
 *
 * 用法：`node tools/serve-dsh.mjs`
 */
import { spawn } from "node:child_process";
import { openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const BIN = "C:/Users/xqz19/.dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js";
const LOG = join(HERE, "_dsh-serve.log");
const ERR = join(HERE, "_dsh-serve.err");
const STATE = join(HERE, "_dsh-serve.json");

// 子进程环境：剔掉大小写重复的代理变量（本机 PowerShell/环境块对此敏感）。
const env = { ...process.env };
delete env.HTTP_PROXY;
delete env.HTTPS_PROXY;
for (const key of Object.keys(env)) {
	if (/^https?_proxy$/i.test(key) && key !== key.toUpperCase()) delete env[key];
}

/**
 * 端口占用预检 —— **必须在 spawn 之前**。
 *
 * ⚠️ 为什么这条不能省（真机踩过，比"慢"严重得多）：`probe()` 只看"3080 有没有人应答"，
 * **分辨不出应答者是不是我起的这个子进程**。于是起第二个实例时：
 * 子进程因 `EADDRINUSE` 起不来 → `probe()` 探到的却是**已在跑的那个实例**、返回 401
 * → 被当成"我自己就绪了" → `publish()` 把状态文件**覆盖成我这个死进程的 pid + 空
 * token**（`readToken()` 读的是本脚本刚 `w` 掉的、空的新日志）。
 * 结果：盘上留着一份**冒充当前值的过期状态**，浏览器类脚本照读 → 拿到死 pid/空 token。
 * 与铁律 16 同族且更隐蔽：那里是"超时误判"，这里是**"探测到别人应答"误判**。
 * 守则不变 —— **任何"探测→发布"分支都要问：我发布的是不是我自己的状态？**
 *
 * 所以：**端口已有人监听就直接退出，且一个字节都不碰状态文件**（保留现有实例的真状态）。
 * 注意 `probe` 是函数声明（有提升），故可在此处先于其定义调用。
 */
const occupied = await probe();
if (occupied !== null) {
	console.error(`3080 端口已被占用（应答 ${occupied}）—— 已有实例在跑，本次不启动、不改状态文件。`);
	try {
		const current = JSON.parse(readFileSync(STATE, "utf8"));
		console.error(`现有实例 pid ${current.pid}，URL：${current.url || "(状态文件里没有 URL)"}`);
		console.error("要换成新的，先停掉旧实例（按后台任务 id 停，并确认 3080 无监听）再跑本脚本。");
	} catch {
		console.error(`（状态文件 ${STATE} 读不到或不是合法 JSON。）`);
	}
	process.exit(2);
}

const out = openSync(LOG, "w");
const err = openSync(ERR, "w");
console.log("启动 DSH（常驻模式）…");
const dsh = spawn(NODE, [BIN, "--profile", "web", "--no-open"], {
	stdio: ["ignore", out, err],
	env,
});

/** 探测端口是否已监听（TCP 层：DSH 没注册 `/health`，看 HTTP 状态会假绿）。 */
async function probe() {
	try {
		const response = await fetch("http://127.0.0.1:3080/", { signal: AbortSignal.timeout(2500) });
		return response.status;
	} catch {
		return null;
	}
}

/**
 * 从启动日志里取 token（按 mtime 直接读本脚本自己的日志，不用猜文件名）。
 *
 * ⚠️ **时序**：DSH 是先监听端口、**再**打印那行 `dsh web: …?token=…`。
 * 所以"探测到就绪"的瞬间日志里可能还没有 token（实测踩过：状态文件
 * 里 `token: ""`、URL 退化成不带 token 的形式）。就绪后要**有界重试**。
 *
 * @param timeoutMs - 最多等多久。
 * @returns token，或空串。
 */
async function readToken(timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const text = readFileSync(LOG, "utf8");
			const match = /token=([A-Za-z0-9_-]+)/.exec(text);
			if (match) return match[1];
		} catch {
			// 日志还没建。
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return "";
}

/**
 * 就绪等待上限。
 *
 * ⚠️ **不要**改小，更**不要**超时即判失败：V2.5 之后宿主冷启动（建任务库、
 * 注册记忆、拉 LLM 模型目录且**外网抖动时带重试**）实测会**超过 90 秒**。
 * 早先写死 90s，后果是「DSH 其实已经起来了，脚本却报没就绪、置退出码 1、
 * 连状态文件都没写」—— 真机踩到，误判比慢等代价大得多。
 */
const READY_TIMEOUT_MS = 300000;

/** 写状态文件并把可直接打开的 URL 打出来（就绪即刻、迟到就绪补写，共用一份）。 */
async function publish(status) {
	const token = await readToken();
	const url = token === "" ? "http://127.0.0.1:3080/" : `http://127.0.0.1:3080/?token=${token}`;
	writeFileSync(STATE, `${JSON.stringify({ pid: dsh.pid, port: 3080, status, token, url, at: new Date().toISOString() }, null, 2)}\n`, "utf8");
	console.log(`DSH 已就绪（pid ${dsh.pid}，首页 ${status}）`);
	console.log(`打开这个 URL：${url}`);
	console.log(`状态文件：${STATE}`);
}

const deadline = Date.now() + READY_TIMEOUT_MS;
let status = null;
while (Date.now() < deadline) {
	await new Promise((resolve) => setTimeout(resolve, 1500));
	status = await probe();
	if (status !== null) break;
	if (dsh.exitCode !== null) break;
}

let announced = status !== null;
if (status !== null) await publish(status);
if (status === null) {
	// 到点还没就绪 ≠ 失败：子进程还活着，就继续等（心跳里补探测 + 补写状态）。
	// 只有**子进程真的退出**才判失败 —— 那才是"起不来"。
	console.error(`${READY_TIMEOUT_MS / 1000}s 内没等到 3080 就绪（exit=${dsh.exitCode}）—— 继续等，不误判失败`);
	try {
		console.error("stdout:", readFileSync(LOG, "utf8").slice(-1000) || "(空)");
		console.error("stderr:", readFileSync(ERR, "utf8").slice(-1000) || "(空)");
	} catch {
		// 读不到就算了。
	}
}

// 心跳：让人能从日志确认它还活着（同时把进程钉住）。
// 迟到就绪时也在这里补探、补写状态文件 —— 慢启动不该留下一个空的 pid/token。
let beat = 0;
setInterval(async () => {
	beat += 1;
	const code = dsh.exitCode;
	if (code !== null) {
		console.log(`[心跳 ${beat}] DSH 已退出（code ${code}）`);
		process.exit(1);
	}
	if (!announced) {
		const probeStatus = await probe();
		if (probeStatus !== null) {
			announced = true;
			await publish(probeStatus);
			status = probeStatus;
		}
		return;
	}
	if (beat % 6 === 0) console.log(`[心跳 ${beat}] 仍在运行（端口 ${status}）`);
}, 10000);
