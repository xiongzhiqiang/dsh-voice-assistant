/**
 * 配置归一化（宿主半）。
 *
 * ## 为什么宿主半要重做一遍归一化
 *
 * `cordis.patch.yml` 是**用户可编辑**的 YAML，没有任何 schema 校验：类型写错、
 * 数值越界、枚举拼错都是常态。客户端半不能因为一个 `rate: "1.2"`（字符串）
 * 就整片语音链路崩掉，所以把「容错 + 夹取」全部收在宿主半，客户端拿到的
 * 永远是已归一化的值。
 *
 * ## 为什么密钥不进客户端的配置
 *
 * ASR/TTS 走宿主代理时，`apiKey` 只应存在于宿主进程。`clientConfig()`
 * 显式做白名单拷贝（而不是黑名单删除）：以后往配置里加敏感字段时，
 * 忘记加进白名单只会"功能没生效"，不会"密钥泄漏到浏览器"。
 */
import { DEFAULT_PERSONA, DEFAULT_AGENT_SESSION_ID } from "./agent.js";
import { mergeWorkerSources, normalizeWorkers, workerTargets } from "./workers.js";
import { ROUTE_LIMITS } from "./router.js";
import { API_PREFIX } from "./api-prefix.js";
import { avatarName } from "./avatars.js";

/** 语速夹取范围（speechSynthesis 与多数 TTS 端点都接受 0.5–2）。 */
const RATE_MIN = 0.5;
const RATE_MAX = 2;

/** 休眠超时夹取范围：低于 5s 会在正常一句话的停顿里误睡，高于 10min 等于没有休眠。 */
const IDLE_MIN = 5000;
const IDLE_MAX = 600000;

/** 单段录音夹取范围：低于 2s 录不全一句话，高于 60s 会让转录延迟不可接受。 */
const SEG_MIN = 2000;
const SEG_MAX = 60000;

/**
 * 润色超时夹取范围（V2.6 上界重设）。
 *
 * ⚠️ **这个值是"天花板"，不是"耗时"** —— 它只在模型**挂住**时生效，
 * 与稳态延迟无关。所以"缩减润色时间"不能靠把它调小：调小不会让任何一次
 * 正常的润色变快，只会把"慢但会成功"的那几次变成失败（然后降级成规则清理，
 * 用户拿到没润色的句子）。真正的收益只有一处 —— **挂住时的最坏等待减半**。
 *
 * 上界从 30s 降到 15s，下界 2s 不变：
 *   - 真机实测稳态耗时 **0.3–0.9 秒**（`/polish` 往返，见 README 第 2 节），
 *     15s 已留了十几倍余量；
 *   - 30s 太久：模型一旦挂住，用户要等满 30 秒才拿到规则清理的兜底结果，
 *     而语音场景里超过 ~10 秒没有回应，用户已经在重说了。
 *
 * 下界仍是 2s：低于它就几乎**必然**超时（把每次都降级，等于关掉润色）。
 */
const POLISH_MIN = 2000;
const POLISH_MAX = 15000;

/** 委托任务的完成等待夹取范围：太短会误杀长任务，太长会让卡住的任务永远占着队列。 */
const JOB_TIMEOUT_MIN = 30000;
const JOB_TIMEOUT_MAX = 900000;

/** 审批/提问的语音应答窗口夹取范围：太短听不完问题，太长 agent 干等。 */
const ANSWER_MIN = 5000;
const ANSWER_MAX = 300000;

/**
 * "一轮说完"的静音阈值夹取范围（V2.6 下界重设）。
 *
 * ## 下界为什么从 3s 降到 500ms
 *
 * 原来的下界 3s 是**在没有全双工打断时**的取值：那时截了半句的代价是
 * "用户必须重说一遍"（纯损失），所以宁可多等也不能截。V2.6 补上了双工
 * 打断（播报态能抢话、思考态能丢弃重来），截半句的代价降级成"用户接着
 * 说完即可"，延迟收益第一次超过截断代价 —— 于是下界可以下探。
 *
 * ## 为什么是 500ms 而不是 0
 *
 * 0 会把同一句话的每个识别片段都提交一次（引擎自己切段就要 700ms 静音），
 * 一个意图被拆成多轮、每轮都触发润色 + 路由两次 LLM 往返。500ms 是
 * "刚好能把片段边界与真实停顿区分开"的最小值。
 *
 * ## ⚠️ 感知延迟 ≠ 本值
 *
 * 本值只是上层轮次门槛。片段到达前该计时不开始，而引擎 VAD 常规档要
 * 静音 700ms 才收尾 → **实际感知延迟约 1.2 秒**。要压到 500ms 量级必须
 * 连 VAD 收尾帧一起下调（会拉低识别精度），本次未做。
 *
 * 上界 10min：再长等于永不自动提交，只能靠单击语音球，交互上不可接受。
 */
const SILENCE_MIN = 500;
const SILENCE_MAX = 600000;

/** 单轮硬上限夹取范围：必须**大于**静音阈值才有意义（否则静音判据永远轮不到）。 */
const MAXTURN_MIN = 10000;
const MAXTURN_MAX = 1800000;

/**
 * 工单确认等待时长的夹取范围（V2.4.8）。
 *
 * 下界 5s：短于它用户连工单都听不完。上界 60s：等于默认的
 * `sleep.idleTimeoutMs` —— 再长就会与「静默 60s 自动休眠」撞车，
 * 工单会被休眠吞掉（用户还没答话，助手已经睡了）。
 */
const CONFIRM_TIMEOUT_MIN = 5000;
const CONFIRM_TIMEOUT_MAX = 60000;

/**
 * 取字符串，剥空白；非字符串或空串时用兜底值。
 * @param value - 原始值。
 * @param fallback - 兜底值。
 */
function text(value, fallback) {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	return trimmed === "" ? fallback : trimmed;
}

/**
 * 取字符串数组（去空、去重、保序）。
 * @param value - 原始值；接受字符串（单个）或数组。
 * @param fallback - 兜底数组。
 */
function textList(value, fallback) {
	if (typeof value === "string") {
		const one = value.trim();
		return one === "" ? fallback : [one];
	}
	if (!Array.isArray(value)) return fallback;
	const out = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed === "" || out.includes(trimmed)) continue;
		out.push(trimmed);
	}
	return out.length === 0 ? fallback : out;
}

/**
 * 取布尔；只认真正的布尔值，避免 `"false"` 被当成真。
 * @param value - 原始值。
 * @param fallback - 兜底值。
 */
function bool(value, fallback) {
	return typeof value === "boolean" ? value : fallback;
}

/**
 * 取数字并夹取；非有限数时用兜底值。
 * @param value - 原始值（字符串数字也接受，YAML 里引号很常见）。
 * @param fallback - 兜底值。
 * @param min - 下界。
 * @param max - 上界。
 */
function number(value, fallback, min, max) {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

/**
 * 取枚举值；不在白名单内时用兜底值（并保持大小写不敏感，`WebSpeech` 也认）。
 * @param value - 原始值。
 * @param allowed - 白名单。
 * @param fallback - 兜底值。
 */
function oneOf(value, allowed, fallback) {
	if (typeof value !== "string") return fallback;
	const lowered = value.trim().toLowerCase();
	for (const candidate of allowed) {
		if (candidate.toLowerCase() === lowered) return candidate;
	}
	return fallback;
}

/**
 * 归一化一个 HTTP 端点配置。
 *
 * `baseURL` 为空 = 该能力未配置（客户端据此把对应引擎标为不可用），
 * 而不是"用默认值偷偷发请求" —— 语音数据外发必须由用户显式填地址。
 *
 * @param raw - 原始配置。
 * @param model - 默认模型名。
 * @param voice - 默认音色名（仅 TTS 用）。
 */
function endpoint(raw, model, voice) {
	const source = raw !== null && typeof raw === "object" ? raw : {};
	const out = {
		baseURL: text(source.baseURL, ""),
		apiKey: text(source.apiKey, ""),
		model: text(source.model, model),
	};
	if (voice !== undefined) out.voice = text(source.voice, voice);
	if (source.maxSegmentMs !== undefined) out.maxSegmentMs = number(source.maxSegmentMs, 15000, SEG_MIN, SEG_MAX);
	return out;
}

/**
 * 归一化整份插件配置。
 * @param raw - `cordis.patch.yml` 里的 `config`。
 * @returns 结构稳定的配置对象（字段齐全，无 `undefined`）。
 */
export function normalizeConfig(raw) {
	const source = raw !== null && typeof raw === "object" ? raw : {};
	const wake = source.wake !== null && typeof source.wake === "object" ? source.wake : {};
	const sleep = source.sleep !== null && typeof source.sleep === "object" ? source.sleep : {};
	const asr = source.asr !== null && typeof source.asr === "object" ? source.asr : {};
	// V2.1：内置识别后端（不依赖 dsh-ears / voice-input-bundle 是否安装）。
	const asrLocal = asr.local !== null && typeof asr.local === "object" ? asr.local : {};
	// V2.4.6：decode 前语音有效性门控的应急开关（默认开）。阈值不建议暴露，
	// 改判据应改代码 + 补回归，避免线上随意调参把唤醒词吞掉。
	const asrGate = asrLocal.speechGate !== null && typeof asrLocal.speechGate === "object" ? asrLocal.speechGate : {};
	const tts = source.tts !== null && typeof source.tts === "object" ? source.tts : {};
	const polish = source.polish !== null && typeof source.polish === "object" ? source.polish : {};
	const session = source.session !== null && typeof source.session === "object" ? source.session : {};
	const ui = source.ui !== null && typeof source.ui === "object" ? source.ui : {};
	const agent = source.agent !== null && typeof source.agent === "object" ? source.agent : {};
	const answers = source.answers !== null && typeof source.answers === "object" ? source.answers : {};
	const turn = source.turn !== null && typeof source.turn === "object" ? source.turn : {};
	const memory = source.memory !== null && typeof source.memory === "object" ? source.memory : {};
	const routing = source.routing !== null && typeof source.routing === "object" ? source.routing : {};
	const interactions = source.interactions !== null && typeof source.interactions === "object" ? source.interactions : {};
	const confirm = source.confirm !== null && typeof source.confirm === "object" ? source.confirm : {};
	const tasks = source.tasks !== null && typeof source.tasks === "object" ? source.tasks : {};
	const smallTalk = source.smallTalk !== null && typeof source.smallTalk === "object" ? source.smallTalk : {};

	const wakeWord = text(wake.word, "小凤");
	// 别名里剔掉唤醒词本身，避免匹配表里重复。
	const aliases = textList(wake.aliases, ["小风", "晓凤", "小枫", "小丰", "小峰"]).filter(
		(alias) => alias !== wakeWord,
	);

	// V2.2：专家定义的唯一真相源是目录 JSON（expertDirs）。YAML 内联来源
	// （workers/experts）仅作目录缺失时的兼容兜底。在归一化 worker 之前扫描，
	// 这样磁盘上增删一个 JSON 就等于增删一位专家。
	// 问题**不在这里打日志**（本函数要能在无 logger 的单测里跑），
	// 而是随配置返回、由宿主在装配时落进启动日志与 health。
	const expertSources = mergeWorkerSources(routing.workers, routing.experts, routing.expertDirs, routing.expertDir);

	// 「声音停止多久 = 这一轮说完了」。V2.6 默认 **500ms**（配合全双工打断：
	// 截了半句用户接着说即可，不必重说）。先夹取出来，下面 maxTurnMs 的下界依赖它。
	const silence = number(turn.silenceMs, 500, SILENCE_MIN, SILENCE_MAX);

	return {
		wake: {
			word: wakeWord,
			aliases,
			inlineCommand: bool(wake.inlineCommand, true),
			// V2.4.7：喊唤醒词后**出声**应答（此前只有界面文字 + 提示音）。
			// 关掉则退回旧行为（只显示文字），给"不想被吵到"的用户留退路。
			ackEnabled: bool(wake.ackEnabled, true),
			// 应答文案。**同时**用于界面提示与朗读，保证"看到的"等于"听到的"。
			// 不要太短：文本级回声防线（`echo.js`）有 4 字下限，极短应答被
			// 麦克风录回来时可能够不到下限而被当成新指令。当前 6 字留有余量。
			ackText: text(wake.ackText, "嗯，我在，您请说。"),
		},
		language: text(source.language, "zh-CN"),
		sleep: {
			idleTimeoutMs: number(sleep.idleTimeoutMs, 60000, IDLE_MIN, IDLE_MAX),
			// V2.4.2：默认改为**常听唤醒词**。此前是死配置（文档说设 true 就能
			// 随时喊醒，controller 里却从没引用），休眠无条件关麦 → 用完一轮后
			// 再喊「小凤」必然唤不醒。内置 ASR 是本地推理，音频只走 127.0.0.1，
			// 常开麦不上传云端；用户仍可在设置面板关掉（落 localStorage）。
			keepWakeWord: bool(sleep.keepWakeWord, true),
			chime: bool(sleep.chime, true),
		},
		asr: {
			// auto       = 浏览器识别优先，失败时按死名单降级（ears / sensevoice / http）
			// ears       = 强制走本地 Whisper（V2.1 起用项目内置实现，不再依赖 dsh-ears）
			// sensevoice = 强制走本地 SenseVoice（V2.1 起用项目内置实现，不再依赖官方 bundle）
			// webspeech  = 只用浏览器 Web Speech
			// http       = 只用本插件宿主代理的 OpenAI 兼容端点
			engine: oneOf(asr.engine, ["auto", "ears", "sensevoice", "webspeech", "http"], "auto"),
			// V2.1：内置推理后端的档位。识别引擎名沿用旧值（兼容用户偏好），
			// 但实现完全在项目内：模型/原生包在 vendor/ 与 .data/asr/。
			local: {
				enabled: bool(asrLocal.enabled, true),
				whisperModel: oneOf(
					asrLocal.whisperModel,
					["tiny", "base", "small", "medium", "large", "turbo"],
					"small",
				),
				sensevoicePrecision: oneOf(asrLocal.sensevoicePrecision, ["int8", "fp32"], "int8"),
				// 短片段自动语言检测必错（见项目笔记坑十），Whisper 必须钉死中文。
				whisperLanguage: text(asrLocal.whisperLanguage, "zh"),
				// V2.4.3：短于该秒数的音频不再过宿主 Silero VAD，直接整段 decode。
				// 浏览器侧 VAD 已切好段，二次切句会把「小凤」两字整段吞掉。
				shortUtteranceSeconds: number(asrLocal.shortUtteranceSeconds, 3, 0.2, 30),
				// SenseVoice / Silero 推理线程数：0 表示按本机 CPU 核数自动选（2–6 核）。
				threads: Math.floor(number(asrLocal.threads, 0, 0, 16)),
				// V2.4.6：门控默认启用；误杀时写 false 应急关闭，无需重启改代码。
				speechGate: { enabled: bool(asrGate.enabled, true) },
			},
			http: endpoint(asr.http, "whisper-1"),
		},
		tts: {
			engine: oneOf(tts.engine, ["browser", "http"], "browser"),
			voice: text(tts.voice, ""),
			rate: number(tts.rate, 1, RATE_MIN, RATE_MAX),
			http: endpoint(tts.http, "tts-1", "alloy"),
		},
		polish: {
			enabled: bool(polish.enabled, true),
			style: oneOf(polish.style, ["clean", "concise", "structured"], "clean"),
			provider: text(polish.provider, ""),
			model: text(polish.model, ""),
			// ⚠️ **这是"天花板"，不是"耗时"**：真机实测稳态往返
			// **0.3–0.9 秒**（首调含冷启动 0.86s），本值只在模型**挂住**时生效。
			// 因此"缩减润色时间"不会因为调小它而变快 —— 收益全在"挂住时
			// 的最坏等待"上（5s vs 8s）。**这是本次需求②能拿到的全部**，
			// 稳态延迟由链路结构决定（见 README 第 2 节）。
			//
			// 默认 8000 → 5000：实测最慢 0.9s，5s 仍留 5.5 倍余量；
			// 再往下（如 3s）余量只剩 3 倍，网络抖动或大模型排队就会
			// 偶发降级成规则清理（用户拿到没润色的句子），得不偿失。
			timeoutMs: number(polish.timeoutMs, 5000, POLISH_MIN, POLISH_MAX),
			fallback: bool(polish.fallback, true),
		},
		session: {
			mode: oneOf(session.mode, ["persistent", "dedicated", "active"], "persistent"),
			title: text(session.title, "小凤语音会话"),
			workspace: text(session.workspace, ""),
			// 常驻会话在侧边栏的标注名。
			//
			// 为什么是"标注"而不是"隐藏"：DSH **没有**安全的隐藏机制，两条候选
			// 路都会把助手弄坏（实测 + 读源码确认）：
			//   - `archiveSession(id)`：本 profile 注册了 `ArchivedSessionGate`，
			//     它对 `agent/pre-step` 直接 reject —— 归档后助手再也跑不了模型。
			//   - `meta.origin:'subagent'`：宿主按普通 id 访问时抛
			//     `session/agent-busy`（"subagent Sessions require their durable
			//     parent address"），而插件的会话桥正是按普通 id retain 的。
			// 与其做一条"看不见但连不上"的会话，不如让它在侧边栏**一眼可辨**：
			// 用户知道那是常驻助手，不会误以为是自己的对话。
			//
			// 空字符串 = 不改名（用户自己管理标题）。
			//
			// 注意这里**不能**用 `text(...)`：那个 helper 把空串当"没填"而回落到
			// 兜底值，于是注释承诺的"留空即关闭"会变成静默失效 —— 用户写了
			// `label: ''` 以为关掉了标注，实际仍被改成默认名。所以显式区分
			// 「非字符串（没配）」与「空串（明确要求关闭）」两种意图。
			label:
				typeof session.label === "string" ? session.label.trim() : "小凤 · 常驻助手",
		},
		ui: {
			position: oneOf(ui.position, ["bottom-right", "bottom-left", "bottom-center"], "bottom-right"),
			accent: /^#[0-9a-fA-F]{6}$/.test(String(ui.accent ?? "")) ? String(ui.accent) : "#2f6bff",
			showTranscript: bool(ui.showTranscript, true),
		},
		agent: {
			enabled: bool(agent.enabled, true),
			sessionId: text(agent.sessionId, DEFAULT_AGENT_SESSION_ID),
			cwd: text(agent.cwd, ""),
			persist: bool(agent.persist, true),
			persona: text(agent.persona, DEFAULT_PERSONA),
			// 模型路由。**两项都留空**（默认）表示跟随宿主 agentDefaultModel，
			// 即用户在界面上选的那个模型 —— 常驻 agent 会和 UI 会话用同一个。
			// 都填了才覆盖。只填一项视为无效，回落到默认。
			provider: text(agent.provider, ""),
			model: text(agent.model, ""),
			// 能力集 preset（坑十三）：`registry.create()` 的 agent 不带 preset 时
			// 没有文件/命令工具；这里指定挂哪个（默认 standard，与 web 界面会话
			// 同款）。写 `none` = 显式关闭（回到只有全局插件工具的旧行为）。
			preset: text(agent.preset, "standard"),
			// V2.4.5：根 agent「小凤」单独的能力集，**默认 none** —— 助手只做
			// 理解/识别/分发/跟进/汇总，不碰文件、命令、工具等耗时活。
			// 与上面的 preset 分开：专家必须继续用 standard，否则所有领域
			// 专家一起失去执行能力，整个派单架构就空转了。
			rootPreset: text(agent.rootPreset, "none"),
			// 是否**允许**在思考中插话纠偏（steer）。
			// 注意这只是"允许"，真正开麦还要 `turn.steerWhileThinking` 也为真 ——
			// 两个都开才会在思考中保持麦克风。默认只允许、不开麦：常驻 agent
			// 跑长任务时，环境里任何人声都会被当成插话注入正在跑的 turn。
			steer: bool(agent.steer, true),
		},
		routing: {
			// 两层 agent 架构的第一层：语音助手做 router，把指令派给 worker 专家。
			// 关闭时行为与旧版本完全一致（全部进根 agent「小凤」）。
			enabled: bool(routing.enabled, true),
			// 路由 LLM 调用超时（毫秒）。超时/失败一律降级 general + 原文。
			//
			// ⚠️ **这是"天花板"，不是"耗时"** —— 真机实测稳态往返
			// **1.0–1.5 秒**（`/route`，见 README 第 2 节与该次实测记录），
			// 本值只在模型**挂住**时生效。所以"缩减思考时间"不能靠调小它：
			// 调小不会让任何一次正常路由变快，只会把"慢但会成功"的那次
			// 变成降级。收益仅在"挂住时的最坏等待"上。
			//
			// ## 为什么是 8s，为什么**不能**降到 6s
			//
			// 历史：默认曾是 6s，真机实测**冷启动首调约 6.0s** —— 上限正好压在
			// 边界上，首次说话偶发降级。而降级后果被需求③放大：指令落到
			// general「小凤」身上，它按设计不聊临床/生医/科研，用户听到的是
			// 一句职责说明而不是真实执行。所以那次**特意**把它提到 10s。
			//
			// 本次降到 8s（而不是需求里的 6s）：8s 相对 6s 的冷启动仍有 33%
			// 余量，而 6s 等于把那个已修过的缺陷原样搬回来。要再往下压，
			// 必须先拿到"冷启动到底多久"的新实测，不能凭感觉。
			timeoutMs: number(routing.timeoutMs, 8000, ROUTE_LIMITS.min, ROUTE_LIMITS.max),
			// 客户端轮询 /reports 的间隔（毫秒）。worker 完成后的要点汇总靠它取回。
			reportPollMs: number(routing.reportPollMs, 1500, 500, 10000),
			// 单个委托任务的最长等待时间（毫秒）。超时按失败汇报，绝不无限挂着。
			// 典型触发场景：worker 请求沙箱提权/人工确认，而语音助手按设计不代答。
			jobTimeoutMs: number(routing.jobTimeoutMs, 300000, JOB_TIMEOUT_MIN, JOB_TIMEOUT_MAX),
			// 用户自定义专家的**目录**（需求①的扩展入口，两种写法都支持）：
			//
			//   ① 只写目录：该目录下每个 `*.json` 文件是一位专家，形如
			//      `{"id":"chem","label":"小化 · 化学","persona":"...","description":"..."}`
			//      —— 不必改 cordis.patch.yml，丢文件即生效；
			//   ② 直接写专家对象数组：与 `routing.workers` 同格式，便于一次性配置。
			//
			// V2.2：目录下每个 `*.json` 是一位专家，是专家定义的唯一真相源。
			// 只有目录全部不可读时才回退到内联 workers/experts（兼容旧配置）。
			expertDirs: textList(routing.expertDirs, [text(routing.expertDir, "")].filter((item) => item !== "")),
			// 内联的专家定义（数组形式）；目录可用时不参与花名册。
			experts: Array.isArray(routing.experts) ? routing.experts : [],
			// 专家来源合并过程里的问题（health 可见：丢进去的 JSON 写坏了要知道）。
			problems: expertSources.problems.slice(),
			// worker 清单（= general 锚点 + 目录专家；general 恒在且指向根 agent）。
			workers: normalizeWorkers(
				expertSources.items,
				text(agent.sessionId, DEFAULT_AGENT_SESSION_ID),
			),
		},
		answers: {
			// 语音应答：**只做「模型提问」（`ask_user_question`），不做「工具审批」**。
			//
			// 为什么不做工具审批（`approval/request`）：那条 seam 放行的是
			// **有副作用的操作**（跑 bash、写文件），语音误听（环境人声、
			// 识别错字）会造成真实损害；而提问只是"要一个信息"，答错最多
			// 重问一次。所以工具审批一律交回界面，语音只念、不答。
			//
			// 历史：这里曾有 `approvalTimeoutMs`，在范围收窄后成了**死配置**
			// —— 读它没有任何代码路径，留着只会让用户以为开了就有审批播报。
			questionTimeoutMs: number(answers.questionTimeoutMs, 60000, ANSWER_MIN, ANSWER_MAX),
			// 念问题前响一声提示音（沿用 `sleep.chime` 的总开关）。
			chime: bool(answers.chime, true),
			// 用户没答上时把问题再念一遍（**最多一次**：重复念会变成骚扰，
			// 而且问题本来就在界面上，用户不看屏幕是他自己的选择）。
			repeatOnce: bool(answers.repeatOnce, true),
		},
		interactions: {
			// 需求④：把"需要用户介入的信息"收进**一条按时间排序的流**。
			//
			// 三类来源本来是各自实时播报的：权限审核与模型提问来自**会话事件**
			// （宿主侧旁听），结果汇报来自委托中枢。不收进同一条流的话，两件
			// 几乎同时发生的事谁先出声取决于哪条通道先跑完 —— 用户听到的顺序
			// 是乱的。收进来之后，客户端只按这一条流的 `at` 顺序播报。
			enabled: bool(interactions.enabled, true),
			// 权限审核是否播报。**播报 ≠ 代答**：语音一律不替用户允许/拒绝
			// （见上面 answers 的说明），这里只控制"要不要念一句提醒"。
			// 关掉它只在一种情况下有意义：用户觉得提示音太吵（审批卡仍在界面上）。
			announceApprovals: bool(interactions.announceApprovals, true),
			// 模型提问是否播报。与 `answers` 段的区别：那里是**作答**通道的
			// 设置，这里只是"要不要念出来"。
			announceQuestions: bool(interactions.announceQuestions, true),
			// 客户端轮询 `/interactions` 的间隔（毫秒）。
			pollMs: number(interactions.pollMs, 1500, 500, 10000),
			// 队列保留条数上限。
			limit: number(interactions.limit, 200, 10, 1000),
			// 需求②：刷新后"追补窗口"（毫秒）。
			//
			// 播报水位现在会持久化（客户端 `ledger.js`），于是用户关掉页面
			// 一整天再回来时，水位停在一天前，服务端队列里那些旧条目会被
			// 一次性念完 —— 比重复播报更糟。这个窗口规定：`at` 比"现在 −
			// 窗口"更老的条目**记账但不播**（游标照常推进）。
			//
			// 默认 10 分钟 = "用户去倒了杯水回来"的量级：这个范围内的内容
			// 多半还没听到，补播有价值；再老的就是噪音。
			// **写 0 = 关掉窗口限制**（全部补播，用于调试）。
			catchupWindowMs: number(interactions.catchupWindowMs, 600000, 0, 86400000),
		},
		memory: {
			// 是否把「记忆」注册成**全局** prompt 段（对 DSH 里所有会话生效）。
			//
			// 与 `agent.persona` 的关键区别就是**作用域**：
			//   - `agent.persona` 注册在 **agent 作用域**（composeAgentScope 里
			//     用的是 agent 的 ctx），只对常驻这一只 agent 生效；
			//   - 本项注册在**根作用域**（插件 apply 拿到的 ctx），对全部会话生效。
			// 这正是"记忆为全局记忆"这条需求的落点。
			//
			// 默认 **false**：往全局系统提示里注入文字是有代价的（每个会话、每一轮
			// 都占 token，还可能影响用户自己的会话行为），必须由用户显式开启。
			global: bool(memory.global, false),
			// 全局记忆正文。留空 = 不注册（即使 global 为真）。
			text: text(memory.text, ""),
		},
		turn: {
			// 「声音停止多久 = 这一轮说完了」。V2.6 默认 500ms（见 SILENCE_MIN 的长注释）。
			silenceMs: silence,
			// 单轮硬上限：连续不断说话时的安全阀，保证总会提交一次。
			// 夹取时**下界抬到 silenceMs + 5s** —— 若上限小于静音阈值，
			// 静音判据永远轮不到，语义就反了。
			maxTurnMs: number(turn.maxTurnMs, Math.max(silence + 5000, 300000), Math.max(silence + 5000, MAXTURN_MIN), MAXTURN_MAX),
			// 识别到的话若就是助手自己刚说的，丢弃（防"自说自话"）。
			echoGuard: bool(turn.echoGuard, true),
			// 思考中是否开麦（V2.6 全双工：默认 **true**）。开着的话思考期也能听、
			// 能打断；环境噪声的误入由两道闸兜住（`echo.js` 文本级回声比对 +
			// `asr.speechGate` 语音有效性闸），误触发的后果只是"重来一轮"。
			//
			// 与 `agent.steer` 配合出两档语义（详见 cordis.patch.yml 的说明）：
			//   steer=true  → 识别到的话**注入**当前 turn（插话纠偏，不丢弃）；
			//   steer=false → 识别到的话当**打断**：丢弃当前思考、重新提交。
			// 判据集中在 `src/client/core/listen-policy.js` 与 controller 的
			// THINKING 分支，两处共用，不许各写一份。
			steerWhileThinking: bool(turn.steerWhileThinking, true),
			// V2.6：播报期间保持开麦、允许文本级打断（无 AEC 阶段 1）。
			// 默认开；显式 false 退回旧的"播报即关麦"半双工行为。
			barge: bool(turn.barge, true),
			/**
			 * 打断资格的**净字符下限**（V2.7，需求：容易被环境打断）。
			 *
			 * ## 它管什么
			 *
			 * 只有**净字符数达到本值**的片段才够格打断思考或播报
			 * （净字符 = 去掉标点/空白/符号后的字数）。判据在
			 * `src/client/core/barge-policy.js`。
			 *
			 * ## 为什么默认是 4（而不是 V2.6 的 2）
			 *
			 * V2.6 的插话判据只查"是不是自己刚说过的"（`detectEcho`），
			 * 下限 2 字。环境里的旁人短促人声、噪声幻觉（「嗯。」「我。」
			 * 「对。」）**不是助手说的**，躲得过回声比对，却一路够格打断
			 * —— 用户的主观感受就是"动不动被环境打断"。
			 *
			 * 4 字恰好把噪声幻觉那一族（1–2 字中文、2–3 字母英文）全挡掉，
			 * 而真插话（"等一下""我说错了""换成 hg38"）都远超 4 字。
			 *
			 * ## 夹取范围 2–20
			 *
			 * 下界 2：**不允许 0/1** —— 那等于退回 V2.6 被环境噪声打穿的状态，
			 * 是这次要修的那个缺陷本身。上界 20：再高真插话就要说一整句才生效，
			 * 用户体感会变成"说了不停"。
			 *
			 * ⚠️ 纯文本判据**挡不住"旁人正在说一句完整的话"**（那需要 AEC 或
			 * 说话人分离）。能确定兑现的是短碎片与自身回音变形体不再打断。
			 */
			bargeMinChars: number(turn.bargeMinChars, 4, 2, 20),
		},
		/**
		 * V2.4.8 工单确认闸：意图识别之后、任务分发之前，先把识别结果念回成
		 * 一张工单（任务 + 目标专家），**语音二次确认**后才真正派单。
		 *
		 * **范围（用户裁定）：只对真专家**。通用（`general`）与无路由
		 * （语音助手自己处理）**直接执行、不出工单** —— 那两条路径没有
		 * "派错人"的风险（任务落在用户正在对话的这个助手里，理解偏了当场
		 * 就能纠正），而专家派单是**不可挽回**的（后台真的去动文件、跑命令）。
		 * 判据在 `src/client/core/work-order.js` 的 `requiresWorkOrder()`。
		 *
		 * 为什么默认开：专家派单**有副作用**，而语音识别必然有字错。
		 * 派错的代价远大于多问一句。
		 *
		 * 关闭方式：`enabled: false` 是**总开关**，关掉后连专家也不再确认，
		 * 退回 V2.4.7 的直接派单行为。
		 */
		confirm: {
			enabled: bool(confirm.enabled, true),
			// 念完工单等用户回话的时限（毫秒）。超时即作废，不派单。
			// 下界 5s：短于它用户连工单都听不完；上界 60s：长于它与
			// `sleep.idleTimeoutMs`（60s 空闲休眠）撞车，工单会被休眠吞掉。
			timeoutMs: number(confirm.timeoutMs, 20000, CONFIRM_TIMEOUT_MIN, CONFIRM_TIMEOUT_MAX),
			// 工单朗读文案。`{task}` 是任务原文（按 maxTaskChars 截断），
			// `{worker}` 由客户端拼成"交给XX"整段。留空用内置句式。
			template: text(confirm.template, ""),
			// 任务在**朗读**里的截断长度。长指令念全，用户听不完就错过确认窗口。
			// 界面仍显示完整原文 —— 截断只影响耳朵，不影响核对。
			maxTaskChars: number(confirm.maxTaskChars, 60, 10, 400),
		},
		/**
		 * V2.5 任务持久化（需求 1/2）。
		 *
		 * 这里**只有"任务状态要不要进助手记忆"这一个旋钮** —— 库文件位置、
		 * 状态机、状态推进全都不该由用户配：前者有 `DSH_VOICE_TASKS_DB` 环境变量
		 * 兜住（避免把本机绝对路径写进可分享的配置），后者是**判定逻辑**，
		 * 一改就会出现"配置说一套、代码做另一套"的经典漂移。
		 */
		tasks: {
			/**
			 * 任务进度是否注册成 prompt 段（需求 2：状态是记忆的一部分）。
			 *
			 * 默认 `true`：这条段的成本很低（无任务时空串、不占 token），
			 * 而收益是助手**答得上"那个活跑到哪了"**。关掉它助手就退回
			 * "不知道"或者现编一个进度 —— 后者比不知道更糟。
			 */
			memory: bool(tasks.memory, true),
			/**
			 * 段里最多列几条（默认 6）。
			 *
			 * 上界 20：这段每轮都会进上下文，条数就是**每轮的固定 token 开销**。
			 * 下界 1：为 0 等于关掉，但你该用 `memory: false` 表达那个意图
			 * （语义清晰，且即使 `renderTaskMemory` 行为变了也不会踩空）。
			 */
			memoryItems: number(tasks.memoryItems, 6, 1, 20),
			/**
			 * 结果播报完成后要不要追问确认（需求 3）。
			 *
			 * 判据在**客户端**（只有它知道"汇报真的念完了没有" —— 宿主侧
			 * 没有出声这个事件），所以这里只管夹取与下发。
			 *
			 * 关掉它 = 退回 V2.4.7：结果照念，但没有确认闭环，
			 * 任务会永远停在 `run_done`（不会被记成"用户确认完成"）。
			 */
			announce: bool(tasks.announce, true),
			/**
			 * 追问发出后，**多久之内**用户的话才算是回答它（毫秒，默认 10 分钟）。
			 *
			 * ## 为什么这条闸必须有（而不是"一直等着"）
			 *
			 * 用户确认会落到 `user_confirmed`，而那是**终态、没有出口**
			 * （见 task-status.js 的迁移表）。所以一次误判的代价是
			 * "把一个其实没做完的任务永久结掉"。窗口期满后迟到的
			 * "好的"就只是普通指令，不会误结账。
			 *
			 * 下界 30s：短于它用户看完屏幕再回话就过期了；
			 * 上界 1 小时：长于它这条闸已经拦不到什么有意义的话了。
			 */
			confirmWindowMs: number(tasks.confirmWindowMs, 600000, 30000, 3600000),
		},
		/**
		 * 本地规则库（V2.7）：常用闲聊与基础控制的**免 LLM** 应答。
		 *
		 * ## 为什么值得单开一个配置块
		 *
		 * 说一句「你好」原本要走三跳含 LLM 的往返（润色 → 路由 → 根 agent），
		 * 用户主观感受是"说句你好要等好几秒"。规则库在**本地**接住这一类话：
		 * 零网络往返、零 LLM，命中的那一句当场就有回复。
		 *
		 * 判据与词表在 `src/client/core/small-talk.js`（纯函数，可离线穷举），
		 * 这里只下发**开关** —— 词表属于判定逻辑，让用户配一份自己的词表会
		 * 出现"配置说一套、代码做另一套"的漂移，而且它必须与工单闸的词表
		 * 保持**不相交**（否则一句「好的」会被当成闲聊回掉、工单永远等不到
		 * 确认），这条约束只有代码里能守住。
		 *
		 * 默认 `true`：命中面很窄（只认整串恰好命中的常用语），
		 * 未命中一律走原链路，**没有行为回退**。要临时排查"是不是规则库
		 * 把话吞了"，设 `false` 即可（或看 `__xfvDebug.smallTalkInfo()` 流水）。
		 */
		smallTalk: {
			enabled: bool(smallTalk.enabled, true),
		},
	};
}

/**
 * 裁出可以安全下发到浏览器的配置。
 *
 * 白名单式拷贝：`*Key` 一律不出现。同时补上两个**派生**字段，
 * 让客户端不必自己判断"这个引擎到底能不能用"：
 *   - `asr.httpReady` / `tts.httpReady`：baseURL 是否已填。
 *   - `polish.available`：宿主是否注入了 llm 服务（由调用方传入）。
 *
 * @param config - `normalizeConfig` 的产物。
 * @param capabilities - 宿主自省得到的能力事实。
 * @returns 纯 JSON 可序列化、无密钥的配置。
 */
export function clientConfig(config, capabilities = {}) {
	return {
		wake: {
			word: config.wake.word,
			aliases: config.wake.aliases.slice(),
			inlineCommand: config.wake.inlineCommand,
			// V2.4.7：唤醒应答（客户端据此决定要不要出声）。
			ackEnabled: config.wake.ackEnabled,
			ackText: config.wake.ackText,
		},
		language: config.language,
		sleep: { ...config.sleep },
		asr: {
			engine: config.asr.engine,
			httpReady: config.asr.http.baseURL !== "",
			httpModel: config.asr.http.model,
			maxSegmentMs: config.asr.http.maxSegmentMs ?? 15000,
			// V2.1：内置识别档位（UI 用来标注选项，真实可用性由 /asr/status 探测）。
			local: {
				enabled: config.asr.local.enabled,
				whisperModel: config.asr.local.whisperModel,
				sensevoicePrecision: config.asr.local.sensevoicePrecision,
			},
		},
		tts: {
			engine: config.tts.engine,
			voice: config.tts.voice,
			rate: config.tts.rate,
			httpReady: config.tts.http.baseURL !== "",
			httpModel: config.tts.http.model,
			localReady: capabilities.ttsLocalReady === true,
		},
		polish: {
			enabled: config.polish.enabled,
			style: config.polish.style,
			timeoutMs: config.polish.timeoutMs,
			available: capabilities.polishAvailable === true,
			model: capabilities.polishModel ?? "",
		},
		session: {
			// `active` 在当前 ui-workspace 契约下拿不到"当前选中会话"的公共可观测面，
			// 因此强制降级为 dedicated，并把降级事实显式告诉客户端（界面会提示）。
			// `persistent` = 常驻 agent 模式（默认）：retain 宿主创建的常驻 agent 会话。
			mode: "persistent",
			requestedMode: config.session.mode,
			title: config.session.title,
			workspace: config.session.workspace,
			label: config.session.label,
		},
		ui: {
			...config.ui,
			// V1.6：卡通形象素材的相对 URL。客户端只管往 <img src> 里塞，
			// 素材服务在宿主半的 /avatars 路由；缺图时 UI 有字母头像兜底。
			avatars: {
				base: `${API_PREFIX}/avatars`,
				orb: `${API_PREFIX}/avatars/orb.png`,
				byWorker: Object.fromEntries(
					config.routing.workers.map((worker) => [worker.id, `${API_PREFIX}/avatars/${avatarName(worker.id)}.png`]),
				),
			},
		},
		agent: {
			// 常驻 agent 的身份与能力事实（客户端据此决定 retain 谁）。
			enabled: config.agent.enabled,
			sessionId: config.agent.sessionId,
			personaActive: config.agent.persona !== "",
			steer: config.agent.steer,
		},
		routing: {
			enabled: config.routing.enabled,
			// 只下发 id/label/sessionId —— persona 正文留在宿主（与 memory.text
			// 同一条纪律：专家人格可能含用户的定制上下文，不进浏览器明文全局）。
			workers: workerTargets(config.routing.workers),
			// V1.3：结果回传轮询间隔（worker 完成 → 宿主汇总 → 客户端依次播报）。
			reportPollMs: config.routing.reportPollMs,
		},
		answers: {
			// 只下发"提问"这一块 —— 工具审批不在本插件的范围内，下发一个
			// 用不到的窗口只会让客户端界面显示一个永远不会发生的能力。
			questionTimeoutMs: config.answers.questionTimeoutMs,
			chime: config.answers.chime,
			repeatOnce: config.answers.repeatOnce,
		},
		interactions: {
			// 需求④：客户端按这条流的时间先后播报审批 / 提问 / 汇报。
			// `announce*` 要下发 —— 判据在客户端（决定"要不要进播报队列"）。
			enabled: config.interactions.enabled,
			announceApprovals: config.interactions.announceApprovals,
			announceQuestions: config.interactions.announceQuestions,
			pollMs: config.interactions.pollMs,
			// 需求②：追补窗口必须在客户端判（它才知道"现在"），所以下发。
			catchupWindowMs: config.interactions.catchupWindowMs,
		},
		confirm: {
			// V2.4.8 工单确认闸：判据全在客户端跑（它才知道"用户刚说了什么"），
			// 所以四个参数都要下发。`timeoutMs` 尤为关键 —— 超时定时器活在客户端。
			enabled: config.confirm.enabled,
			timeoutMs: config.confirm.timeoutMs,
			template: config.confirm.template,
			maxTaskChars: config.confirm.maxTaskChars,
		},
		memory: {
			// 只下发"有没有生效"这个事实，**不下发正文**：
			// 记忆正文可能含用户的私人上下文，而浏览器的配置全局是明文的。
			global: config.memory.global,
			active: capabilities.memoryActive === true,
		},
		/**
		 * V2.5 任务持久化（需求 3）：客户端要照着做的部分。
		 *
		 * 三个都下发，因为判据在客户端：`announce` 决定念完要不要追问、
		 * `confirmWindowMs` 决定用户的回话在多长时间内算"对这条结果的答复"。
		 * `memoryItems` 不下发 —— 那是**宿主注入上下文**的条数，
		 * 客户端既看不到也用不上。
		 */
		tasks: {
			announce: config.tasks.announce,
			confirmWindowMs: config.tasks.confirmWindowMs,
		},
		/**
		 * V2.7 本地规则库：判据（词表 + 整串命中）全在客户端，
		 * 所以这里只下发开关。未命中一律走原链路，关掉它没有任何副作用。
		 */
		smallTalk: {
			enabled: config.smallTalk.enabled,
		},
		turn: {
			// 轮次门槛的三个参数都要下发：判据在客户端跑，宿主只管夹取。
			silenceMs: config.turn.silenceMs,
			maxTurnMs: config.turn.maxTurnMs,
			echoGuard: config.turn.echoGuard,
			steerWhileThinking: config.turn.steerWhileThinking,
			barge: config.turn.barge,
			// V2.7：打断资格的净字符下限。判据在客户端（只有它拿得到
			// "助手最近说过什么"），所以必须下发 —— 不下发的话
			// `bargeMinChars()` 会静默退回内置默认 4，用户改的配置一点作用没有。
			bargeMinChars: config.turn.bargeMinChars,
		},
		capabilities: {
			polishAvailable: capabilities.polishAvailable === true,
			asrHttpReady: config.asr.http.baseURL !== "",
			ttsHttpReady: config.tts.http.baseURL !== "",
			ttsLocalReady: capabilities.ttsLocalReady === true,
			agentAvailable: capabilities.agentAvailable === true,
			memoryActive: capabilities.memoryActive === true,
		},
	};
}
