/**
 * 运行期：配置读取、本机 API 调用、日志。
 *
 * ## 配置从哪来
 *
 * 宿主半通过 `webserver/index-inject` 把归一化配置编成
 * `globalThis.__VOICE_ASSISTANT_CONFIG__` 塞进首帧，早于本 bundle 求值。
 * 因此这里**同步读取**即可，不需要 await —— 首屏就能显示正确的唤醒词与位置。
 *
 * 拿不到时（纯前端调试、宿主半未装）用 `FALLBACK` 兜底：功能降级为
 * "浏览器语音 + 规则清理"，但界面能正常渲染并明确提示未连上宿主。
 */
import { API_PREFIX } from "./constants.js";

/** 宿主缺失时的兜底配置（字段与 `lib/config.js` 的 clientConfig 对齐）。 */
const FALLBACK = {
	wake: { word: "壹号", aliases: ["一号", "1号", "壹號", "伊号", "依号"], inlineCommand: true },
	language: "zh-CN",
	sleep: { idleTimeoutMs: 60000, keepWakeWord: true, chime: true },
	asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
	tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1", localReady: false },
	polish: { enabled: true, style: "clean", timeoutMs: 8000, available: false, model: "" },
	session: { mode: "dedicated", requestedMode: "dedicated", title: "壹号语音会话", workspace: "", label: "壹号 · 常驻助手" },
	agent: { enabled: false, sessionId: "", personaActive: false, steer: true },
	// 两层架构：宿主缺失时路由视为关闭（没有 worker 可切）。
	routing: { enabled: false, workers: [], reportPollMs: 1500 },
	answers: { questionTimeoutMs: 60000, chime: true, repeatOnce: true },
	// 需求④统一互动流：宿主缺失时视为关闭（没有宿主就没有审批/汇报可播）。
	interactions: { enabled: false, announceApprovals: true, announceQuestions: true, pollMs: 1500, catchupWindowMs: 600000 },
	// 全局记忆。宿主缺失时一律视为未生效 —— 它本来就只能在宿主侧注册，
	// 这里给 `global:false` 是为了让面板有一句确定的"未开启"而不是 `undefined`。
	memory: { global: false, active: false },
	// 轮次门槛：宿主缺失时也必须有一份可用默认值，否则客户端会以
	// `undefined` 建 `TurnGate`（退化成内置默认，但界面显示会缺字段）。
	turn: { silenceMs: 3000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false, bargeMinChars: 4 },
	/**
	 * V2.4.8 工单确认闸。默认与 `lib/config.js` 的 `normalizeConfig()` 对齐
	 * （`enabled: true` / 20s / 60 字），宿主缺失时也应该先确认再派单 ——
	 * 派单有副作用，"多问一句"永远比"派错一次"便宜。
	 */
	confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60 },
	/**
	 * V2.5 任务持久化（需求 3）。默认与 `lib/config.js` 对齐（念完追问、
	 * 窗口 10 分钟）。宿主缺失时也**保持追问** —— 追问是结果闭环的必要一步，
	 * 少了它任务会永远停在"专家跑完"这个中间态上。
	 */
	tasks: { announce: true, confirmWindowMs: 600000 },
	/**
	 * V2.7 本地规则库（常用闲聊 / 基础控制的免 LLM 应答）。
	 * 宿主缺失时**保持开着** —— 它不依赖宿主，纯本地判定，没有理由关。
	 */
	smallTalk: { enabled: true },
	ui: { position: "bottom-right", accent: "#2f6bff", showTranscript: true },
	capabilities: { polishAvailable: false, asrHttpReady: false, ttsHttpReady: false, agentAvailable: false },
};

/** 宿主配置的全局变量名（与 `index.js` 的 `CLIENT_CONFIG_GLOBAL` 一致）。 */
const GLOBAL = "__VOICE_ASSISTANT_CONFIG__";

/**
 * 读取并补全配置。
 *
 * 逐层合并而不是整体替换：宿主半未来新增字段时，旧客户端仍能拿到
 * 完整的默认值，不会因为某个子对象缺失整块 `undefined` 崩掉。
 *
 * @returns 合并后的配置。
 */
export function readConfig() {
	const injected =
		typeof globalThis !== "undefined" && globalThis[GLOBAL] !== null && typeof globalThis[GLOBAL] === "object"
			? globalThis[GLOBAL]
			: null;
	const base = FALLBACK;
	if (injected === null) return { config: base, fromHost: false };
	return {
		fromHost: true,
		config: {
			wake: { ...base.wake, ...(injected.wake ?? {}) },
			language: injected.language ?? base.language,
			sleep: { ...base.sleep, ...(injected.sleep ?? {}) },
			asr: { ...base.asr, ...(injected.asr ?? {}) },
			tts: { ...base.tts, ...(injected.tts ?? {}) },
			polish: { ...base.polish, ...(injected.polish ?? {}) },
			session: { ...base.session, ...(injected.session ?? {}) },
			agent: { ...base.agent, ...(injected.agent ?? {}) },
			routing: { ...base.routing, ...(injected.routing ?? {}) },
			answers: { ...base.answers, ...(injected.answers ?? {}) },
			interactions: { ...base.interactions, ...(injected.interactions ?? {}) },
			memory: { ...base.memory, ...(injected.memory ?? {}) },
			turn: { ...base.turn, ...(injected.turn ?? {}) },
			/**
			 * V2.4.8 工单确认闸。
			 *
			 * ⚠️ 这一层**必须**在白名单里，否则宿主下发了也会被静默丢掉：
			 * `readConfig()` 是**逐层合并**而非整体替换（这样宿主新增字段时
			 * 旧客户端不会整块 `undefined` 崩掉），代价是**每加一个顶层配置块
			 * 都要在这里挂一行**。漏挂的症状很隐蔽 —— `config.confirm` 是
			 * `undefined`，而 `orderGateEnabled` 的判据是
			 * `config.confirm?.enabled !== false`。`undefined !== false`
			 * **成立**，于是"闸开着"碰巧是对的，功能看起来正常；
			 * 但 `timeoutMs` / `template` / `maxTaskChars` 全部读不到
			 * （调试面报 `null`），用户自定义的时限与文案**静默失效**。
			 * 真机探针正是靠"时限读到 null"抓到它的。
			 */
			confirm: { ...base.confirm, ...(injected.confirm ?? {}) },
			/**
			 * V2.5 任务持久化（需求 3）。
			 *
			 * ⚠️ 与上面 `confirm` 同一条纪律：**每加一个顶层配置块都要在这里
			 * 挂一行**。漏挂的症状同样是"看着正常、参数静默失效" ——
			 * `tasks.announce` 读成 `undefined`，而判据若写成
			 * `!== false` 就碰巧成立，追问照发；但 `confirmWindowMs` 读成
			 * `undefined`，确认窗口退化成代码里的兜底常量，用户改的配置
			 * **一点作用都没有**。诊断面 `__xfvDebug.tasks().configured`
			 * 专堵这条假绿。
			 */
			tasks: { ...base.tasks, ...(injected.tasks ?? {}) },
			/**
			 * V2.7 本地规则库。
			 *
			 * ⚠️ 与 `confirm` / `tasks` 同一条纪律：**每加一个顶层配置块都要在
			 * 这里挂一行**。漏挂时 `config.smallTalk` 是 `undefined`，而
			 * `smallTalkEnabled()` 的判据是 `!== false` —— `undefined !== false`
			 * **成立**，于是"功能开着"碰巧是对的、看起来一切正常，但用户
			 * 显式设的 `enabled: false`（排查"是不是规则库吞了话"时唯一的
			 * 逃生口）**静默失效**，那条排查路径就被堵死了。
			 */
			smallTalk: { ...base.smallTalk, ...(injected.smallTalk ?? {}) },
			ui: { ...base.ui, ...(injected.ui ?? {}) },
			capabilities: { ...base.capabilities, ...(injected.capabilities ?? {}) },
		},
	};
}

/** 统一日志前缀，便于在混杂的控制台里过滤。 */
export function log(...args) {
	console.log("[壹号]", ...args);
}

/** 统一告警前缀。 */
export function warn(...args) {
	console.warn("[壹号]", ...args);
}

/** 客户端请求默认超时（毫秒）：避免宿主重启或断流时 fetch 永久挂死状态机。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

/**
 * 调本机 API（带超时与可选外部 AbortSignal）。
 *
 * @param path - 相对前缀的路径，如 `/polish`。
 * @param options - `{ method, body, headers, timeoutMs?, signal? }`。
 * @returns 解析后的响应；非 2xx 时抛错（`error` 字段作为 message）。
 */
async function request(path, options = {}) {
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? options.timeoutMs
		: DEFAULT_REQUEST_TIMEOUT_MS;
	const externalSignal = options.signal ?? null;
	let controller = null;
	let timer = null;
	let onExternalAbort = null;
	if (typeof AbortController === "function") {
		controller = new AbortController();
		if (externalSignal?.aborted) {
			controller.abort(externalSignal.reason);
		} else if (externalSignal && typeof externalSignal.addEventListener === "function") {
			onExternalAbort = () => controller.abort(externalSignal.reason);
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
		timer = setTimeout(() => {
			try {
				controller.abort(new Error("request-timeout"));
			} catch {
				controller.abort();
			}
		}, timeoutMs);
	}
	try {
		const fetchInit = {
			method: options.method ?? "POST",
			headers: options.headers,
			body: options.body,
		};
		if (controller !== null) fetchInit.signal = controller.signal;
		const response = await fetch(`${API_PREFIX}${path}`, fetchInit);
		if (!response.ok) {
			let detail = `http-${response.status}`;
			try {
				const payload = await response.json();
				if (typeof payload?.error === "string") detail = payload.error;
				if (typeof payload?.detail === "string") detail += `: ${payload.detail}`;
			} catch {
				// 响应不是 JSON（例如 405 纯文本），保留状态码即可。
			}
			throw new Error(detail);
		}
		return response;
	} finally {
		if (timer !== null) clearTimeout(timer);
		if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === "function") {
			externalSignal.removeEventListener("abort", onExternalAbort);
		}
	}
}

/**
 * 请求转录润色。
 * @param text - 原始转录。
 * @param context - 可选背景（V2.6 话头断点）。只进宿主润色的系统提示，
 *   不混进用户原话，避免模型把断点当正文输出。
 * @returns `{ text, via, reason? }`。
 */
export async function polish(text, context = "") {
	const response = await request("/polish", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(typeof context === "string" && context !== "" ? { text, context } : { text }),
	});
	return response.json();
}

/**
 * 请求意图路由（两层架构第一层）。
 * @param text - 已润色的指令文本。
 * @returns `{ worker, task, via, ms? }`；失败时由调用方降级。
 */
export async function route(text) {
	const response = await request("/route", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	return response.json();
}

/**
 * 联合请求润色 + 意图路由（单次 LLM 往返）。
 * @param text - 原始转录文本。
 * @param context - 可选话头断点背景。
 */
export async function polishAndRoute(text, context = "") {
	const response = await request("/polish-and-route", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(typeof context === "string" && context !== "" ? { text, context } : { text }),
	});
	return response.json();
}

/**
 * V2.1：探测本项目内置识别后端（SenseVoice / Whisper）是否就绪。
 *
 * 不依赖任何 DSH 插件是否安装 —— 这是插件自己的 HTTP API。
 * @returns `{ ok, enabled, sensevoice, whisper, dataRoot }`；不可用时抛错由调用方吞。
 */
export async function asrStatus() {
	const response = await request("/asr/status", { method: "GET" });
	return response.json();
}

/**
 * V2.1：把归一化后的 16 kHz PCM16 WAV 交给本项目内置识别。
 *
 * @param engine - `sensevoice` / `whisper`。
 * @param audioBase64 - 纯 base64（不含 data URI 前缀）。
 * @param language - 语言提示。
 * @returns `{ text, via, engine }`。
 */
export async function asrTranscribe(engine, audioBase64, language = "auto") {
	const response = await request("/asr/local", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ engine, audioBase64, language }),
		timeoutMs: 30000,
	});
	return response.json();
}

/**
 * 二进制 WAV 直传内置识别：省去浏览器 base64 编码与 JSON 包裹开销。
 *
 * @param engine - `sensevoice` / `whisper`。
 * @param wavBytes - 16 kHz 单声道 PCM16 WAV 字节。
 * @param language - 语言提示。
 * @returns `{ text, via, engine }`。
 */
export async function asrTranscribeWav(engine, wavBytes, language = "auto") {
	const query = new URLSearchParams({ engine: String(engine ?? ""), language: String(language ?? "auto") });
	const response = await request(`/asr/local?${query.toString()}`, {
		method: "POST",
		headers: { "content-type": "audio/wav" },
		body: wavBytes,
		timeoutMs: 30000,
	});
	return response.json();
}

/**
 * V2.8：预热内置识别的子进程（把冷启动提前）。
 *
 * @param engine - `sensevoice` / `whisper`；不传则宿主按配置推断。
 * @returns `{ ok, engine, ms, pid?, already?, error? }`；链路不通时 `null`。
 */
export async function asrWarm(engine = "") {
	try {
		const body = engine === "" ? {} : { engine };
		const response = await request("/asr/warm", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			timeoutMs: 60000,
		});
		return await response.json();
	} catch (error) {
		warn("ASR 预热失败（不影响识别，只是首句仍慢）", error?.message ?? error);
		return null;
	}
}

/**
 * V1.3：把任务委托给 worker 后台执行（当场返回，不切会话）。
 * @param worker - worker id。
 * @param task - 路由改写后的任务文本。
 * @returns `{ ok, jobId?, workerId, label?, error? }`。
 */
export async function delegate(worker, task, sessionId = "") {
	const payload = { worker, task };
	if (sessionId !== "") payload.sessionId = sessionId;
	const response = await request("/delegate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
	return response.json();
}

/**
 * V1.7：列出专家（管理命令用）。
 * @returns `{ ok, workers, custom, tombstones, problems, dir }`。
 */
export async function listExperts() {
	const response = await request("/experts", { method: "GET" });
	return response.json();
}

/**
 * V1.7：新增一位专家。
 * @param spec - `{ id?, label, description, persona?, skills? }`。
 * @returns `{ ok, expert?, speech?, error? }`。
 */
export async function addExpert(spec) {
	const response = await request("/experts", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(spec),
	});
	return response.json();
}

/**
 * V1.7：删除一位专家（内置专家写墓碑）。
 * @param id - 专家 id。
 * @returns `{ ok, id?, mode?, speech?, error? }`。
 */
export async function removeExpert(id) {
	const response = await request(`/experts/${encodeURIComponent(id)}`, { method: "DELETE" });
	return response.json();
}

/** V1.8：列出专家会话（不传 id = 全部）。 */
export async function listSessions(workerId = "") {
	const suffix = workerId === "" ? "" : `/${encodeURIComponent(workerId)}`;
	const response = await request(`/sessions${suffix}`, { method: "GET" });
	return response.json();
}

/** V1.8：为专家开新会话。 */
export async function createSession(workerId, label = "") {
	const response = await request(`/sessions/${encodeURIComponent(workerId)}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ label }),
	});
	return response.json();
}

/** V1.8：切换专家的活跃会话。 */
export async function switchSession(workerId, sessionId) {
	const response = await request(`/sessions/${encodeURIComponent(workerId)}/switch`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId }),
	});
	return response.json();
}

/**
 * V2.4 需求④：改一个专家会话的状态（活跃 / 挂起 / 完结）。
 *
 * 这是**唯一**的状态写入口 —— 界面上勾选、语音命令都走它，落到宿主同一个
 * 状态机。任务派发路径不会调它（需求④：状态变更必须由用户确认）。
 *
 * @param workerId - 专家 id。
 * @param sessionId - 目标会话。
 * @param status - `"active"` / `"suspended"` / `"finished"`。
 * @returns `{ ok, session?, error?, speech? }`。
 */
export async function setSessionStatus(workerId, sessionId, status) {
	const response = await request(`/sessions/${encodeURIComponent(workerId)}/status`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId, status }),
	});
	return response.json();
}

/** V2.4 需求③：手动给专家会话改名。 */
export async function renameSession(workerId, sessionId, label) {
	const response = await request(`/sessions/${encodeURIComponent(workerId)}/rename`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId, label }),
	});
	return response.json();
}

/** V1.8：关闭专家的一个会话。 */
export async function closeSession(workerId, sessionId) {
	const response = await request(`/sessions/${encodeURIComponent(workerId)}/${encodeURIComponent(sessionId)}`, {
		method: "DELETE",
	});
	return response.json();
}

/**
 * V1.3：按 after 游标取回 worker 的完成要点（按完成时间升序）。
 * @param after - 毫秒时间戳，或 `"latest"`（首帧只取游标、不重放历史）。
 * @returns `{ reports: [{seq,at,label,summary,ok,speech,...}], cursor }`。
 */
export async function reports(after) {
	const query = after === undefined || after === null ? "" : `?after=${encodeURIComponent(String(after))}`;
	const response = await request(`/reports${query}`, { method: "GET", timeoutMs: 8000 });
	return response.json();
}

/**
 * 需求④：按 `at` 游标取回**统一互动流**（权限审核 / 模型提问 / 结果汇报）。
 *
 * 与 `reports()` 并存而不是取而代之：`reports` 仍被既有调用与冒烟脚本
 * 使用；这条流是"需要用户知道的事"的更宽口径。两者数据有重叠（汇报），
 * 但客户端只**播报其中一条**（见 controller 的 `interactionCursor` 注释），
 * 否则同一条汇报会被念两遍。
 *
 * @param after - 毫秒时间戳，或 `"latest"`（首帧只取游标、不重放历史）。
 * @returns `{ interactions: [{seq,at,kind,key,label,speech,detail}], cursor }`。
 */
export async function interactions(after) {
	const query = after === undefined || after === null ? "" : `?after=${encodeURIComponent(String(after))}`;
	const response = await request(`/interactions${query}`, { method: "GET", timeoutMs: 8000 });
	return response.json();
}

/**
 * V2.5 结果确认（需求 3）：把用户对**已播报结果**的原话交给宿主判定。
 *
 * ## 为什么把原话发上去、不由客户端判
 *
 * 「这句是确认完成，还是不满意要重做」的词表必须**只有一处**
 * （`lib/task-status.js` 的 `classifyTaskReply`）。客户端再写一份必然漂移，
 * 而漂移的后果是"界面上说已确认、库里还停在待播报"，两边永远对不上。
 * 与工单闸同一条纪律：**判据在宿主、措辞在宿主，客户端只发原话、只念返回的话**。
 *
 * @param id - 任务 id（汇报里带的 `jobId`）。
 * @param text - 用户原话。
 * @returns `{ ok, action, matched, reason?, task?, speech }`。
 */
export async function taskReply(id, text) {
	const response = await request(`/tasks/${encodeURIComponent(String(id))}/reply`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: String(text ?? "") }),
	});
	return response.json();
}

/**
 * V2.5 结果确认（需求 3）：告诉宿主「结果已经真的念出来了」。
 *
 * 「结果播报完成」是需求 4 里的一个**独立状态**，而宿主不知道浏览器何时
 * 念完 —— 所以由客户端在播报返回后回调它。宿主据此 `run_done` → `announced`
 * 并回一句**追问**（"可以确认完成吗？"），客户端接着念。
 *
 * 幂等：已经播报过时宿主返回 `first:false` 且 `speech` 为空，
 * 不会把同一条汇报重播一遍（客户端轮询/重试都可能重复调用）。
 *
 * @param id - 任务 id。
 * @param speech - 客户端实际念出的文案（入库存档，排障"到底念了什么"）。
 * @returns `{ ok, first, task?, speech }`。
 */
export async function taskAnnounce(id, speech = "") {
	const response = await request(`/tasks/${encodeURIComponent(String(id))}/announce`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ speech: String(speech ?? "") }),
	});
	return response.json();
}

/**
 * 需求变更：**点名一个任务**（"任务 7 怎么样了" / "给任务 7 追加：换成 hg38"）。
 *
 * ## 为什么客户端只发原话、不做任何解析
 *
 * 用户裁定的规则是「任务边界由用户指定」，而判定"这句在指哪个任务"要靠
 * 词表与编号解析（`parseTaskRef`），**词表只能有一份**。客户端自己再认一遍
 * "任务"两个字，就又多出一份判据 —— 漂移的后果是"客户端认为是查询、宿主
 * 认为是追加"，两边对同一句话的处置不同（本项目反复吃过这个亏）。
 *
 * 所以客户端把**用户原话**整句发上去，宿主判定并回一句可直接念的话术。
 *
 * ## 三种 kind 的处置（调用方按它走）
 *
 * - `none`   → 不是点名，**继续走普通指令链路**（这轮不该被消费）；
 * - `query`  → 念 `speech`，这一轮被消费（用户就是想听进度）；
 * - `append` → 念 `speech`（核对句），等用户点头后再调 `taskAppend`。
 *
 * @param text - 用户原话。
 * @returns `{ ok, kind, short, rest, matched, found?, accepted?, task?, speech? }`。
 */
export async function taskRef(text) {
	const response = await request("/tasks/ref", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: String(text ?? "") }),
	});
	return response.json();
}

/**
 * 需求变更：**确认之后真正追加**（同一 task id 补要求并重跑）。
 *
 * 与工单闸完全同构：`taskRef` 只做判定与念核对句（无副作用），本函数在
 * 用户点头之后才落库并重派。合成一步的话，识别错的追加会**直接改掉**任务
 * 正文并重跑 —— 用户还没来得及看见就走了。
 *
 * @param id - 任务 id（从 `taskRef` 的 `task.id` 取）。
 * @param addition - 已切好的追加正文（`taskRef` 返回的 `rest`）。
 * @returns `{ ok, id, short, task?, speech, error? }`。
 */
export async function taskAppend(id, addition) {
	const response = await request(`/tasks/${encodeURIComponent(String(id))}/append`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ addition: String(addition ?? "") }),
	});
	return response.json();
}

/**
 * V2.5 进度汇总（需求 2）：未了结的任务 + 可直接念的 `speech`。
 *
 * ## ⚠️ 这个函数**目前没有调用方**（诚实记录，别误以为是死代码疏忽）
 *
 * 需求 2 的「便于告诉用户进度」**已经有出口，而且比这个更好**：
 * 用户的"任务到哪了"是一句自然语言，走的是正常指令链路 →
 * 根助手（壹号）。而宿主侧 `registerTaskMemory()` 已经把进度**主动
 * 注入了它的上下文**（每次组装 prompt 现读任务库）。
 *
 * 为什么不让客户端规则匹配"进度"字样、直接念这个接口的 `speech`：
 *   1. **判据会重复**：`renderProgressSpeech` 已经写在宿主，客户端再
 *      按关键词拦一道，就又多出一份"什么算问进度"的判据（本项目反复
 *      吃过判据漂移的亏）；
 *   2. **问答被截断**：用户很少只问"进度"两个字 —— "刚才那个报表到哪了"
 *      后面往往跟着"顺便把日期的口径改成上季度"。规则拦下来只会念一段
 *      固定文案，**后半句直接丢掉**；
 *   3. **语气对不上**：走 LLM 才能顺着他刚才那句话回答，而不是播报
 *      一段模板。
 *
 * 留着它是为了**探针与排障**（真机上一步拿到"库里现在有几个任务、
 * 卡在哪儿"），以及将来若要做"面板上的进度卡片"可直接复用它。
 * 若哪天决定改成语音直答，**判据必须落在宿主**（同 `/tasks` 的纪律）。
 *
 * @returns `{ ok, total, counts, items, speech }`。
 */
export async function tasks() {
	const response = await request("/tasks", { method: "GET" });
	return response.json();
}

/**
 * V1.6：取专家工作态（卡通桌宠的忙闲 + 当前任务）。
 * @returns `{ at, workers:[{id,label,busy,task,...}], activeCount }`；失败返回 null。
 */
export async function activities() {
	try {
		const response = await request("/activities", { method: "GET", timeoutMs: 8000 });
		return await response.json();
	} catch {
		return null;
	}
}

/**
 * 请求上游转写（仅 http 引擎使用）。
 * @param blob - 音频。
 * @param language - 语言提示。
 * @returns `{ text }`。
 */
export async function transcribe(blob, language) {
	const response = await request("/asr", {
		method: "POST",
		headers: {
			"content-type": blob.type === "" ? "audio/webm" : blob.type,
			"x-voice-language": language,
		},
		body: blob,
		timeoutMs: 30000,
	});
	return response.json();
}

/**
 * 请求上游合成（仅 http 引擎使用）。
 * @param text - 要念的文本。
 * @param options - `{ signal? }`。
 * @returns `{ blob }`。
 */
export async function synthesize(text, options = {}) {
	const response = await request("/tts", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
		timeoutMs: 12000,
		signal: options?.signal ?? null,
	});
	return { blob: await response.blob() };
}

/**
 * 请求本机 WAV 合成（Windows SAPI5 宿主直出 WAV，供 WebAudio 播放与信号级回音相减）。
 * @param text - 要念的文本。
 * @param options - `{ rate?, voice?, signal? }`。
 * @returns `{ blob }`。
 */
export async function synthesizeLocal(text, options = {}) {
	const response = await request("/tts/local", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			text,
			rate: options.rate ?? 1,
			voice: options.voice ?? "",
		}),
		timeoutMs: 12000,
		signal: options?.signal ?? null,
	});
	return { blob: await response.blob() };
}

/**
 * 探测宿主健康状态（含能力自省）。
 * @returns 健康体；失败返回 `null`。
 */
export async function health() {
	try {
		const response = await request("/health", { method: "GET", timeoutMs: 8000 });
		return await response.json();
	} catch {
		return null;
	}
}
