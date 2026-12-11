/**
 * 真机验证「轮次门槛」与「回声抑制」两条需求（浏览器内跑，不碰麦克风）。
 *
 * ## 为什么必须真机跑
 *
 * 这两条需求的判据都长在 `handleFinal` 这条真实路径上：识别片段进来 → 回声
 * 过滤 → 攒进 `TurnGate` → 静音到点才 `runCommand`。纯逻辑测试（tests/）只
 * 验证了 `TurnGate` / `EchoGuard` 两个类本身，验证不了"控制器有没有把它接上、
 * 接线是否漏了状态分支"。这里用无头 Chrome 打开真页面，调 `__xfvDebug.feed()`
 * 模拟"识别到一段话"，直接观察门槛有没有按阈值计时、回声有没有被丢掉。
 * 测试文本特意用「问职责」类（按路由规则落 general），避免触发专家派单 ——
 * 派单有专门的 probe:delegation 覆盖，这里只管轮次门槛本身。
 *
 * ## 为什么不用 ask()
 *
 * `ask()` 是"绕过识别直接提交"，走不到门槛。`feed()` 才是"识别到了"。
 * 这是本脚本与 `cdp-probe.mjs` 的关键区别 —— 后者验证的是会话链路，
 * 本脚本验证的是**轮次边界**。
 *
 * 用法：`node tools/smoke-turn-gate.mjs [url]`
 * 缺省 url 自动从最新实例的启动日志 / 结构化描述文件里取 token 拼出。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9334;
const BASE = "http://127.0.0.1:3080";
/**
 * 启动器把日志写到哪儿，这里就要去哪儿找。
 *
 * 两个目录都要扫：`serve-dsh.mjs`（常驻实例）写在**本目录**，
 * 而早期的一次性启动脚本（`run-live.mjs`）写在项目根的 `tools/`。
 * 只扫一个的话，另一种启动方式的 token 就找不到 —— 症状是
 * "`/health` 通但首页 401"，看起来像鉴权坏了，实际是拿到了过期 token。
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const LOG_DIRS = [HERE, "C:/Users/xqz19/WorkBuddy/DSH_dev/tools"];
const SERVE_INFO = join(HERE, "_dsh-serve.json");
/** 给假麦克风喂的静音文件（见上方 fake-audio-capture 注释）。 */
const SILENT_WAV = join(HERE, "_silence-60s.wav");

/**
 * 从**仓库模板** `cordis.patch.yml` 里取 `turn.silenceMs`。
 *
 * 为什么不钉死一个常数：钉死的话每次调阈值都要改这个哨兵，而哨兵本身
 * 没在验证任何判据（"值等于 3000"不说明链路通）。改成与模板比对，守的
 * 才是真东西：**宿主下发的 turn 块与用户能改的那份配置一致**（即"改了生效"）。
 *
 * 实机 profile 配置（`~/.dsh/profiles/web/cordis.patch.yml`）不重复这些
 * 插件参数（它只管 DSH 自身的 patch），插件参数来自仓库模板 —— 所以读模板。
 *
 * 只做极简正则抽取，不引 YAML 库：这里只关心一个标量，且脚本要能在
 * 无依赖环境下跑。
 *
 * @returns `{ turn?: { silenceMs?: number } }`；读不到时返回空对象。
 */
function readExpectedTurnConfig() {
	try {
		const template = readFileSync(join(HERE, "..", "cordis.patch.yml"), "utf8");
		const hit = /silenceMs:\s*(\d+)/.exec(template);
		if (hit === null) return {};
		return { turn: { silenceMs: Number(hit[1]) } };
	} catch {
		return {}; // 模板缺失不该让整套冒烟红，下面会如实报"配置读不到"。
	}
}
const EXPECTED = readExpectedTurnConfig();

const failures = [];
const results = [];
/**
 * 断一条。
 * @param name - 断言名。
 * @param ok - 是否通过。
 * @param detail - 失败时展示的细节。
 */
function check(name, ok, detail) {
	results.push(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` → ${detail}`}`);
	if (!ok) failures.push(name);
}

/**
 * 取访问 token：显式传入（环境变量 / 命令行）**优先于**日志探测。
 *
 * 日志探测有三个坑：`_dsh-run*.log` 里躺着历次实例的 token，取错了会
 * 落到"首页 401 但 /health 通"这种自相矛盾的现象上；日志还可能是
 * UTF-16（PowerShell `Out-File` 的默认编码）；常驻启动器根本不写
 * `_dsh-run*.log`，它写 `_dsh-serve.json`。所以三件事一起做：
 * **结构化文件优先 → 日志按 mtime 取最新 → 自动判编码**，
 * 同时让显式传入压倒一切。
 */
function resolveToken() {
	const explicit = process.env.DSH_TOKEN ?? process.argv[2] ?? "";
	if (explicit !== "") return explicit;

	// 常驻启动器的结构化描述文件：比扫日志可靠得多（无编码问题、
	// 不会被历次实例混进来）。
	if (existsSync(SERVE_INFO)) {
		try {
			const info = JSON.parse(readFileSync(SERVE_INFO, "utf8"));
			if (typeof info?.token === "string" && info.token !== "") return info.token;
		} catch {
			// 文件损坏 / 半写状态，退回日志扫描。
		}
	}

	let newest = null;
	for (const dir of LOG_DIRS) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir).filter((n) => /^_dsh-(run|serve)\d*\.log$/.test(n))) {
			const path = join(dir, name);
			const info = statSync(path);
			if (newest === null || info.mtimeMs > newest.mtimeMs) newest = { path, mtimeMs: info.mtimeMs };
		}
	}
	if (newest === null) return "";
	const buffer = readFileSync(newest.path);
	const text = buffer.includes(0) ? buffer.toString("utf16le") : buffer.toString("utf8");
	const match = /token=([A-Za-z0-9_-]+)/.exec(text);
	return match ? match[1] : "";
}

const token = resolveToken();

// 取一次 cookie，供页面直接带鉴权打开（避免落到登录页）。
const login = await fetch(`${BASE}/?token=${token}`, { redirect: "manual" }).catch(() => null);
const setCookies = login === null || login.headers.getSetCookie === undefined ? [] : login.headers.getSetCookie();
const cookie = setCookies.length === 0 ? "" : setCookies[0].split(";")[0];
if (cookie === "") {
	console.error("拿不到会话 cookie：请确认 DSH 在 3080 运行，且 token 正确。");
	process.exit(2);
}

const profileDir = mkdtempSync(join(tmpdir(), "dsh-turn-"));
const chrome = spawn(
	CHROME,
	[
		"--headless=new",
		"--disable-gpu",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-extensions",
		"--autoplay-policy=no-user-gesture-required",
		// 假麦克风：让 start() 能走到 getUserMedia 成功分支，好让状态机真的进 active。
		"--use-fake-ui-for-media-stream",
		"--use-fake-device-for-media-stream",
		// 假麦克风必须喂**静音**：`--use-fake-device-for-media-stream` 自带的
		// 默认提示音会被本地 VAD 当成说话，反复产生假轮次（详见 smoke-reply-sleep）。
		...(existsSync(SILENT_WAV) ? [`--use-file-for-fake-audio-capture=${SILENT_WAV}`] : []),
		`--user-data-dir=${profileDir}`,
		`--remote-debugging-port=${PORT}`,
		"about:blank",
	],
	{ stdio: "ignore" },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等 Chrome 调试端口就绪并取页面 target。 */
async function pageTarget() {
	for (let attempt = 0; attempt < 50; attempt += 1) {
		try {
			const response = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
			const list = await response.json();
			const page = list.find((item) => item.type === "page");
			if (page !== undefined) return page;
		} catch {
			// 端口还没起来。
		}
		await sleep(200);
	}
	throw new Error("Chrome 调试端口未就绪");
}

const page = await pageTarget();
const socket = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
const consoleEvents = [];
let nextId = 1;

// 必须等 socket 真正 open 才能发 CDP 命令，否则 `send()` 抛
// InvalidStateError: Sent before connected —— 而错误发生在 await 之外，
// 表现为整个脚本直接崩掉，看不出是时序问题。
await new Promise((resolve, reject) => {
	socket.addEventListener("open", resolve, { once: true });
	socket.addEventListener("error", reject, { once: true });
});

socket.addEventListener("message", (message) => {
	const payload = JSON.parse(message.data);
	if (payload.id !== undefined) {
		const resolve = pending.get(payload.id);
		if (resolve !== undefined) {
			pending.delete(payload.id);
			resolve(payload);
		}
		return;
	}
	if (payload.method === "Runtime.consoleAPICalled") {
		const text = (payload.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
		if (payload.params.type === "error" || payload.params.type === "warning") {
			consoleEvents.push(`[${payload.params.type}] ${text}`);
		}
	}
	if (payload.method === "Runtime.exceptionThrown") {
		consoleEvents.push(`[exception] ${payload.params.exceptionDetails?.text ?? ""}`);
	}
});

/**
 * 发一条 CDP 命令。
 * @param method - 方法名。
 * @param params - 参数。
 * @returns CDP 响应。
 */
function send(method, params = {}) {
	const id = nextId;
	nextId += 1;
	socket.send(JSON.stringify({ id, method, params }));
	return new Promise((resolve) => pending.set(id, resolve));
}

/**
 * 在页面里求值。
 * @param expression - 表达式。
 * @param awaitPromise - 是否等待 Promise。
 */
async function evaluate(expression, awaitPromise = false) {
	const response = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
	return response?.result?.result?.value ?? response?.result?.value;
}

await send("Runtime.enable");
await send("Page.enable");
await send("Network.enable");
await send("Network.setCookie", { name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), domain: "127.0.0.1", path: "/" });
await send("Page.navigate", { url: `${BASE}/` });
await sleep(9000);

// ── 0. 前提：调试钩子与轮次配置就位 ──────────────────────────────────
const boot = await evaluate(`JSON.stringify({
	hook: typeof globalThis.__xfvDebug,
	hasFeed: typeof globalThis.__xfvDebug?.feed,
	hasSubmit: typeof globalThis.__xfvDebug?.submit,
	hasTurn: typeof globalThis.__xfvDebug?.turn,
	hasEcho: typeof globalThis.__xfvDebug?.echo,
	turnCfg: globalThis.__VOICE_ASSISTANT_CONFIG__?.turn ?? null,
	steer: globalThis.__VOICE_ASSISTANT_CONFIG__?.agent?.steer ?? null,
})`);
const bootInfo = JSON.parse(boot ?? "{}");
check("调试钩子就位", bootInfo.hook === "object", bootInfo.hook);
check("钩子暴露 feed（模拟识别片段）", bootInfo.hasFeed === "function", bootInfo.hasFeed);
check("钩子暴露 submit（手动提交）", bootInfo.hasSubmit === "function", bootInfo.hasSubmit);
check("钩子暴露 turn 诊断线", bootInfo.hasTurn === "function", bootInfo.hasTurn);
check("钩子暴露 echo 诊断线", bootInfo.hasEcho === "function", bootInfo.hasEcho);

// 这一条是本脚本的核心：宿主半必须把 turn 块下发下来。
// 没下发的话客户端只能用内置默认，用户改 cordis.patch.yml 会"改了不生效"。
check("首帧下发了 turn 配置", bootInfo.turnCfg !== null && typeof bootInfo.turnCfg === "object", JSON.stringify(bootInfo.turnCfg));
// V2.6：静音下界降到 500ms（全双工打断的配套）。这里**不钉死具体数值** ——
// 钉死的话每次调阈值都要改这个哨兵，而哨兵本身没在验证任何判据。改成问
// "宿主下发的值是否与你自己读到的配置一致"，这才是真正要守的东西。
const EXPECTED_SILENCE = EXPECTED.turn?.silenceMs;
check(
	"完成判据与配置一致（不再是代码里写死的另一个数）",
	Number.isFinite(EXPECTED_SILENCE) && bootInfo.turnCfg?.silenceMs === EXPECTED_SILENCE,
	`下发 ${bootInfo.turnCfg?.silenceMs} / 配置 ${EXPECTED_SILENCE}`,
);
check(
	"完成判据在合理区间（不小于下界、又至于干等）",
	bootInfo.turnCfg?.silenceMs >= 500 && bootInfo.turnCfg?.silenceMs <= 30000,
	String(bootInfo.turnCfg?.silenceMs),
);
check("回声抑制默认开启", bootInfo.turnCfg?.echoGuard === true, String(bootInfo.turnCfg?.echoGuard));

// ── 进入 active ──────────────────────────────────────────────────────
//
// 注意要**两次**：初始是 `off`，第一次 `wake()` 走的是 `start()` 分支
// （off → standby，"单击启用语音"），第二次才从 standby 进 active。
// 这是产品设计（未启用时单击只负责启用），不是缺陷 —— 脚本必须照着走。
const toActive = await evaluate(`(async () => {
	if (globalThis.__xfvDebug === undefined) return "no-hook";
	__xfvDebug.wake();            // off → standby（或 standby → active）
	await new Promise((r) => setTimeout(r, 300));
	if (globalThis.__xfvDebug.snapshot().status !== "active") {
		__xfvDebug.wake();        // standby → active
		await new Promise((r) => setTimeout(r, 300));
	}
	return globalThis.__xfvDebug.snapshot().status;
})()`, true);
await sleep(500);
const armedInfo = JSON.parse((await evaluate(`JSON.stringify({ status: globalThis.__xfvDebug?.snapshot?.()?.status ?? null })`)) ?? "{}");
check("唤醒后进入正在听", armedInfo.status === "active", `${toActive} / ${armedInfo.status}`);

// ── 1. 需求一：静音不满阈值绝不提交 ──────────────────────────────────
//
// 连送三个片段（模拟"说到一半停一下又说"），其间只等很短。
// 断言：一次都没提交（prompts 为空），片段全部攒在门槛里。
//
// ## ⚠️ 为什么先显式切到 3 秒档（V2.6 修复）
//
// 本节要测的是"**沉住气不提交**"，而片段之间的等待必须明显小于阈值。
// V2.6 把默认阈值降到 **500ms**（全双工配套）之后，本脚本原来那几个
// `sleep(1000/1200)` **反而大于阈值** —— 片段一到就自动提交，于是这一节
// 全部断言变红，看起来像"功能坏了"，实际是**脚本的时序假设失效了**。
//
// 修法有两层：① 走**真实用户层入口** `setStopDuration()` 显式切到 3 秒档
// （它写的是面板偏好，与用户手动调档完全同一条路径，不是测试后门）；
// ② 间隔**按实际生效的阈值算**（取阈值的 1/4，留足余量），不再写死
// `1000/1200`。这样无论默认阈值以后怎么调，本节测的始终是同一件事。
const GATE_PROBE_MS = 3000;
const switched = await evaluate(`__xfvDebug.setStopDuration(${GATE_PROBE_MS})`);
check("可切换到 3 秒档（用于测「沉住气不提交」）", switched === GATE_PROBE_MS, String(switched));
// 间隔取阈值的 1/4：既明显小于阈值，又给三段送出的 HTTP 往返留余量。
const fragmentGapMs = Math.max(120, Math.floor(GATE_PROBE_MS / 4));

const beforePrompts = (await evaluate(`JSON.stringify(globalThis.__xfvDebug?.prompts?.() ?? [])`)) ?? "[]";
await evaluate(`(async () => {
	await __xfvDebug.feed("请介绍一下");
	return "ok";
})()`, true);
await sleep(fragmentGapMs);
await evaluate(`(async () => { await __xfvDebug.feed("你自己能"); return "ok"; })()`, true);
await sleep(fragmentGapMs);
await evaluate(`(async () => { await __xfvDebug.feed("做哪些事"); return "ok"; })()`, true);
await sleep(fragmentGapMs); // 留余量给随后的检查与手动提交，别让门槛自己先提交

const gateState = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.turn?.() ?? null)`)) ?? "null");
check("片段被攒成整轮", gateState?.text === "请介绍一下你自己能做哪些事", JSON.stringify(gateState));
check("静音未满不提交（commits=0）", gateState?.commits === 0, String(gateState?.commits));
check("倒计时已武装（dueInMs 在 0..silenceMs）", typeof gateState?.dueInMs === "number" && gateState.dueInMs > 0 && gateState.dueInMs <= GATE_PROBE_MS, String(gateState?.dueInMs));

const midPrompts = (await evaluate(`JSON.stringify(globalThis.__xfvDebug?.prompts?.() ?? [])`)) ?? "[]";
check("静音期间没有向模型提交", JSON.parse(midPrompts).length === JSON.parse(beforePrompts).length, `before=${JSON.parse(beforePrompts).length} now=${JSON.parse(midPrompts).length}`);

const midSnap = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.snapshot?.() ?? null)`)) ?? "null");
check("界面显示待提交内容", (midSnap?.pending ?? "").includes("做哪些事"), JSON.stringify(midSnap?.pending));

// ── 2. 需求一逃生口：单击语音球立即提交 ───────────────────────────────
const submitted = await evaluate(`__xfvDebug.submit()`);
check("手动提交返回 true", submitted === true, String(submitted));

/**
 * 等到「整轮被一次性提交」的证据出现（两条路径都认）。
 *
 * ## 为什么不能拿 `prompts()` 的文本比对整轮
 *
 * `prompts()` 记的是 `session.ask(task)` 的返回，而 `task` 是**路由 LLM 重写
 * 过的任务描述**（真机实测：整轮「请介绍一下你自己能做哪些事」被改写成
 * 「介绍自身具备的能力范围，说明可以承接哪些类型的任务与请求。」）。拿它去
 * 比「三个片段都在」从根上就不成立 —— 真正送出去的整轮原文在
 * `snapshot().heard`（只经润色补标点）。
 *
 * ## 为什么两条路径都认
 *
 * V2.4.5 起路由 prompt 要求「操作文件/文件夹、生成报告等动手活一律派给
 * 专家」，`delegate()` 派单后直接 return，不进根会话，`prompts()` 一直是空的。
 * 真机实测失败那次 `routedWorker=「小报 · 报告撰写」`、`commits=1`，那是
 * 职责收窄**生效**的证据，不是"没提交"。本探针的文本特意选「问职责」类
 * （按路由规则落 general），双路径判定只是兜底。
 *
 * ## 为什么仍然轮询
 *
 * 提交到落证据之间隔着润色 + 路由两次网络往返，冷缓存/抖动时轻松超过
 * 2.5 秒；固定 sleep 会偶发假失败（本项目反复踩过）。上界 30s。
 *
 * @param beforeCount - 提交前的 promptLog 长度。
 * @param timeoutMs - 最长等待毫秒数。
 * @returns `{ prompts, snap }`（无论是否等到都返回当前值）。
 */
async function waitForSubmission(beforeCount, timeoutMs = 30000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const prompts = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.prompts?.() ?? [])`)) ?? "[]");
		const snap = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.snapshot?.() ?? null)`)) ?? "null");
		if (prompts.length > beforeCount) return { prompts, snap };
		if (String(snap?.routedWorker ?? "") !== "") return { prompts, snap };
		if (Date.now() > deadline) return { prompts, snap };
		await sleep(500);
	}
}

const beforeQueueCount = JSON.parse(beforePrompts).filter((p) => p.mode === "queue").length;
const { prompts: promptsAfter, snap: submitSnap } = await waitForSubmission(JSON.parse(beforePrompts).length);
// 诊断线：两条提交路径都没证据时才打印旁证（"压根没提交" vs "提交了但没记上"
// 对用户的含义完全不同，本项目反复踩"症状指向错误方向"）。
if (promptsAfter.length === JSON.parse(beforePrompts).length && String(submitSnap?.routedWorker ?? "") === "") {
	const diag = JSON.parse(
		(await evaluate(
			`JSON.stringify({
				status: __xfvDebug?.snapshot?.()?.status ?? null,
				routedWorker: __xfvDebug?.snapshot?.()?.routedWorker ?? null,
				heard: __xfvDebug?.snapshot?.()?.heard ?? null,
				fails: __xfvDebug?.fails?.() ?? null,
				trace: __xfvDebug?.trace?.() ?? null,
				gate: __xfvDebug?.turn?.() ?? null,
			})`,
		)) ?? "{}",
	);
	console.log("    → 提交后诊断：" + JSON.stringify(diag).slice(0, 900));
}
const afterSubmit = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.turn?.() ?? null)`)) ?? "null");
check("手动提交计入 commits", afterSubmit?.commits === 1, String(afterSubmit?.commits));
check("手动提交归因是 manual", afterSubmit?.lastReason === "manual", afterSubmit?.lastReason);

const queueRecords = promptsAfter.filter((p) => p.mode === "queue");
const newQueue = queueRecords.length - beforeQueueCount;
const delegated = String(submitSnap?.routedWorker ?? "") !== "";
// 真正提交出去的整轮原文：runCommand 里 patch 的 heard（只经润色补标点），
// 不是路由 LLM 重写过的 task —— 那一份在 prompts() 里，词完全不同。
const submittedText = String(submitSnap?.heard ?? "");
check(
	"整轮内容一次性提交给模型",
	newQueue > 0 || delegated,
	JSON.stringify({ prompts: promptsAfter.map((p) => p.text), routedWorker: submitSnap?.routedWorker ?? "" }),
);
// 提交文本会经过润色（补标点、引号转向），不能精确比对；
// 关键是三个片段的**内容全都在**，证明攒的是整轮而不是半句。
check(
	"提交的是整轮（三个片段都在）",
	submittedText.includes("介绍") && submittedText.includes("自己") && submittedText.includes("做哪些事"),
	submittedText,
);
check(
	"只提交了一次（没拆成三句）",
	afterSubmit?.commits === 1 && newQueue <= 1,
	String(afterSubmit?.commits) + " / newQueue=" + newQueue,
);

// ── 等 agent 把回答播完、状态落到「正在听」────────────────────────────
//
// 播报期间状态是 `speaking`，此时到达的识别结果会被**正确丢弃**
// （既有设计：播报时关麦，避免把自己的声音当指令）。脚本用 `feed()`
// 绕过麦克风，所以必须自己等播完，否则会测出"新指令没进门槛"这种假失败。
//
// 判据必须走**状态迁移轨迹**而不是轮询快照：播报可能很短，轮询会整段
// 漏掉中间的 `speaking`。曾经这里只等 `active`，而假麦克风报的识别错误
// 会让 `thinking + error → active` 误打误撞满足条件 ——
// "播报期其实停在 thinking"这个 bug 因此被掩盖了很久。
// （那个错误现在是 `asr-unreachable`；旧名 `speech-network` 见 README 坑七。）
/**
 * 等状态落到 `active`（播报结束 + 回声保护期已过，可以接着说话）。
 *
 * 为什么终态是 `active` 而不是 `standby`：播报收尾现在回**正在听**，
 * 收尾由 `active` 的 60s 休眠计时负责（"播报完没语音输入 60 秒才休眠"）。
 * 所以这里等 `active` 恰好等于"助手说完、可以继续说"。
 *
 * @param timeoutMs - 最长等待毫秒数。
 * @returns 最终状态。
 */
async function waitListening(timeoutMs = 90000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const status = String(await evaluate(`globalThis.__xfvDebug?.snapshot?.()?.status ?? "unknown"`));
		if (status === "active") return status;
		if (Date.now() > deadline) return status;
		await sleep(500);
	}
}
const settled = await waitListening();
check("回答播完后回到「正在听」（可继续接话，不必再唤醒）", settled === "active", settled);

// ── 3. 需求八 / 本轮修复：播报期是「播报中」、播完回「正在听、静默 60s 才睡」──
//
// ## 这一段为什么必须"手动摆状态"，而不是等真实事件流
//
// 本机 agent 没有配模型，`turn/end` 的文本**恒为空** —— 空文本走的是
// 另一条分支（`notice` + `REPLY` → `SPEAK_END`），落到状态机上就是
// `thinking>speaking:reply`。而用户报的 bug 长在**有文字回答**的主路径
// （`handleTurnEnd` → `AGENT_MESSAGE`）。这条路径真机上根本走不到，
// 所以"播报期归错状态"能长期躲过回归 —— 实证：改这段之前跑本脚本，
// 轨迹里出现的正是 `thinking>speaking:reply`，一条 agent-message 都没有。
//
// 因此这里直接调 `turnEnd(text)` 把"回答落地"这件事喂进控制器：
// **主路径的接线**（thinking 能否收 agent-message、播完落到哪个状态）
// 就变成确定性的了，不再取决于模型有没有配好。
//
// 用**出现次数差分**而不是索引切片来取"这一段新产生的轨迹"：
// 轨迹是有界的（满 50 条即 `shift()` 掉最老的），一旦溢出，
// 按索引切会整体错位、把旧条目当成新的，断言随之失真。
// 数次数天然免疫位移。
const countOf = (trace, line) => trace.filter((item) => item === line).length;
const traceBefore = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.trace?.() ?? [])`)) ?? "[]");
const beforeAgentMessage = countOf(traceBefore, "thinking>speaking:agent-message");
const beforeSpeakEnd = countOf(traceBefore, "speaking>active:speak-end");

// 把状态直接摆到「思考中」，再喂回答 —— 等同于"用户刚说完、agent 正在答"。
const forced = await evaluate(`(() => {
	if (typeof globalThis.__xfvDebug?.forceState !== "function") return "no-hook";
	return __xfvDebug.forceState("thinking");
})()`);
check("能确定性摆到「思考中」（为覆盖主路径）", forced === "thinking", String(forced));

const hasTurnEnd = await evaluate(`typeof globalThis.__xfvDebug?.turnEnd`);
check("钩子暴露 turnEnd（驱动播报主路径）", hasTurnEnd === "function", String(hasTurnEnd));

const spoken = await evaluate(
	`(async () => {
		if (typeof globalThis.__xfvDebug?.turnEnd !== "function") return "no-hook";
		await __xfvDebug.turnEnd("已经帮你把项目资料文件夹建好了");
		return __xfvDebug.snapshot().status;
	})()`,
	true,
);

const traceAfterSpeak = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.trace?.() ?? [])`)) ?? "[]");
check(
	"回答落地时状态切到「播报中」（不是停在思考中）",
	countOf(traceAfterSpeak, "thinking>speaking:agent-message") > beforeAgentMessage,
	traceAfterSpeak.join(" | ").slice(-240),
);
check(
	"播报结束后状态迁到「正在听」（不是退回待机、不必重新喊唤醒词）",
	countOf(traceAfterSpeak, "speaking>active:speak-end") > beforeSpeakEnd,
	traceAfterSpeak.join(" | ").slice(-240),
);
check("播报收尾后确实停在「正在听」（可继续接话）", spoken === "active", String(spoken));
// 反面断言：一旦退回 `standby`，症状就是"每轮都要重新喊小凤"。
// 这条专门盯着本次修复的那个迁移，避免它被改回去。
check(
	"播报收尾**不得**退回待机（那会导致每轮都要重新唤醒）",
	countOf(traceAfterSpeak, "speaking>standby:speak-end") === 0,
	traceAfterSpeak.join(" | ").slice(-240),
);
// ── 4. 需求二：助手自己刚念的话不得当成用户指令 ────────────────────────
//
// 直接调 remember() 模拟"助手刚念完一句"，再 feed 同一句的识别结果
// （带标点差异与同音错字，模拟真实转写）。断言：不进门槛、被丢掉。
//
// 前置：播报收尾后已经是**正在听**（本轮修复的结果），理论上可以直接
// 接着说。下面这段兜底仍然保留 —— 它是幂等的，而且在"播报没触发（例如
// 本机 agent 空轮）"时能把状态拉到 active，避免这段测出假失败。
// 顺带验证"播完可直接接话"这条链路是通的。
await evaluate(`(async () => {
	if (__xfvDebug.snapshot().status !== "active") {
		__xfvDebug.wake();
		await new Promise((r) => setTimeout(r, 300));
		if (__xfvDebug.snapshot().status !== "active") __xfvDebug.wake();
	}
	return __xfvDebug.snapshot().status;
})()`, true);
await sleep(600);

const answerText = "已经帮你把项目资料文件夹建好了，还需要我打开它吗";
await evaluate(`__xfvDebug.remember(${JSON.stringify(answerText)})`);
await sleep(200);

const gateBeforeEcho = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.turn?.() ?? null)`)) ?? "null");
const commitsBeforeEcho = gateBeforeEcho?.commits ?? 0;

// 带标点差异 + 同音错字（"文件加"、"词盘"风格）的转写
await evaluate(`(async () => { await __xfvDebug.feed("已经帮你把项目资料文件加建好了，还需要我打开它吗"); return "ok"; })()`, true);
await sleep(1500);

const echoState = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.echo?.() ?? null)`)) ?? "null");
const gateAfterEcho = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.turn?.() ?? null)`)) ?? "null");

check("回声被拦下（suppressed>0）", (echoState?.suppressed ?? 0) > 0, JSON.stringify(echoState));
check("回声记下了拦下的那条", String(echoState?.lastSuppressed ?? "").includes("文件"), echoState?.lastSuppressed);
check("回声没有进门槛（commits 不变）", (gateAfterEcho?.commits ?? -1) === commitsBeforeEcho, `${commitsBeforeEcho} → ${gateAfterEcho?.commits}`);
check("回声没有留在待提交里", (gateAfterEcho?.text ?? "") === "" || !String(gateAfterEcho?.text).includes("文件加"), gateAfterEcho?.text);

// ── 4. 需求二：用户的新指令不受回声防线影响 ────────────────────────────
await evaluate(`(async () => { await __xfvDebug.feed("那你顺便把日志文件也清一下"); return "ok"; })()`, true);
await sleep(1500);
const gateAfterUser = JSON.parse((await evaluate(`JSON.stringify(globalThis.__xfvDebug?.turn?.() ?? null)`)) ?? "null");
check("用户的新指令正常进门槛", (gateAfterUser?.text ?? "").includes("日志文件"), JSON.stringify(gateAfterUser));
check("新指令没被误判成回声", (gateAfterUser?.commits ?? 0) === commitsBeforeEcho, String(gateAfterUser?.commits));

// ── 5. 界面文案：倒计时必须能被用户看见 ───────────────────────────────
const uiText = await evaluate(`document.querySelector('.xfv-root')?.innerText ?? ''`);
check("界面显示待提交与倒计时", /待提交|还有 \d+ 秒/.test(String(uiText)), String(uiText).slice(0, 160));

console.log(results.join("\n"));
if (consoleEvents.length > 0) {
	console.log("\n=== 控制台告警/异常 ===");
	for (const item of consoleEvents.slice(0, 40)) console.log("  " + item);
}
console.log(failures.length === 0 ? "\n轮次门槛与回声抑制验证通过" : `\n${failures.length} 项失败`);

const shot = await send("Page.captureScreenshot", { format: "png" });
if (typeof shot?.result?.data === "string") {
	const shotPath = fileURLToPath(new URL("./_turn-shot.png", import.meta.url));
	writeFileSync(shotPath, Buffer.from(shot.result.data, "base64"));
	console.log(`截图：${shotPath}`);
}

socket.close();
chrome.kill();
await sleep(300);
try {
	rmSync(profileDir, { recursive: true, force: true });
} catch {
	// 清理失败无所谓。
}
process.exitCode = failures.length === 0 ? 0 : 1;
