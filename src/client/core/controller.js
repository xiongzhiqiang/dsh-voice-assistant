/**
 * 语音控制器：把状态机、识别引擎、播报器、会话桥接成一条闭环。
 *
 * ## 一条指令的完整生命周期
 *
 * ```
 * 待机 ──「壹号」──▶ 已唤醒（提示音）
 *                     │
 *                     ├─ 听到指令 ─▶ 润色(宿主) ─▶ 写入会话 ─▶ 思考中
 *                     │                                        │
 *                     └─ 12s 无话 ─▶ 待机                       ▼
 *                                                          播报中（麦克风关闭）
 *                                                              │
 *                                            播完 ─▶ 正在听（接着能说，不必再唤醒）
 *                                                              │
 *                                                    60s 无语音 ─▶ 休眠
 * ```
 *
 * 注意**播报不归"思考"**：`thinking` 是"指令已进会话、等 agent 回话"，
 * 一旦有回答落地就转 `speaking`。播完落到 `active` —— 助手说完就直接进入
 * 可续话的听写态，用户接着说话即可（含"不对，我是说…"这类纠正）。
 * 收尾交给 `active` 里的**休眠计时**（默认 60s 无语音）：这样"播报完没有
 * 语音输入 60 秒才休眠"这条需求才成立。
 *
 * 历史：播完曾经落到 `standby`，而 `standby` **不参与**休眠计时 ——
 * 于是每答完一轮都得重新喊「壹号」，多轮对话被硬切成一句一唤醒。
 * 见 `machine.js` 顶部对这一格的长注释。
 *
 * 休眠期间唯一的入向信号是**会话事件**：agent 跑完一轮（`turn/end`）就播报，
 * 实现需求 5 的"被 agent 消息唤醒后播报"。这一点不依赖麦克风，
 * 所以休眠真的可以关掉音频设备。
 *
 * V1.3 起多一条入向信号：**worker 汇报**。壹号路由到专家后留在根会话，只把
 * 任务交给 `/delegate`；专家完成后由宿主汇总要点入队，客户端经 `/reports`
 * 按完成先后逐条播报。全过程不切会话、不旁听中间输出。
 *
 * ## 三个必须守住的约束
 *
 * 1. **播报时关麦**。不关的话，TTS 的声音会被自己识别回去，
 *    形成"自问自答"的死循环 —— 这是语音助手最经典的翻车方式。
 * 2. **每次开口都重置休眠计时**。否则用户连续对话到第 59 秒，
 *    助手会在对方说到一半时睡过去。
 * 3. **late result 必须丢弃**。识别是流式的，回调可能在状态已切换
 *    （例如已进入 thinking）之后才到达；用 `epoch` 计数丢弃跨代结果，
 *    否则会出现"上一句被当成新指令又发一遍"。
 */
import {
	EVENTS,
	STATES,
	STATE_LABEL,
	WAKE_GRACE_MS,
	WAKE_ACK_DEDUPE_MS,
	WAKE_ACK_FALLBACK,
	ECHO_GUARD_MS,
	SILENCE_SUBMIT_MS,
	BARGE_ARM_MS,
} from "./constants.js";
import { VoiceMachine } from "./machine.js";
import { findWake } from "./wakeword.js";
import { Speaker } from "./tts.js";
import { VoiceSession } from "./session.js";
import { TurnGate } from "./turn.js";
import { EchoGuard, detectEcho, stripMixedEcho } from "./echo.js";
import { AcousticEchoCanceller } from "./audio/aec.js";
import { QuestionBridge, matchAnswer, speakQuestion } from "./questions.js";
import { playChime, unlockAudio } from "./chime.js";
import { createPlaybackLedger, createSeqWatermark, withinCatchup } from "./ledger.js";
import {
	polish, route, polishAndRoute, delegate, reports as fetchReports, interactions as fetchInteractions,
	taskAnnounce, taskReply, taskRef, taskAppend,
	listExperts, addExpert, removeExpert,
	listSessions, createSession, switchSession, closeSession,
	setSessionStatus, renameSession,
	asrWarm,
	log, warn,
} from "./runtime.js";
import { parseExpertCommand, formatCommandSpeech, parseSessionCommand, formatSessionSpeech } from "./expert-commands.js";
import { WebSpeechEngine, isAvailable as webSpeechAvailable } from "./engines/webspeech.js";
import { HttpAsrEngine, isAvailable as httpAsrAvailable } from "./engines/http.js";
import { makeEarsRecognizer, probeEars } from "./engines/ears.js";
import { makeSpeechRecognizer, probeSpeech, SPEECH_LANGUAGES } from "./engines/speech.js";
import { readPreference, writePreference, normalizePreference } from "./asr-preference.js";
import { readWakePreference, writeWakePreference } from "./wake-preference.js";
import { readSilencePreference, writeSilencePreference } from "./silence-preference.js";
import { listeningPolicy, applyListeningPolicy } from "./listen-policy.js";
import { createThreadMemory, browserStorage, isResumeIntent, makeResumeHint } from "./thread-memory.js";
import {
	classifyOrderReply,
	renderOrderSpeech,
	isOrderLive,
	requiresWorkOrder,
	ORDER_EXPIRED_TEXT,
	ORDER_CANCELLED_TEXT,
} from "./work-order.js";
import { classifySmallTalk } from "./small-talk.js";
import { isBargeWorthy, isBargeCue, bargeCueKind, bargeMinChars } from "./barge-policy.js";

/** 通知在界面上停留的时长（毫秒）。 */
const NOTICE_TTL_MS = 4200;

/**
 * 结果确认窗口的兜底时长（毫秒，10 分钟）。
 *
 * 只有 `config.tasks.confirmWindowMs` 整块缺失时才用它（例如宿主太老、
 * 或浏览器里手工搓了一个 config）。**不是**"默认值"—— 默认值在
 * `lib/config.js` 里，这里只是"连配置都没有"时的最后一道防线。
 */
const TASK_CONFIRM_WINDOW_FALLBACK_MS = 600000;

/**
 * 「无 turn 号兜底闸」的有效期（毫秒，5 秒）。
 *
 * 只在宿主**没给 turn 号**时才走这条退路（真机给号，走集合精确匹配；
 * 主要给测试缝与老宿主兜底）。设时限的理由：那是一个**一次性布尔**，
 * 它必须自己会过期 —— 否则一旦"被丢弃那一轮的 `turn/end` 始终没来"
 * （例如 cancel 干脆掐掉了它），标记就会一直挂着，把用户**之后某一轮
 * 正常回答**当成"被丢弃的那一轮"静默吞掉。静默吞回答是最坏的一类失败
 * （话对上了、界面却没反应），所以宁可让它到点自废。
 *
 * ## 为什么是 5 秒（这个数不是拍的）
 *
 * 两个事件的**到达时间量级差得很远**，窗口取在两者之间：
 *
 *   - 被 cancel 的那一轮：`session.cancel()` 直接掐断 agent loop，
 *     它的 `turn/end` 在**毫秒到一两秒**内到。
 *   - 用户的**新一轮**：要先攒够静音（500ms）→ 润色（LLM，最长 8s）
 *     → 路由（最长 10s）→ 才提交进会话 → agent 跑完才有 `turn/end`。
 *     整条链路是**秒到十几秒**级。
 *
 * 所以 5 秒足以覆盖"被丢弃那轮的收尾"，又远短于"新一轮的回答落地"，
 * 兜底闸不会跨到下一轮去误吞它。
 */
const DISCARD_FALLBACK_MS = 5000;

/** 语音历史保留条数（HUD 只显示最近几条）。 */
const HISTORY_LIMIT = 4;

/** V2.4：会话状态 → 中文（与宿主 `SESSION_STATUS_LABEL` 同口径）。 */
function statusWord(session) {
	if (session?.status === "active" || session?.active === true) return "活跃";
	if (session?.status === "finished") return "完结";
	if (session?.status === "suspended") return "挂起";
	// 老宿主没有 status 字段：按 active 布尔反推，不谎报"挂起"。
	return session?.active === true ? "活跃" : "挂起";
}

/** 语音控制器。 */
export class VoiceController {
	/**
	 * @param options - `{ ctx, config, fromHost }`。
	 */
	constructor(options) {
		this.ctx = options.ctx;
		this.config = options.config;
		this.fromHost = options.fromHost === true;
		/**
		 * 宿主 IO 的可注入替身（默认用真实的 HTTP 封装）。
		 *
		 * ## 为什么需要这条缝
		 *
		 * 工单闸的核心断言是**「到用户确认之前，`/delegate` 一次都没被调」**
		 * —— 而 `delegate` 是有副作用的那一步。单测里不能真发 HTTP，也不能
		 * 用"界面上出现了工单文案"来代替（那是假绿：文案出现不代表派单被拦）。
		 *
		 * `runtime.js` 导出的是 ESM 绑定，**导入方无法重新赋值**，所以只能由
		 * 控制器自己持有一层可替换的引用。这与 `createSensevoiceTranscriber
		 * (config, sherpa)` 可注入 sherpa 是同一条既有惯例。
		 *
		 * 只有 `route` / `delegate` 两个入缝 —— 它们正是本需求要拦的那条边，
		 * 其余 IO 替身测试照旧直接覆盖控制器上的方法（`speaker` / `notice`）。
		 *
		 * @param options.io - `{ route?, delegate? }`。
		 */
		this.routeFn = options.io?.route ?? route;
		this.delegateFn = options.io?.delegate ?? delegate;
		/**
		 * V2.5 结果确认的两个 IO 缝。
		 *
		 * 与 `routeFn` / `delegateFn` 同一条理由，而且更必要：这条链路的
		 * 核心断言是「**念完汇报之后**才置 `announced`」与「用户的否定
		 * 绝不能被判成点头」—— 前者要靠观察"宿主到底收没收到那次回调"，
		 * 后者要靠观察"宿主回的 action 是什么"。两条都过不了 HTTP 替身。
		 *
		 * @param options.io - `{ taskAnnounce?, taskReply?, taskRef?, taskAppend? }`。
		 */
		this.taskAnnounceFn = options.io?.taskAnnounce ?? taskAnnounce;
		this.taskReplyFn = options.io?.taskReply ?? taskReply;
		/**
		 * 需求变更：点名任务的判定与追加（走宿主，判据只有一份）。
		 *
		 * 两个都必须可注入 —— 单测要能观察"到底有没有把用户原话送上去"
		 * 以及"宿主回 `none` 时有没有继续走普通链路"。用 HTTP 替身测不了
		 * 这两条（那正是"假绿"的典型形态）。
		 */
		this.taskRefFn = options.io?.taskRef ?? taskRef;
		this.taskAppendFn = options.io?.taskAppend ?? taskAppend;

		/**
		 * 用户在 UI 里选的 ASR 偏好（`{ engine, language, manual }`）。
		 *
		 * `manual=true` 表示用户明确选过 —— 这一选择**优先于配置文件**，
		 * 刷新后从 localStorage 恢复。但"自动降级链"仍在：手动选的引擎若
		 * 运行时失败，照样按死名单回退到其它可用引擎（见 fail()）。
		 *
		 * ⚠️ 必须在 `createEngine()` 之前读：配置若强制 `sensevoice`，
		 * 引擎构造时就要取 `asrPreference.language`。曾在 V2.1 把它放在
		 * 构造函数末尾，结果首帧 `this.asrPreference` 还是 undefined，
		 * `Cannot read properties of undefined (reading 'language')`
		 * 直接让整个语音球装配失败（界面上看就是"卡通不见了"）。
		 */
		this.asrPreference = readPreference();
		if (this.asrPreference.manual === true) {
			// 用户选过 sensevoice 时语言一并带过来；其它引擎语言不影响。
			this.config = { ...this.config, asr: { ...this.config.asr, engine: this.asrPreference.engine } };
		}

		// V2.4.2：休眠常听开关。用户在设置面板选过就覆盖配置值（刷新保留），
		// 没选过用配置的默认值（true）。必须在 machine/engine 之前读好。
		const savedKeepWake = readWakePreference();
		if (savedKeepWake !== null) {
			this.config = { ...this.config, sleep: { ...this.config.sleep, keepWakeWord: savedKeepWake } };
		}

		// 「停止时长」（静音提交阈值）：宿主值先留底，「跟随配置」要能原样退回去。
		// 用户偏好在 TurnGate 构造前覆盖，避免首轮就用错阈值。
		this.baseSilenceMs = Number.isFinite(this.config.turn?.silenceMs)
			? this.config.turn.silenceMs
			: SILENCE_SUBMIT_MS;
		this.stopSilencePreference = readSilencePreference();
		if (this.stopSilencePreference !== null) {
			this.config = { ...this.config, turn: { ...this.config.turn, silenceMs: this.stopSilencePreference } };
		}

		this.machine = new VoiceMachine(STATES.OFF);
		this.listeners = new Set();
		this.generation = 0;

		this.snapshot = {
			status: STATES.OFF,
			label: STATE_LABEL[STATES.OFF],
			partial: "",
			heard: "",
			answer: "",
			/** V2.6：续话时注入润色的断点提示（读一次即清）。 */
			resumeHint: "",
			notice: "",
			noticeKind: "info",
			history: [],
			powered: false,
			engine: this.pickEngineName(),
			sessionId: null,
			polishVia: "",
			/** 两层架构：本条指令路由给了哪位 worker（空 = 未路由/路由失败）。 */
			routedWorker: "",
			routeVia: "",
			/**
			 * V1.3 委托汇报 / 需求④互动：当前已派给 worker、还在后台执行的任务数（界面显示"处理中"）。
			 */
			pendingDelegations: 0,
			/** 最近一条互动播报（HUD 显示用；三类共用这一条摘要）。 */
			lastReport: "",
			/** 最近一条互动的类型（`approval` / `question` / `report`；空 = 还没有）。 */
			lastInteractionKind: "",
			error: "",
			/** 已攒下、尚未提交的整轮发言（界面显示"听到（待提交）"）。 */
			pending: "",
			/** 本次静音计时的截止时刻（毫秒时间戳），`null` = 没有在计。 */
			pendingDueAt: null,
			/** 「停止时长」变更时间戳：面板靠它重渲染（纯 config 变更不会推快照）。 */
			stopDurationAt: 0,
			/**
			 * 语音指令当前会进哪个会话（跨会话功能的唯一关键信息）。
			 *
			 * 为什么入快照而不是让 UI 现算：`describe()` 要读会话投影并做
			 * 标题查找，每次渲染都调一遍纯属浪费；而且切换后必须**主动**
			 * 推一次，UI 才知道要重渲染。跟着 `patch()` 走天然有这两点。
			 */
			sessionTarget: { mode: "", label: "尚未建立", id: null },
			/**
			 * V2.4 需求④：每位专家名下的会话清单（含 `status`）。
			 *
			 * 形状 `{ [workerId]: {sessions:[{sessionId,label,status,active}], activeSessionId} }`。
			 * 为什么入快照治：面板里的状态按钮要"当前是什么状态"才点得明白，
			 * 而这个数据来自宿主（每次改完都要重拉），必须由 controller 主动推。
			 */
			expertSessions: {},
			/**
			 * 当前正等着用户语音作答的问题（没有则为 `null`）。
			 *
			 * 形状 `{ callId, state, spoken, questions }`：
			 *   - `state` 为 `open` / `continued`；只有 `continued` 能语音作答
			 *     （`open` 期界面问题卡还在，用户能直接点）；
			 *   - `spoken` 是念出来的那句原文，界面显示用（用户不一定听清）。
			 *
			 * 为什么入快照而不是让 UI 现算：问答桥是**回调驱动**的，
			 * UI 只有拿到一次推送才知道"现在有条问题在等答"。
			 */
			question: null,
			/**
			 * V2.4.8：正等用户语音确认的工单（没有则为 `null`）。
			 *
			 * 形状 `{ id, task, workerId, workerLabel, speech, createdAt, timeoutMs }`。
			 *
		 * 为什么入快照：界面上必须**看得到**"它听到了什么、准备派给谁" ——
		 * 工单的整个价值就是让用户能核对；只留在控制器的私有字段里，
		 * 用户就只能靠耳朵听一遍，听漏一个字就核不出来。
		 */
			pendingWorkOrder: null,
			/**
			 * V2.5 正等用户确认的**任务结果**（没有则为 `null`）。
			 *
			 * 形状 `{ id, label, task, speech, deadline }`。
			 *
			 * 为什么入快照：界面上必须看得到"它刚才报的是哪件事、还在等谁点头"。
			 * 确认窗口长（10 分钟），用户中途很可能去干别的了 —— 回来时
			 * 面板上还留着那行字，他才知道"哦，还有一个在等我确认"。
			 * 这与工单（20 秒、就在嘴边）的取舍不同：那个来不及看屏幕，
			 * 这个恰恰是靠屏幕才能想起。
			 */
			pendingTaskConfirm: null,
			/**
			 * 需求变更：正等用户点头的**追加**（没有则为 `null`）。
			 *
			 * ## 为什么单独一张、不复用工单闸或结果确认
			 *
			 * 三者的**判据完全不同**，混用一张会让"确认"指错东西：
			 * - 工单闸：判"要不要派这单新的"（`classifyOrderReply`）；
			 * - 结果确认：判"这个结果行不行"（`classifyTaskReply`）；
			 * - 追加：判"这条补充要求对不对"（走 `classifyOrderReply` 同一套
			 *   确认/取消词，但**动作**是改同一 id 的正文并重跑）。
			 *
			 * 合成一张的后果是用户说"确认"时，系统要在三种语义里猜一种 ——
			 * 而猜错是**不可逆**的（追加会真的改掉任务正文并重跑）。
			 *
			 * ## 生命周期
			 *
			 * 与工单闸同档：**每个状态迁走时都丢掉**（进播报态会关麦、休眠
			 * 等于助手哑了）。它比结果确认更紧，因为结果确认不拦任何东西，
			 * 而这张挂起正等着用户的一句话。
			 */
			pendingAppend: null,
		};

		/**
		 * 播报账本（需求②）：持久化"已播到哪个时间点" + "哪些内容播过了"。
		 *
		 * ## 为什么必须有它
		 *
		 * 刷新页面会把内存里的水位全部清零，而服务端队列活在宿主进程里
		 * 不受刷新影响 —— 两条合起来就是"用户每刷新一次，就再听一遍旧汇报"。
		 *
		 * 账本做两件事：
		 *   1. 记住毫秒水位（`cursor`），刷新后从它续上，不再靠 `latest` 猜；
		 *   2. 记住已播内容的身份（`kind:key`），同一条**无论走哪条通道、
		 *      被投递几次，一辈子只播一次**（这是兜底，比水位更硬）。
		 *
		 * 作用域按常驻会话 id 隔离：多个 DSH 实例共用同一个 origin 时，
		 * 各自的账本不会互相污染。
		 *
		 * **必须在 `questions` / `session` 之前建好**：提问旁听桥要拿它做
		 * "这个问题念过没有"的跨刷新判定。晚一步就是 `undefined`。
		 */
		this.ledger = createPlaybackLedger({ scope: this.config.agent?.sessionId ?? "default" });
		/**
		 * 会话 `seq` 水位（需求②的另一半）。
		 *
		 * 会话事件的去重靠 `seq`，而 `seq` 原先只在内存。刷新时代价是
		 * "窗口为空 → 水位 −1 → 历史整批灌入"，只剩时间地板兜着；
		 * 而时间地板对**没有 `time` 字段的事件**是放行的。
		 * `seq` 是单调整数、天生跨刷新可比，比时间戳硬得多。
		 */
		this.seqWatermark = createSeqWatermark();

		// ── V2.6 阶段 1：文本级打断 + 话头快照 ──────────────────────────
		//
		// 没有 AEC（阶段 2 才做）：播报期间麦克风**保持开着**，回声靠
		// `echoGuard` 的文本比对挡掉。用户真开口后先 `speaker.cancel()`，
		// 再按"继续"意图把断点作为上下文交给润色环节重组续话。
		this.threadMemory = createThreadMemory({ storage: browserStorage() });
		/** 当前播报已开始念的分句（含 index），用于断点快照。 */
		this.spokenChunks = [];
		/** 当前播报的完整文本（`onStart` 给），比已念前缀长。 */
		this.currentSpeechFullText = "";
		/**
		 * 自动打断的武装时刻：进入 speaking 后 BARGE_ARM_MS 内的转写
		 * 视作上一段残留 / 外放余响，不触发打断。手动打断不受此限。
		 */
		this.bargeArmUntil = 0;
		/**
		 * 思考期打断的武装时刻（V2.6）。
		 *
		 * 与 `bargeArmUntil` 同理但**分开计时**：两者武装的时刻完全不同
		 * （一个在进 speaking、一个在进 thinking），共用一个变量会让先到的
		 * 那次把后到的窗口吃掉。刚切到 THINKING 时引擎里可能还残着用户
		 * 提交那句话的尾部片段 —— 不挡的话，每次提交都会立刻被自己的尾巴
		 * "打断"一次（表现：一句话刚说完，助手还没开口就被判打断）。
		 */
		this.thinkArmUntil = 0;
		/** 打断诊断流水（最近 12 条），真机探针据此判定"到底打没打断"。 */
		this.bargeLog = [];
		/** 最近一次打断触发时刻（避免提前探针秒停 TTS 后，同一句纯叫停词又落进 ACTIVE 当指令提交）。 */
		this.lastBargeAt = 0;
		/** 播报期段内提前探针听到的非叫停正文：若整段收尾被回声/空文本丢弃，靠它兜底入队不丢话头。 */
		this.pendingPeekBarge = null;

		/**
		 * 被打断资格挡下的片段（最近 12 条，V2.7）。
		 *
		 * ## 为什么必须单独记一条（而不是并进 `bargeLog`）
		 *
		 * 这两条流水回答的是**相反**的问题：`bargeLog` 记"真的打断了"，
		 * 这里记"本该打断却被挡了"。合并成一条会让"环境噪声频繁打断"
		 * 与"真插话被门槛挡住"两种完全相反的故障在看流水时**长得一样**。
		 *
		 * 而"被挡"这件事在界面上**完全不可观测** —— 用户只知道自己说了句话、
		 * 助手没反应，看不出是被判成噪声了、还是识别压根没送到。没有这条
		 * 流水，调门槛就只能靠猜（`reason` 会直说是 `too-short` 还是
		 * `echo-ish`）。
		 */
		this.bargeRejectedLog = [];

		/**
		 * 本地规则库命中流水（最近 12 条，V2.7）。
		 *
		 * 必须留痕：规则库命中时**完全不走 LLM**，而界面上看到的回复与
		 * "模型答的"长得一样。没有这条流水，用户（和排障者）无从判断
		 * "那句话为什么答得这么快"、也无从发现"某句真指令被规则库吞了"。
		 */
		this.smallTalkLog = [];

		/**
		 * 识别子进程预热流水（最近 10 条，V2.8）。
		 *
		 * 必须留痕：预热失败与"预热了但首句还是慢"在用户侧**完全同感** ——
		 * 都是"没感觉出差别"。没有这条流水，就无法回答"到底预热发出去了没有、
		 * 成功没有、花了多久"（`tools/cdp-v28-probe.mjs` 据此断言接线）。
		 */
		this.asrWarmLog = [];

		// ── V2.6「丢弃代数」闸：被打断丢弃的那一轮，回答不许再念 ──────────
		//
		// ## 要挡的是什么（一个真缺陷，不是防御性冗余）
		//
		// 思考期打断的语义是「**丢弃该思考**」。客户端的动作是
		// `cancelTurn()`：取消播报 + `session.cancel()`。但 cancel 只是
		// 「叫停」，它**不保证宿主不再吐 `turn/end`** —— agent 那一轮可能
		// 已经跑到了收尾，事件照样会顺着订阅流回来。
		//
		// 于是出现最坏的一种假象：用户明确说了"别想了，我说的是…"，
		// 界面也显示"已停下，请讲"，**半秒后助手把被丢弃的答案念了出来**。
		// 用户听到的是"它没听我的"。这不是延迟问题，是语义没落地。
		//
		// ## 为什么 `generation` 挡不住它（关键）
		//
		// `handleTurnEnd` 内部确有 `generation` 比对，但它取的是**进入函数时**
		// 的代号，且比对点在 `AGENT_MESSAGE` / `patch` / `echoGuard.remember`
		// **之后** —— 也就是说：状态已经被拨到 `SPEAKING`、回答已经写进界面、
		// 回声也已登记，才发现"这轮过期了"。对"丢弃"这个语义来说太晚了；
		// 反过来，若 `turn/end` 是在 cancel 之后**新到**的，它读到的 generation
		// 是**当前值**，比对必然相等 —— 这道闸对它形同不存在。
		//
		// 所以需要一道**在动作前面**的闸：进来先问"这一轮是不是已被丢弃"，
		// 是就直接返回、一个副作用都不做。
		//
		/** 最近一条 `turn/start` 的 turn 号（宿主事件里带的）。 */
		this.currentTurn = null;
		/** 已判定"被用户打断丢弃"的 turn 号（判中即一次性消费）。 */
		this.discardedTurns = new Set();
		/**
		 * 无 turn 号时的兜底闸。
		 *
		 * 真机上 `turn/end` 带 turn 号，走集合精确匹配；但**测试缝**
		 * （`__xfvDebug.turnEnd()`）传的是 `turn: null`，且若宿主某天
		 * 不再下发 turn 号也得有退路 —— 那时用这个**一次性**布尔：
		 * 丢弃发生后的**下一个**无号 `turn/end` 判为被丢弃那一轮。
		 *
		 * ⚠️ 它必须能被清掉。留着不清，用户的**新一轮正常回答**会被
		 * 它吞掉（"问答对上了、界面却没反应"这类静默失败）。所以有两道
		 * 保险：① 来了**带号**的 `turn/end`（那就不属于无号那一类，兜底
		 * 到此结束）；② 下面那个 `discardPendingAt` 时限 —— 陈旧标记
		 * 自己过期，不靠"下一次事件一定会来"这种假设。
		 */
		this.discardPending = false;
		/** `discardPending` 的设立时刻，用于超时自废（配合 `DISCARD_FALLBACK_MS`）。 */
		this.discardPendingAt = 0;

		// ── 轮次门槛与回声抑制 ──────────────────────────────────────────
		//
		// 必须在 `engine` / `speaker` / `session` **之前**建好：它们注册的
		// 回调（识别结果、播报结束、会话事件）都可能同步触发状态迁移，
		// 而迁移处理里会用到这两个对象。晚建一步就是"偶发未定义"。
		//
		// 识别引擎给的是**片段**（900ms / 700ms 静音就切一段），片段不等于
		// "用户说完了"。要求是「声音停止足够久才算一轮」，所以中间加一道
		// 门槛：片段先攒着，静音到点（或手动 / 硬上限）才提交一次。
		// 中途文本照常显示在界面上，只是不提交。
		const turn = this.config.turn ?? {};
		this.turnGate = new TurnGate({
			silenceMs: Number.isFinite(turn.silenceMs) ? turn.silenceMs : SILENCE_SUBMIT_MS,
			maxTurnMs: turn.maxTurnMs,
			shouldDefer: () => this.isUserStillSpeaking(),
			onCommit: (payload) => this.handleTurnCommit(payload),
		});

		// 播报时关麦只覆盖"播报期间"，而回声常出现在 `onend` 之后的那几百
		// 毫秒里。再补一道文本级防线：识别到的话若就是助手刚说的，丢掉。
		this.echoGuard = new EchoGuard();
		// 声学回声消除 + 自适应尾音衰减闸（涵盖 WebAudio NLMS 参考与 SAPI5 尾音抑制）。
		this.aec = new AcousticEchoCanceller();

		/**
		 * 内置识别的接线选择（`local` = 项目自有实现，`remote` = 旧插件兜底）。
		 *
		 * ⚠️ 必须在 `createEngine()` **之前**初始化：引擎里的 recognizer 会在
		 * 识别时读这两个字段。曾在 V2.1 把它们放在构造函数末尾，首帧
		 * `createEngine()` 时还是 undefined → recognizer 快照成 `remote`
		 * → 即使探测异步改成 `local` 也不生效 → 说话时报 speech-unavailable。
		 * 默认 `local`：V2.1 内置优先，remote 只在旧装配兜底时才用。
		 */
		this.earsVia = "local";
		this.speechVia = "local";

		this.engine = this.createEngine();
		this.speaker = new Speaker({
			getConfig: () => this.config,
			onStart: (text) => {
				this.currentSpeechFullText = String(text ?? "");
				this.spokenChunks = [];
			},
			onChunk: (chunk, index) => {
				// 播报中的当前句显示在 HUD 上，用户能对上"现在念到哪"。
				this.patch({ partial: chunk });
				this.recordSpokenChunk(chunk, index);
				// 逐句刷新回声窗口时间戳与单句粒度：长播报尾句永不过期，且无标点尾音剥离更精准。
				this.echoGuard.remember(chunk);
			},
			onPlaybackStart: () => {
				this.aec.notifyPlaybackStart();
			},
			onPlaybackEnd: (info) => {
				this.aec.notifyPlaybackEnd(info);
				// 自然播完且未在录制人声段时，清掉预录缓冲中的尾音残片（覆盖 wakeAck/speakAside/主播报）。
				if (info?.interrupted !== true && this.engine?.inSpeech !== true) {
					this.engine?.clearPreRoll?.();
				}
			},
			onAudioReference: (samples, sampleRate, meta) => {
				this.aec.feedReference(samples, sampleRate, meta);
			},
			onAudioReferenceStop: (stoppedAtMs) => {
				this.aec.truncateReference(stoppedAtMs);
			},
		});

		// ── 提问旁听（只做「模型提问」，不碰「工具审批」）─────────────────
		//
		// 必须在 `session` **之前**建好：`VoiceSession` 绑定成功后会在
		// `onStatus` 里回调，而那里要把 binding 交给问答桥接投影；同时
		// 会话桥的事件回调（`onQuestionCall`）也直接打到桥上。
		//
		// 为什么不注册应答者：DSH 的 `approval/request` / `user-questions/request`
		// 是 waterfall，官方 README 明说「同级监听器顺序**不是**策略优先级机制」
		// —— 并列注册无法保证排在官方 UI 之后，一旦提前就会把本该显示在界面上的
		// 问题抢走。详见 questions.js 顶部的长注释。
		//
		// 所以这里只**旁听**：主路径是原始事件流的 `tool/call`（不受 `timed`
		// 闸门限制），辅以 `userQuestions` 投影拿权威 state；作答走
		// `remote.userQuestions.answer` 的 `continued` 通道。
		this.questions = new QuestionBridge({
			ctx: this.ctx,
			// 需求②：提问播报也走同一份持久账本，否则「刷新后投影重放同一个
			// active 问题」会再念一遍（`announced` 是内存态）。共用一份账本
			// 还有个好处：身份空间按下述前缀区分（`question:` / `report:` /
			// 审批 id），不会互相顶掉。
			ledger: this.ledger,
			onQuestion: (payload) => this.handleQuestion(payload),
			onResolved: () => this.patch({ question: null }),
			log: (message) => log(message),
			warn: (message, detail) => warn(message, detail),
		});

		this.session = new VoiceSession({
			ctx: this.ctx,
			config: this.config,
			// 需求②：把会话 seq 水位也落持久化（刷新后不再靠时间戳猜历史）。
			seqWatermark: this.seqWatermark,
			onTurnStart: (payload) => this.handleTurnStart(payload),
			onTurnEnd: (payload) => this.handleTurnEnd(payload),
			// 提问旁听**主路径**：原始事件流的 `tool/call`。
			// 之所以从这里接而不是只订阅投影：投影对 legacy 模式恒空
			// （`projection.js` 的 `if (!fold.timed) return fold`），
			// 而本机默认就是 legacy。详见 questions.js 顶部。
			onQuestionCall: (event) => this.questions.observeEvent(event),
			onStatus: (event) => {
				if (event?.kind === "session-ready") this.patch({ sessionId: event.sessionId });
				// 会话换绑（切换/新建/回常驻）都要刷新"现在说的话进哪儿"。
				// 放在 onStatus 里而不是各调用点：`session.js` 是所有换绑路径的
				// 唯一出口，在这里同步一次就不会漏（漏了的表现是面板显示的还是
				// 上一个会话，用户照着界面判断就会搞错目标）。
				if (
					event?.kind === "session-ready" ||
					event?.kind === "session-switched" ||
					event?.kind === "session-created"
				) {
					this.patch({ sessionTarget: this.session.describe() });
					// 问答桥的投影是**按会话**的：换会话必须换绑定，否则会念出
					// 上一个会话的问题（那个会话的用户根本没在等这条）。
					this.attachQuestions();
				}
			},
			onError: (error) => this.fail(error),
		});

		this.idleTimer = null;
		this.noticeTimer = null;
		this.echoTimer = null;
		this.disposed = false;
		/**
		 * 需求④统一互动流：审批 / 提问 / 汇报按 `at`（发生时间）排队，逐条播报。
		 *
		 * `interactionCursor` 是服务端的 monotonic 时间戳游标：首帧传
		 * `"latest"` 只同步不重放；之后只取 `at > cursor` 的新条目。
		 */
		this.interactionCursor = undefined;
		this.interactionQueue = [];
		this.interactionDraining = false;
		/**
		 * 统一互动流是否可用。
		 *
		 * 初始 `false`：`pollReports` 据此决定要不要走**旧的 `/reports` 口径**
		 * （老宿主没有 `/interactions`）。第一次成功拉到互动流就置真，此后
		 * `/reports` 完全不再播报 —— 否则宿主同时写两条流会造成同一条念两遍。
		 */
		this.interactionsAvailable = false;
		/** 旧的 `/reports` 游标（仅在统一流不可用时使用）。 */
		this.reportCursor = undefined;
		this.reportTimer = null;
		this.lastReportText = "";
		/**
		 * 是否已经跟服务端对齐过水位（首帧 `latest`）。
		 *
		 * 只对齐一次：之后靠**持久化账本**续上（见下），而不是每次启动
		 * 都退回到 `latest` —— 那正是"重开又播一遍"的成因之一。
		 */
		this.cursorSeeded = false;
		/**
		 * 在这台机器上**已确认不可用**的引擎名。
		 *
		 * 为什么需要这个集合：`engineUsable()` 只能测"浏览器有没有这个 API /
		 * 有没有填端点"，测不出"服务端到底通不通"。浏览器识别恰恰是"API 在、
		 * 服务不通"的典型（它依赖境外云端）。踩过一次的坑不该踩第二次 ——
		 * 记录在案，回退时跳过。
		 */
		this.deadEngines = new Set();
		/**
		 * `detectEars()` 的探测结论（`null` = 还没探过）。
		 *
		 * 记下来是因为回退时需要一个**确定的**答案：`ears` 能不能用无法靠
		 * 本地判据得出（要打一次远程），而"未探过"与"探过、不可用"必须分开 ——
		 * 前者可以试，后者不该再试。
		 */
		this.earsAvailable = null;
		// `earsVia` 已在 createEngine() 之前初始化（见构造函数开头），此处不再重复赋值。
		/**
		 * dsh-ears 当前后端是否要求**浏览器归一化后的 16 kHz PCM16 WAV**。
		 *
		 * 本地 Whisper 与腾讯/小米/火山三家的"录音文件识别"只吃 WAV，
		 * 而 `MediaRecorder` 产出的是 webm/opus。归一化的责任在**调用方**
		 * （`dsh-ears` 只在自己的录音按钮里做），所以本插件必须自己补。
		 * 具体判定见 `engines/ears.js` 的 `needsWavForEars()`。
		 *
		 * 存成字段而不是每次问远程：探测只跑一次，录音却每段都发生。
		 */
		this.earsNeedsWav = false;
		/** `detectEars()` 探到的后端清单（只读证据，供真机断言"哪家可用"）。 */
		this.earsBackends = [];
		/**
		 * `dsh-ears` 命名空间各条取法的命中情况（只读排障证据）。
		 *
		 * 为什么必须留：命名空间取不到时，`available:false` 这一个布尔
		 * **完全指不出方向** —— 是没装插件？还是装了但注册名不同？
		 * 还是被 cordis 的 inject 代理拦了？本项目反复栽在
		 * "状态快照查不出方向"上，所以把每条路径的命中情况摊开。
		 */
		this.earsPaths = [];
		/** ctx 的能力清单（排障"取不到命名空间"到底是没口、还是服务没上来"）。 */
		this.earsShape = null;

		/**
		 * DSH 官方 speech 识别（SenseVoice）的探测结论与语言清单。
		 *
		 * 与 dsh-ears 同为可选依赖：探测失败就标不可用，不影响其它引擎。
		 */
		this.speechAvailable = null;
		// `speechVia` 已在 createEngine() 之前初始化（见构造函数开头），此处不再重复赋值。
		this.speechLanguages = SPEECH_LANGUAGES.slice();
		this.speechPaths = [];

		/**
		 * 是否处于"刚唤醒、还没听到第一句话"。
		 *
		 * 决定 `armIdle()` 用哪个时限：等第一句用 `WAKE_GRACE_MS`（短），
		 * 对话中途用 `sleep.idleTimeoutMs`（长）。不能用"上一轮听到过什么"
		 * 来判断 —— 那个字段在上一轮结束时不清理，会把新唤醒误判成对话中途。
		 */
		this.awaitingFirstUtterance = false;
		/**
		 * 上一次「唤醒应答」出声的时刻（V2.4.7，毫秒时间戳；0 = 还没念过）。
		 *
		 * 用来吃掉**同一句唤醒的重复判定**：内置 ASR 的 VAD 可能把「壹号」
		 * 切成两段（两段都识别出唤醒词），流式引擎的中间结果与最终结果也各
		 * 命中一次。不去重的话用户会听到**两遍**应答，像助手卡在重复自己。
		 */
		this.lastWakeAckAt = 0;
		/** 唤醒应答是否正在念（用户抢先说话时要把它掐掉，V2.4.7）。 */
		this.wakeAckSpeaking = false;
		/**
		 * 唤醒应答流水（V2.4.7，只读诊断线，最多 20 条）。
		 *
		 * 为什么必须有：本次报障的表现是「界面有字、耳朵没声」—— 而
		 * `speaker.speak()` 是**异步且可能静默失败**的（无 `speechSynthesis`、
		 * 系统 TTS 被占用、音量归零），只看界面永远区分不出
		 * 「没调播报器」「调了但被去重吃掉」「调了但抛错」。真机探针靠这条
		 * 断言"确实走到了播报器"，而不是"状态看起来对"。
		 *
		 * 每条：`{ at, ack, action }`，`action` ∈
		 *   - `spoken`：真的调了 `speaker.speak()` 并正常返回；
		 *   - `deduped`：距上次应答不足 `WAKE_ACK_DEDUPE_MS`，跳过；
		 *   - `disabled`：`wake.ackEnabled=false`，只留界面提示；
		 *   - `off`：用户已停用语音；
		 *   - `error`：播报器抛错（带 `message`）。
		 */
		this.wakeAckLog = [];
		/** 最近几次错误的调用来源（排障"念出来了却又报错"这种矛盾态）。 */
		this.failLog = [];
		/**
		 * 每段音频的识别流水（V2.4.4，只读诊断线，最多 20 条）。
		 *
		 * 待机时的识别结果**完全不显示**：没命中唤醒词就等于"什么都没发生"，
		 * 用户只能反馈"唤不醒"，而排查要区分三种完全不同的原因 ——
		 * ① 这段根本没录到（没有条目）；② 录到了但被字节下限丢掉（dropped）；
		 * ③ 送出去识别了，但听到的是「易号」「一」之类（text 有值但没命中）。
		 * 三者修法完全不同，所以必须在同一条线上可分辨。
		 */
		this.asrLog = [];
		/** 最近一次「唤醒自检」的结果（面板可见，也是排障入口）。 */
		this.selfCheck = null;
		/**
		 * 最近一次"把识别文本当回答"的判定（排障"为什么没答上"）。
		 *
		 * `tryAnswerQuestion()` 只返回布尔，于是**"没匹配上"与"匹配了但提交被拒"
		 * 在真机上看起来一模一样** —— 本项目反复踩这个坑（状态快照查不出方向）。
		 * 把判定摊成只读字段，真机冒烟就能断言到底断在哪一层。
		 */
		this.lastAnswerAttempt = null;
		/**
		 * 待确认的工单（V2.4.8）。`null` = 没有工单在等确认。
		 *
		 * 形状 `{ id, task, workerId, workerLabel, speech, createdAt, timeoutMs, state }`，
		 * `state ∈ pending | dispatched | cancelled | expired | superseded`。
		 *
		 * ## 为什么工单只留一张（后面的顶掉前面的）
		 *
		 * 语音场景下用户不可能同时核对两张工单（"确认"指哪一张？）。新工单
		 * 产生时把旧的标成 `superseded` 并**不出声**作废 —— 用户正在说新指令，
		 * 插一句"旧工单作废"只会挡在他自己的话前面。
		 *
		 * ## 为什么要 `task` 原文而不是只留 `speech`
		 *
		 * `speech` 是**按 `maxTaskChars` 截断过**的朗读文案（长指令念全，
		 * 用户听不完就错过确认窗口）。派单必须用**未截断的原文**，否则
		 * 短文案派出去的就是残缺任务。两者分开存是刻意的。
		 */
		this.pendingWorkOrder = null;
		/** 工单超时计时器（念完工单开始计时，到点作废）。 */
		this.orderTimer = null;
		/**
		 * 工单流水（V2.4.8，只读诊断线，最多 20 条）。
		 *
		 * 为什么必须有：工单链路的失败方向**全是"静默"的** —— 念了工单却
		 * 一直没派（用户以为确认了）、确认了却没派（派单被拒）、或工单
		 * 超时作废而用户还在等。只看界面（面板上那行文字）区分不出
		 * 「没生成工单」「生成了但没念」「念了但超时」「确认了但派失败」。
		 * 每条 `{ at, action, ...}`，`action` ∈
		 *   - `asked`：生成了工单并念出（带 `task` / `workerLabel` / `speech`）；
		 *   - `dispatched`：用户确认后真的派单（带 `workerId` / `via`）；
		 *   - `cancelled`：用户明确取消；
		 *   - `expired`：超时作废；
		 *   - `superseded`：被新工单顶掉（用户改主意）；
		 *   - `disabled`：`confirm.enabled=false`，直接派单不等确认；
		 *   - `error`：派单链路抛错（带 `message`）。
		 */
		this.workOrderLog = [];
		/** 工单序号（只用于生成可读 id，让流水里的两张工单区分得开）。 */
		this.workOrderSeq = 0;
		/**
		 * 是否正在念一句「不关麦的旁白」（V2.4.8）。
		 *
		 * 与 `wakeAckSpeaking` 用途相同而**刻意分开**：工单朗读、超时作废、
		 * 取消回执都属于"说完就继续听"的话，不能进 `SPEAKING`（进播报态会关麦，
		 * 用户紧接着的那半句就被吞掉 —— 这是 V2.4.7 已经付过学费的取舍）。
		 * 分开存是为了不污染唤醒应答那条诊断流水的语义。
		 */
		this.asideSpeaking = false;
		this.asideInterruptible = false;

		/**
		 * 正在等用户确认的**任务结果**（V2.5 需求 3）。`null` = 没有在等。
		 *
		 * 形状 `{ id, label, task, speech, createdAt, windowMs }`。
		 *
		 * ## 与 `pendingWorkOrder` 是两件完全不同的事
		 *
		 * | | 工单闸（V2.4.8） | 结果确认（V2.5） |
		 * |---|---|---|
		 * | 问的是 | 「**要不要**把这个活派出去」 | 「这个活**干得对不对**」 |
		 * | 同意后的后果 | 派单（有副作用，但可再取消/重做） | `user_confirmed`（**终态**） |
		 * | 时限 | 20 秒（短，就在嘴边） | 10 分钟（长，用户可能走开再回来） |
		 *
		 * 所以两者各自计时、各自判据，绝不复用一张表 —— 混在一起会让
		 * "20 秒"和"10 分钟"互相打架，而两边都直接对着不可逆动作。
		 *
		 * ## 为什么只留一张（后面的顶掉前面的）
		 *
		 * 与工单闸同一条理由，但更硬：用户嘴里只有**一句**"可以了"，
		 * 而它可能对应两件已播报的结果（两个专家几乎同时跑完）。一对多
		 * 去确认必然错一个，而 `user_confirmed` 是**没有出口的终态** ——
		 * 错一次就把一件其实没做完的事永久结掉了。
		 *
		 * 所以新结果播报时**静默顶掉**旧的那张：旧任务留在 `announced`
		 * （这是诚实的 —— 它确实只走到"播报完"），用户还能问进度看到它。
		 *
	 * ## 已知边界（诚实记录）
	 *
	 * 顶掉之后，用户**没有办法再用语音确认那条旧结果**（语音里没有
	 * "确认第二个"这种说法）。这是刻意接受的代价：宁可让他再问一次
	 * 进度、或者干脆不确认，也不能让一句含糊的"可以了"结掉两件事。
	 *
	 * ## 生命周期规则（与工单闸**刻意不同**，别照抄那份处置）
	 *
	 * 工单在**每一个**状态迁走时都被丢掉（`sleep`/`off`/`standby`/
	 * `speaking` 四处），结果确认**只在 `OFF` 时丢**。
	 *
	 * 为什么不能照抄：工单拦着"下一句指令"，它的答案必须在**几秒内**
	 * 到达才有意义（20 秒窗口）；而结果确认**不拦任何东西** ——
	 * 用户完全可以听完播报先去干别的，几分钟后回来再说"可以了"。
	 * 而 `sleep.idleTimeoutMs` 默认只有 60 秒：若在休眠时丢掉，
	 * 那个 `confirmWindowMs`（默认 10 分钟）就**根本兑现不了**，
	 * 实际有效期永远被压到 60 秒，用户走开一次就再也确认不了。
	 *
	 * 不丢也不会漏：休眠态麦克风本来就是开着的（`keepWakeWord` 默认
	 * 开），用户喊一声"壹号"就能接着说；而**过期这件事交给窗口本身**
	 * —— `armTaskConfirmTimer` 一直在跑（休眠只清 `idleTimer`/
	 * `echoTimer`，不动这个），`tryResolveTaskConfirm` 里还会再核一次
	 * 时限。所以"睡了一觉的旧确认"活不过 `confirmWindowMs`。
	 *
	 * 唯一真丢的情形是 `OFF`（用户停用了语音）：助手已经哑了、听不见
	 * 任何回答，留着只会在下次启用时把一句"可以了"错配到一条旧结果上。
	 */
	this.pendingTaskConfirm = null;
		/** 结果确认窗口的计时器（到点静默放弃，不催用户）。 */
		this.taskConfirmTimer = null;
		/**
		 * 结果确认链路的流水（V2.5，只读诊断线，最多 20 条）。
		 *
		 * 与 `workOrderLog` 同一条理由：这条链路的失败方向**全是静默的**
		 * —— 汇报念了却没追问（`announce` 没接上）、追问了但用户的话
		 * 没被认出来（判据把"可以了"判成 unclear）、认出来了但宿主拒绝
		 * （状态不允许）、或者 `announce` 直接 404（老宿主）。界面文字
		 * 一种都区分不出来。
		 *
		 * 每条 `{ at, action, id, ... }`，`action` ∈
		 *   - `announced`：结果已播报，宿主回了一句追问（带 `speech`）；
		 *   - `accepted`：用户确认完成（落到 `user_confirmed`）；
		 *   - `reopened`：用户不满意，宿主已重新派单；
		 *   - `unclear`：没认出表态，**不消费这一轮**，继续等；
		 *   - `superseded`：被新播报的结果顶掉；
		 *   - `expired`：窗口到点，静默放弃；
		 *   - `dropped`：状态迁走 / 停用语音；
		 *   - `error`：链路抛错（带 `message`）。
		 */
		this.taskConfirmLog = [];

		/**
		 * 需求变更：正等用户点头的**追加**（`{id,short,task,addition,speech,…}`）。
		 *
		 * ## 生命周期与工单闸同档（比结果确认紧）
		 *
		 * 结果确认不拦任何东西，所以它连休眠都不丢；而这张挂起**正等着用户的
		 * 一句话**（"确认吗？"问了还没答）。助手一旦听不见（进播报态关麦、
		 * 休眠、停用），这句话就永远等不到了 —— 必须丢掉，否则下次唤醒时
		 * 一句"确认"会被错配到一条十几分钟前的追加上（工单闸当初踩过这个坑）。
		 */
		this.pendingAppend = null;
		/** 追加核对窗口的计时器（到点**出声**作废，见 `armAppendTimer`）。 */
		this.appendTimer = null;
		/**
		 * 点名/追加链路的流水（需求变更，只读诊断线，最多 20 条）。
		 *
		 * 与 `workOrderLog` 同一条理由：这条链路的失败方向**全是静默的** ——
		 * 用户说了"任务 7 追加…"而宿主回了 `none`（判据没认出来）、认出来了
		 * 但编号不存在、挂起了却没人点头、点头了但宿主拒绝重派。界面上
		 * 一种都区分不出来（用户只知道自己说了一句话，然后什么也没发生）。
		 *
		 * 每条 `{ at, action, ... }`，`action` ∈
		 *   - `query`：点名问进度（带 `short` / `found`）；
		 *   - `append-asked`：念了核对句，挂起等确认（带 `short` / `addition`）；
		 *   - `append-rejected`：拒绝（编号不存在 / 已完成）；
		 *   - `append-incomplete`：宿主回的载荷缺 id 或正文（版本不匹配）；
		 *   - `append-expired`：窗口到点作废；
		 *   - `append-dropped`：被顶掉 / 状态迁走；
		 *   - `unknown`：宿主回了没见过的 `kind`（版本不匹配）；
		 *   - `submitted`：用户点头，追加已提交（带 `ok`）；
		 *   - `error`：链路抛错。
		 */
		this.taskRefLog = [];

		this.machine.subscribe((to, from, event) => this.onTransition(to, from, event));

		// 异步探测 dsh-ears：可用就把识别后端交给它（复用本地 Whisper /
		// Groq / 阿里云 / 腾讯云等 8 个后端），不可用就保持浏览器识别。
		// 不 await：首帧必须立刻可渲染。
		this.detectEars().catch((error) => warn("dsh-ears 探测异常", error?.message ?? error));
		// 首探**极可能太早**（本插件 apply 早于 dsh-ears 挂服务，见 `watchEars`），
		// 所以必须挂一条"服务就位就接上"的路，否则本地 Whisper 配了也用不上。
		this.watchEars().catch((error) => warn("dsh-ears 就位等待异常", error?.message ?? error));
		// 官方 speech 识别同理（仅当 auto / 用户选了 sensevoice 时探测）。
		this.detectSpeech().catch((error) => warn("speech 探测异常", error?.message ?? error));
		this.watchSpeech().catch((error) => warn("speech 就位等待异常", error?.message ?? error));
	}

	/** ── 对外只读状态 ─────────────────────────────────────────────── */

	/** 取当前快照（供 `useSyncExternalStore` 使用，引用稳定）。 */
	getSnapshot() {
		return this.snapshot;
	}

	/**
	 * 订阅状态变化。
	 * @param listener - 无参回调。
	 * @returns 取消订阅。
	 */
	subscribe(listener) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * 合并补丁到快照并广播。
	 * @param patch - 局部字段。
	 */
	patch(patch) {
		let changed = false;
		for (const key of Object.keys(patch)) {
			if (this.snapshot[key] !== patch[key]) {
				changed = true;
				break;
			}
		}
		if (!changed) return;
		this.snapshot = { ...this.snapshot, ...patch };
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (error) {
				console.error("[壹号] 订阅者异常", error);
			}
		}
	}

	/** ── 引擎选择 ─────────────────────────────────────────────────── */

	/**
	 * 决定用哪条识别引擎（同步初判）。
	 *
	 * `auto` 的初判先给浏览器识别：它不需要任何异步探测，首帧就能报出
	 * 一个确定的名字。真正的"能不能用 dsh-ears"要等一次远程调用，
	 * 由 `detectEars()` 异步升级 —— 界面先显示"浏览器识别"再变
	 * "dsh-ears 转写"，比先显示"未就绪"再跳变自然得多。
	 */
	pickEngineName() {
		const preferred = this.config.asr.engine;
		if (preferred === "sensevoice") {
			// 官方 SenseVoice 是可选依赖，可用性靠异步探测。首帧先标 sensevoice，
			// 探测失败由 detectSpeech() 回退（同 ears 的处理）。
			return "sensevoice";
		}
		if (preferred === "ears") return "ears";
		if (preferred === "http") {
			if (this.config.asr.httpReady && httpAsrAvailable()) return "http";
			if (webSpeechAvailable()) return "webspeech-fallback";
			return "none";
		}
		if (preferred === "webspeech") return webSpeechAvailable() ? "webspeech" : "none";
		// auto
		if (webSpeechAvailable()) return "webspeech";
		if (this.config.asr.httpReady && httpAsrAvailable()) return "http-fallback";
		// 浏览器没有 Web Speech 但 dsh-ears 可能可用：先标 ears，探测失败再降级。
		return "ears";
	}

	/**
	 * 异步探测 dsh-ears，可用则把引擎升级为它。
	 *
	 * 这是本插件与 dsh-ears 的**唯一耦合点**：识别后端交给它，
	 * 唤醒/编排/播报留在本插件。探测失败静默降级，不打扰用户。
	 */
	/**
	 * 异步探测 dsh-ears，可用则把引擎升级为它。
	 *
	 * 这是本插件与 dsh-ears 的**唯一耦合点**：识别后端交给它，
	 * 唤醒/编排/播报留在本插件。探测失败静默降级，不打扰用户。
	 *
	 * @param options - `{ silent? }`：`silent` 为真时连"显式 ears 失败"
	 *   的提示也不发（重试路径用 —— 第一次已经提示过，重试再提示就是刷屏）。
	 */
	async detectEars(options = {}) {
		if (this.disposed) return;
		const preferred = this.config.asr.engine;
		// V2.1：两个后端都已内置，探测成本只是一次本地 GET，且 UI 的
		// Whisper 选项可用性**必须**如实显示（用户要能自主切换）。
		// 旧版这里按 `preferred` 门控，配置固定 sensevoice 时 Whisper
		// 永远探不到 → UI 标「未检测到」，明明模型就在项目里。
		// 探测与"是否切过去"是两件事：下面的 forced/webspeech 判据负责
		// 不抢引擎，这里只管把可用性查清楚。
		const probe = await probeEars(this.ctx);
		if (this.disposed) return;
		this.earsAvailable = probe.available === true;
		this.earsVia = probe.via === "local" ? "local" : "remote";
		this.earsNeedsWav = probe.needsWav === true;
		this.earsBackends = Array.isArray(probe.backends) ? probe.backends : [];
		this.earsPaths = Array.isArray(probe.paths) ? probe.paths : [];
		this.earsShape = probe.shape ?? null;
		if (!probe.available) {
			if (this.snapshot.engine === "ears") {
				// 回退要**跳过已确认不可用的引擎**。老写法是
				// `webSpeechAvailable() ? "webspeech" : …` —— 只看浏览器有没有
				// 这个 API，不看它能不能真的工作。受限网络下浏览器识别连不上
				// 云端，于是"从 ears 退回 webspeech"等于退回一个已知坏掉的引擎，
				// 用户再说话又是同一条报错。
				//
				// 判据统一交给 `engineUsable()`（它内部按**族**比对死名单，
				// 顺带覆盖 `webspeech-fallback` 这类别名）。
				const candidates = ["http", "http-fallback", "webspeech", "webspeech-fallback"];
				this.swapEngine(candidates.find((name) => this.engineUsable(name)) ?? "none");
			}
			if (preferred === "ears" && options.silent !== true) {
				// 提示必须**在回退之后**发、并按**实际落点**措辞。
				// 老写法写死"已退回浏览器识别"，而回退目标可能是 `http` 或
				// `none`（浏览器识别不可用时）—— 那就成了一句假话，
				// 而且用户会照着它去排查一个根本不存在的引擎。
				const actual = this.snapshot.engine;
				this.notice(
					actual === "none"
						? "没有检测到可用的本地 Whisper 识别后端，且没有其它可用引擎。请在设置里配置 ASR。"
						: `没有检测到可用的本地 Whisper 识别后端，已退回「${this.engineLabel(actual)}」。`,
					"warn",
				);
			}
			return;
		}

		// ── 什么时候才把识别交给 dsh-ears ───────────────────────────────
		//
		// ⚠️ 这里曾是无条件 `swapEngine("ears")`。后果是**识别质量大幅下降**：
		// 本机 dsh-ears 的后端是本地 Whisper，而缓存里只有 6 档中最弱的
		// `ggml-tiny.bin`，且 `localWhisper.language` 默认空（自动检测对
		// 短片段极不可靠）⇒ 中文常被识别成英文/西语，并伴随 Whisper 专有幻觉
		// （`[BLANK_AUDIO]`、`（滋滋声）`、`（音乐）`、`[Subscribe]` 等）。
		//
		// 加"无条件"三个字是关键：`pickEngineName()` 明明**已经**选了
		// `webspeech`，但这一步只要探测到 dsh-ears 就把它顶掉 —— 于是浏览器
		// 识别**永远拿不到麦克风**，更新、更准的那条路被一条从没被验证过
		// 质量的路盖掉。
		//
		// 判据改为**只有浏览器识别不可用时才升级**：
		//   * `engine: 'ears'` —— 用户显式指定，那是他的选择，照办；
		//   * `engine: 'auto'` —— 浏览器识别优先（零配置，中文识别质量在
		//     网络可用时明显更好）。只有它被确认不可用（`deadEngines`）或
		//     浏览器根本没有这个 API 时，才轮到 dsh-ears。
		//
		// 这样两条都不丢：**网络可用时用更准的浏览器识别；受限网络下仍会
		// 自动退到本地 Whisper**（`asr-unreachable` → 死名单 → 回退）。
		const forced = preferred === "ears";
		// 探测无条件做（UI 要如实标注可用性），但**切换**必须尊重偏好：
		// 用户选了 sensevoice / webspeech / http 时，本地 Whisper 再可用
		// 也只记 availability，绝不顶掉他选的引擎。
		if (preferred !== "auto" && !forced) {
			log(`当前偏好 ${preferred}，只记录 Whisper 可用性，不切换引擎`);
			return;
		}
		if (!forced && this.snapshot.engine !== "ears" && this.engineUsable("webspeech")) {
			log("浏览器识别可用（auto 模式优先），不切到 dsh-ears");
			return;
		}
		this.swapEngine("ears");
	}

	/**
	 * 探测 DSH 官方 speech 识别（SenseVoice）。
	 *
	 * 与 dsh-ears 一样是可选依赖。职责边界：
	 *   - 只记录可用性 / 语言清单，供 UI 展示与回退判定；
	 *   - 仅当当前引擎是 `sensevoice` **且探测确认不可用**时，才回退到别的引擎；
	 *   - 绝不主动把别的引擎顶掉（用户没选就不抢麦克风）。
	 *
	 * @param options - `{ silent? }`：为真时连失败提示也不发（重试路径用）。
	 */
	async detectSpeech(options = {}) {
		if (this.disposed) return;
		const preferred = this.config.asr.engine;
		// 与 detectEars 同理（V2.1）：内置后端的可用性必须无条件探测，
		// UI 才能如实标注两个选项；切引擎仍由下面的回退判据与
		// selectAsr() 决定，探测本身不会抢麦克风。
		const probe = await probeSpeech(this.ctx);
		if (this.disposed) return;
		this.speechAvailable = probe.available === true;
		this.speechVia = probe.via === "local" ? "local" : "remote";
		if (Array.isArray(probe.languages) && probe.languages.length > 0) this.speechLanguages = probe.languages.slice();
		this.speechPaths = Array.isArray(probe.paths) ? probe.paths : [];
		// 广播一次，让设置面板的可用性标记 / 语言下拉刷新（纯字段变更不会重渲染）。
		this.patch({ speechProbeAt: Date.now() });

		if (!probe.available) {
			if (this.snapshot.engine === "sensevoice") {
				const candidates = ["ears", "http", "http-fallback", "webspeech", "webspeech-fallback"];
				this.swapEngine(candidates.find((name) => this.engineUsable(name)) ?? "none");
			}
			if (preferred === "sensevoice" && options.silent !== true) {
				const actual = this.snapshot.engine;
				this.notice(
					actual === "none"
						? "没有检测到内置 SenseVoice 识别，且没有其它可用引擎。"
						: `没有检测到内置 SenseVoice 识别，已退回「${this.engineLabel(actual)}」。`,
					"warn",
				);
			}
		}
	}

	/**
	 * 等服务就位后再探一次 speech（与 watchEars 同样的时序竞争问题）。
	 */
	async watchSpeech() {
		if (this.disposed) return;
		// V2.1：内置 API 无外部服务依赖，任何偏好下都允许重探，
		// 避免首探过早失败后 UI 永久标「未检测到」。切换由 detectSpeech 守门。
		if (this.speechAvailable === true) return;

		try {
			await this.ctx?.inject?.(["remote.speech"], () => {
				if (this.disposed || this.speechAvailable === true) return;
				log("speech 识别服务已就位，重新探测");
				this.detectSpeech({ silent: true }).catch((error) => warn("speech 重探异常", error?.message ?? error));
			});
		} catch (error) {
			warn("等待 speech 服务就位失败（改用重试兜底）", error?.message ?? error);
		}
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (this.disposed || this.speechAvailable === true) return;
			await new Promise((resolve) => setTimeout(resolve, 1500));
			if (this.disposed || this.speechAvailable === true) return;
			await this.detectSpeech({ silent: true });
		}
	}

	/**
	 * 用户在 UI 里选择识别引擎 / 语言。**即时切换 + 持久化**。
	 *
	 * 这是 UI 选择器唯一应该调用的入口：它同时更新偏好、落盘、切引擎，
	 * 保证"界面显示"与"实际生效"永远一致（分开做就会漂移）。
	 *
	 * @param engine - 引擎名（`auto` / `webspeech` / `ears` / `sensevoice` / `http`）。
	 * @param language - SenseVoice 语言提示（可选）。
	 * @returns 结果 `{ ok, engine, language, notice }`。
	 */
	selectAsr(engine, language) {
		const next = normalizePreference({
			engine,
			language: language ?? this.asrPreference.language,
			manual: true,
		});
		this.asrPreference = writePreference(next);
		// 让 config 也反映用户选择，detectEars/detectSpeech 的 preferred 判据才对。
		this.config = { ...this.config, asr: { ...this.config.asr, engine: next.engine } };

		const target = this.pickEngineName();
		this.swapEngine(target);
		// 新引擎可能是异步探测的可选依赖，立刻补一次探测（silent：选择场景
		// 不弹"没检测到"的警告，面板上的可用性标记已经足够表达）。
		if (target === "ears") this.detectEars({ silent: true }).catch(() => {});
		if (target === "sensevoice") this.detectSpeech({ silent: true }).catch(() => {});

		return { ok: true, engine: target, language: this.asrPreference.language };
	}

	/**
	 * 等服务就位后自动接上 dsh-ears（**事件驱动**，不是轮询）。
	 *
	 * ## 为什么必须有这一步
	 *
	 * 真机证据（tools/probe-local-ears.mjs）：本插件 `apply` 时探测
	 * `remote.dshEars` **取不到**，而 6 秒后重探**能取到** ——
	 * 是**时序竞争**：`dsh-ears` 的客户端 `apply` 是 `async`，
	 * 里面要 `await ctx.remote.$mount(TYPERT_REMOTE)` 才把服务挂上去，
	 * 而本插件的 `apply` 跑在它前面。
	 *
	 * 症状极具误导性：`ctx.get("remote.dshEars")` 返回 `undefined`，
	 * 看起来像"注册名写错了"，于是会去反复试各种名字（**我第一版就这么
	 * 白忙了一场**）。真实原因是"问得太早"。
	 *
	 * ## 为什么用 `ctx.inject` 而不是 `setTimeout` 重试
	 *
	 * `ctx.inject([name], cb)` 是 cordis 给的**就绪回调**：服务一旦注册，
	 * `cb` 立刻被调用；没装就永远不调用（不报错、不卡住）。
	 * 这正是 `dsh-ears` 自己的接法：
	 *
	 *     await ctx.inject(["slots", "locale", "remote.dshEars"], (c) => {
	 *         const earsRemote = c.remote.dshEars;
	 *     });
	 *
	 * 相比之下"定时重试"有三个坏处：慢（要么定得短、要么让用户干等）、
	 * 白跑（服务永远不会来时还一直试）、以及**无法区分**"还没来"与
	 * "根本没有"。就绪回调把这三件事一次说清。
	 *
	 * ## 为什么还要留一次重试
	 *
	 * `inject` 只保证"注册的那一刻"回调。若本插件加载时服务**早已**
	 * 注册好（热重载、或 dsh-ears 恰好先 apply），`inject` 会立即回调 ——
	 * 那是正常路径。真正需要兜底的是：某些 profile 里 `inject` 的
	 * 声明式等待**不触发**（本项目在精简 profile 上见过静默不回调）。
	 * 所以补一次短延迟重探，两条路取先到者。
	 */
	async watchEars() {
		if (this.disposed) return;
		// V2.1：同上——任何偏好下都允许重探 Whisper 可用性（UI 要如实标注）。
		// 是否切到 ears 由 detectEars 里的 preferred 判据守住，这里只催探测。
		if (this.snapshot.engine === "ears") return;
		const started = Date.now();

		// ① 就绪回调（正路）。
		try {
			await this.ctx?.inject?.(["remote.dshEars"], () => {
				if (this.disposed || this.earsAvailable === true) return;
				log(`local Whisper 服务已就位（等待 ${Date.now() - started} ms），重新探测`);
				this.detectEars({ silent: true }).catch((error) => warn("Whisper 重探异常", error?.message ?? error));
			});
		} catch (error) {
			// `inject` 在精简 profile 上可能不支持或抛错，不当致命。
			warn("等待 Whisper 服务就位失败（改用重试兜底）", error?.message ?? error);
		}

		// ② 重试兜底：等在途的 `apply` 收敛。
		//
		//    2 次、间隔 1.5s —— 够覆盖"应用还没 await 完"。V2.1 起终止条件
		//    改成 `earsAvailable === true`（可用性探到即可，不必等到切引擎），
		//    否则 preferred=sensevoice 时引擎永远不会变成 ears，循环白跑满。
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (this.disposed || this.earsAvailable === true) return;
			await new Promise((resolve) => setTimeout(resolve, 1500));
			if (this.disposed || this.earsAvailable === true) return;
			await this.detectEars({ silent: true });
			if (this.earsAvailable === true) return;
		}
	}

	/**
	 * 换引擎：保留"是否正在听"，换完立刻恢复监听。
	 * @param name - 引擎名。
	 */
	swapEngine(name) {
		if (this.snapshot.engine === name) return;
		this.engine.stop();
		this.patch({ engine: name });
		this.engine = this.createEngine();
		// V2.4.4：**必须重新下发监听策略**，不能只恢复"之前是否在听"。
		//
		// 新引擎的 VAD 是构造时的常规档（700ms 收尾 / 2000 字节下限），
		// 而唤醒短档只在**状态迁移**时下发过一次。换引擎却几乎总发生在待机中：
		// 异步探测完成（`speech.available` 首帧是 false，几秒后才 true），
		// 或者用户就在面板里选了「本地 SenseVoice」。
		// 结果：新引擎拿常规档听「壹号」→ 短片段被 2000 字节下限丢掉 →
		// 一声不响。Web Speech 不走这套 VAD，所以表现为
		// 「浏览器能唤醒、本地 SenseVoice 不行」——看着像识别不准，其实是
		// 音频根本没送到识别后端。详见 `listen-policy.js` 顶部。
		this.syncEngineListening();
		log(`识别引擎切换为 ${name}`);
	}

	/**
	 * 把「当前状态要求的监听策略」重新下发到现有引擎（幂等）。
	 *
	 * 状态迁移与换引擎共用同一份判据，避免两边各写一遍 —— 上一版就是
	 * 迁移路径写了、换引擎路径漏了。
	 * @returns `{ listen, wake }` 实际下发的策略（真机探针据此断言）。
	 */
	/**
	 * 播报期间是否保持开麦、允许文本级打断（V2.6 阶段 1）。
	 *
	 * 默认开；只认显式 `false` 为关 —— 与 `echoGuard` 同款判据，
	 * 避免"配置块缺失时 `x !== false` 静默成立"之外的另一种坑：
	 * 老宿主下发的 config 没有这个字段时，功能应当可用而不是死掉。
	 */
	bargeEnabled() {
		return this.config.turn?.barge !== false;
	}

	syncEngineListening() {
		const policy = listeningPolicy({
			status: this.machine.get(),
			keepWakeWord: this.keepWakeWord,
			// ⚠️ 这里传 `thinkListeningEnabled()` 而不是内联判据：数组里若还
			// 挂着 `agent.steer !== false`，`steer=false`（打断丢弃模式）时
			// 思考期就不会开麦 —— 那就**永远听不到**要用来打断的那句话，
			// 需求 3 的"思考打断"整条失效。开麦只由 steerWhileThinking 决定；
			// `agent.steer` 决定的是"听到之后注入还是丢弃"（见 handleFinal）。
			steer: this.thinkListeningEnabled(),
			barge: this.bargeEnabled(),
		});
		const status = this.machine.get();
		applyListeningPolicy(this.engine, policy, {
			echoGuardPending: this.echoTimer !== null,
			barge:
				(status === STATES.SPEAKING && this.bargeEnabled()) ||
				(status === STATES.THINKING && this.thinkListeningEnabled()),
		});
		return policy;
	}

	/** 按 `engine` 字段构造识别引擎。 */
	createEngine() {
		const name = this.snapshot?.engine ?? this.pickEngineName();
		const handlers = () => ({
			language: this.config.language,
			maxSegmentMs: this.config.asr.maxSegmentMs ?? 15000,
			aec: this.aec,
			onPartial: (text) => this.handlePartial(text),
			onFinal: (text, meta) => this.handleFinal(text, meta),
			onBargeCheck: (blob, meta) => this.handleBargeCheck(blob, meta),
			onSpeechStart: () => {
				// 用户开始说下半句时立刻重置静音提交倒计时，避免前半句在说话中途被抢先提交。
				if (this.machine.get() === STATES.ACTIVE && this.turnGate.pending) {
					this.turnGate.arm(0);
					this.patch({ pendingDueAt: this.turnGate.deadline });
				}
			},
			// V2.4.4：每段音频的识别流水（字节数/耗时/原文/是否唤醒段）都留一条，
			// 排障时能一眼区分「没录到」「被下限丢掉」「识别成别的字」。
			onSegment: (info) => this.recordSegment(info),
			onError: (error) => this.fail(error),
			onClose: () => {},
		});
		if (name === "ears") {
			// 复用 dsh-ears 的远程 transcribe：VAD 采集在本插件，识别在它那边。
			// `needsWav` 传函数而不是布尔值 —— 用户可能在会话中途去
			// dsh-ears 设置页换后端（例如从云端换成本地 Whisper）。
			return new HttpAsrEngine({
				...handlers(),
				recognize: makeEarsRecognizer(this.ctx, { needsWav: () => this.earsNeedsWav, via: () => this.earsVia }),
			});
		}
		if (name === "sensevoice") {
			// DSH 官方语音输入：remote `speech` → SenseVoice 本地识别。
			// 宿主侧 validateWave 只收 WAV，识别器内部会做归一化。
			// `wakeWord` 供识别器判断"短唤醒片段该钉哪个语言"（见 speech.js）。
			return new HttpAsrEngine({
				...handlers(),
				recognize: makeSpeechRecognizer(this.ctx, {
					language: () => this.asrPreference.language,
					via: () => this.speechVia,
					wakeWord: () => this.config.wake.word,
				}),
			});
		}
		if (name === "http" || name === "http-fallback") return new HttpAsrEngine(handlers());
		return new WebSpeechEngine(handlers());
	}

	/** ── 生命周期 ─────────────────────────────────────────────────── */

	/**
	 * 启用语音（必须在用户手势的调用栈里被调用，否则浏览器不给麦克风、也不给出声）。
	 * @returns 是否成功进入待机。
	 */
	start() {
		unlockAudio();
		this.speaker.unlock?.();
		if (this.snapshot.engine === "none") {
			this.notice("当前浏览器既没有 Web Speech，也没有配置上游 ASR，无法启用语音。", "error");
			return false;
		}
		if (this.machine.get() !== STATES.OFF) return true;
		this.patch({ powered: true, error: "" });
		this.machine.send(EVENTS.START);
		// V2.8（用户反馈②：语音接收慢、前几句会漏）：把识别子进程的冷启动
		// **提前到这一刻**。子进程首次要加载几百 MB 模型（fp32 实测约 2.8s），
		// 而它是按需 fork 的 —— 默认就会顶在"用户说的第一句"上。
		// 从启用到开口之间通常有几秒，足够预热完；而这个代价整个进程只付一次。
		//
		// 只在**本地内置识别**下预热：走 ears（远程 transcribe）时没有本地
		// 子进程可预热，调它只是白跑一趟（宿主会按配置推断成 sensevoice，
		// 那反而把不该起的子进程拉起来了）。
		if (this.snapshot.engine === "sensevoice" || this.snapshot.engine === "http") {
			void this.warmAsr();
		}
		// 若启用了专家路由或已有委托在途（含宿主侧根助手通过 delegate_task 投递的任务），
		// 尽早拉起互动/汇报轮询并锚定游标，确保专家完成汇报与权限审批不会漏播。
		if (
			this.config.routing?.enabled === true ||
			this.interactionQueue.length > 0 ||
			this.snapshot.pendingDelegations > 0
		) {
			this.startReportPolling();
			this.pollReports();
			this.pollInteractions();
		}
		return true;
	}

	/**
	 * 预热本地识别子进程（V2.8）。
	 *
	 * 与 `start()` 分开是为了**能在探针里单独验证**："启用语音 → 预热发出去了
	 * 没有"这件事，混在 `start()` 里只能靠时序推断。返回值也留痕（`asrWarmLog`），
	 * 因为预热失败在界面上与"预热了但首句还是慢"完全一样 —— 都是"用户没感觉
	 * 差别"，没有流水就只能猜（铁律 10：任何 `.catch(()=>{})` 必须留可见结论）。
	 *
	 * @returns 预热结果；链路不通时为 `null`。
	 */
	async warmAsr() {
		const engine = this.snapshot.engine === "http" ? "sensevoice" : this.snapshot.engine;
		const result = await asrWarm(engine === "sensevoice" ? "sensevoice" : "");
		this.asrWarmLog.push({
			at: Date.now(),
			engine: result?.engine ?? engine,
			ok: result?.ok === true,
			ms: Number.isFinite(result?.ms) ? result.ms : null,
			already: result?.already === true,
			pid: result?.pid ?? null,
			error: String(result?.error ?? ""),
		});
		if (this.asrWarmLog.length > 10) this.asrWarmLog.shift();
		return result;
	}

	/** 停用语音：释放麦克风与音频（已在途的后台委托保留，重新启用后继续取汇报）。 */
	stop() {
		this.stopReportPolling();
		this.machine.send(EVENTS.STOP);
		this.patch({ powered: false, partial: "", heard: "", answer: "" });
	}

	/** 在启用/停用之间切换（给按钮用）。 */
	toggle() {
		if (this.machine.get() === STATES.OFF) this.start();
		else this.stop();
	}

	/**
	 * 手动唤醒（点击语音球 / 快捷键 / 提示音唤醒）。
	 *
	 * 休眠中走 `RESUME`（先回待机，再进听），未启用则先启用。
	 * 唤醒时播一声提示音 —— 这是"我听到了"的即时反馈，没有它用户会怀疑。
	 */
	wake() {
		unlockAudio();
		this.speaker.unlock?.();
		const status = this.machine.get();
		if (status === STATES.OFF) {
			this.start();
			return;
		}
		if (status === STATES.SLEEPING) {
			this.chime("wake");
			this.machine.send(EVENTS.RESUME);
			// 休眠唤醒后直接进入"听指令"，省掉用户再喊一次唤醒词。
			this.machine.send(EVENTS.WAKE);
			return;
		}
		if (status === STATES.STANDBY) {
			this.chime("wake");
			this.machine.send(EVENTS.WAKE);
			return;
		}
		// 已唤醒/思考/播报：再点一次表示"我要说话"，打断播报。
		this.speaker.cancel();
		this.machine.send(EVENTS.WAKE);
	}

	/** 进入休眠（用户手动 / 计时到点）。 */
	sleep() {
		if (this.machine.get() === STATES.SLEEPING) return;
		this.speaker.cancel();
		this.machine.send(EVENTS.SLEEP);
	}

	/** ── 状态迁移副作用 ───────────────────────────────────────────── */

	/**
	 * 状态迁移时统一处理音频设备与计时器。
	 * @param to - 新状态。
	 * @param from - 旧状态。
	 * @param event - 触发事件。
	 */
	onTransition(to, from, event) {
		this.patch({ status: to, label: STATE_LABEL[to] });
		// 每迁一次就换代：在途的识别/播报回调据此自废，避免跨代串台。
		this.generation += 1;

		// V2.4.2：待机与「常听唤醒词的休眠」都用短档 VAD（300ms 收尾 /
		// 600 字节下限），让两个字的「壹号」尽快成段、不被当噪声丢掉；
		// active / thinking / speaking 恢复常规档，避免把整句指令切碎。
		// Web Speech 引擎没有这个方法，用可选调用兼容。
		//
		// V2.4.4：判据与 `syncEngineListening()` 对齐（休眠一律标短档，
		// 关麦与否由下面那道 `keepWakeWord` 分支决定），这样换引擎时
		// 重新下发的结果与迁移时完全一致。
		const wakeListening = to === STATES.STANDBY || to === STATES.SLEEPING;
		this.engine.setWakeMode?.(wakeListening);
		this.engine.setBargeMode?.(
			(to === STATES.SPEAKING && this.bargeEnabled()) ||
			(to === STATES.THINKING && this.thinkListeningEnabled()),
		);
		// 任何状态迁移都强制解除残留的旁白标记与软静音，杜绝麦克风被旧旁白锁死。
		this.asideSpeaking = false;
		this.asideInterruptible = false;
		this.engine.setSoftMuted?.(false);
		if (to !== STATES.ACTIVE && this.engine) this.engine.mutedUntil = 0;

		if (to === STATES.SLEEPING) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
			clearTimeout(this.echoTimer);
			this.echoTimer = null;
			if (this.keepWakeWord) {
				// 常听唤醒词：麦克风保持开启，只是继续以短档 VAD 监听。
				// 唤醒判定在 handleFinal 的 SLEEPING 分支里（SLEEPING + WAKE → ACTIVE）。
				if (!this.engine.wanted) this.engine.start();
			} else {
				this.engine.stop();
			}
			// 休眠时丢弃未提交的片段：用户已经离开了，攒着的话下次唤醒
			// 会被当成新指令一起提交（"你十分钟前说的话又发了一遍"）。
			this.turnGate.reset();
			// V2.4.8：工单一并丢掉。睡着的助手不可能再等确认，留着的话
			// 下次唤醒时"确认"会被拿去答一张十几分钟前的旧工单。
			this.discardWorkOrder("dropped", "sleep");
			// 需求变更：追加挂起同档丢掉（它正等着用户的一句话；睡着的助手
			// 听不到，留着只会让下次唤醒时一句"确认"错配到一条旧追加上）。
			this.dropPendingAppend("sleep");
			this.echoGuard.reset();
			this.patch({ partial: "", pending: "", pendingDueAt: null });
			if (to !== from) this.chime("sleep");
			return;
		}

		if (to === STATES.OFF) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
			clearTimeout(this.echoTimer);
			this.echoTimer = null;
			this.turnGate.reset();
			this.echoGuard.reset();
			this.aec.reset();
			// V2.4.8：工单一起丢 —— 助手已经哑了，留着只会
			// 在下次启用时把一句"确认"错配到一张旧工单上。
			this.discardWorkOrder("dropped", "off");
			// V2.5：结果确认是**唯一**跟它一起丢的状态迁移（理由见
			// `pendingTaskConfirm` 的"生命周期规则"：休眠不丢、待机不丢，
			// 因为窗口本来就是给"走开再回来"用的）。`OFF` 是例外 ——
			// 停用期间听不见任何回答，留着必然错配。
			this.dropTaskConfirm("off");
			// 需求变更：追加挂起与工单同档 —— 停用期间听不见任何回答。
			this.dropPendingAppend("off");
			this.engine.stop();
			this.speaker.cancel();
			this.patch({ pending: "", pendingDueAt: null });
			return;
		}

		if (to === STATES.STANDBY) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
			// 回待机的成因之一是"唤醒后 12s 没听到话"（ACTIVE + IDLE）——
			// 这时若还攒着内容必须丢掉，否则会静静地留着，等下一次唤醒
			// 时和新的指令拼成一句莫名其妙的话。
			this.turnGate.reset();
			// V2.4.8：工单同理 —— 停下等确认的助手不该留着上一轮的"确认"。
			this.discardWorkOrder("dropped", "standby");
			// 需求变更：追加挂起同档丢掉（见 `pendingAppend` 的注释）。
			this.dropPendingAppend("standby");
			this.patch({ partial: "", pending: "", pendingDueAt: null });
			// 这里的 `from === SPEAKING` 在当前迁移表下**已不可达**
			// （`SPEAKING` 的 `SPEAK_END` / `WAKE` 都指向 `ACTIVE`，见 `machine.js`）
			// —— 保留它是防御性的：回声静默期本质上属于"从播报里出来"这个
			// 成因，将来若有人加回一条 `speaking → standby` 的迁移，这里必须
			// 跟着走 700ms 静默，否则外放余响会被当成唤醒词或新指令。
			if (from === STATES.SPEAKING) this.armEchoGuard();
			// 休眠时若配置了保留唤醒词，麦克风不关；否则这里重新开。
			else if (!this.engine.wanted) this.engine.start();
			return;
		}

		if (to === STATES.ACTIVE) {
			// 只有"重新开始听"时才清掉上一条回答；从**播报**过来不算 ——
			// 那是"刚念完、接着能听"，用户可能还在看/回味刚念的那句，
			// 清掉会让界面（与 `answer` 诊断线）在说完的瞬间把它抹掉。
			if (from !== STATES.SPEAKING) this.patch({ answer: "" });
			// 从待机/休眠进来 = 刚唤醒，等第一句话（12s 没开口就退回待机）；
			// 从播报/思考进来 = 对话中途，按 `sleep.idleTimeoutMs`（默认 60s）计时。
			//
			// 「播报完不必重新唤醒」正是靠这里：`from === SPEAKING` 落到
			// `false` → 走 60s 那一档，于是"播报完没有语音输入 60 秒才休眠"。
			this.awaitingFirstUtterance = from === STATES.STANDBY || from === STATES.SLEEPING;
			this.armIdle();
			// 从**播报**过来时要留一段静默再开麦：`speechSynthesis` / `HTMLAudio`
			// 的 onend 可能在音频真正放完之前就触发，外放设备还有余响。
			// 立刻开麦就会把自己刚念的尾音录回去、当成新指令提交 ——
			// 这正是"自说自话"的声学入口。留 700ms 从物理上切断这条路。
			if (from === STATES.SPEAKING) {
				// 自然播完（SPEAK_END）时清掉留在预录/段缓冲里的 TTS 尾音，并在 700ms 余响期内静音丢帧，
				// 防止全双工常开麦模式下把助手自己刚念完的尾音当成用户新指令。
				// 用户插话（INTERRUPT）时不清空，让插话的后半句无缝录全。
				if (event === EVENTS.SPEAK_END) {
					this.engine.reset?.();
					this.engine.muteFor?.(ECHO_GUARD_MS);
				}
				this.armEchoGuard();
			} else if (!this.engine.wanted) this.engine.start();
			return;
		}

		if (to === STATES.THINKING) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
			this.patch({ partial: "", notice: "" });
			// 思考期开麦与否（V2.6 全双工：默认**开**）。
			//
			// 历史：默认曾经是**关**，理由是"常驻 agent 跑长任务时，环境里
			// 任何人声都会被当成插话注入正在跑的 turn，是自说自话的另一入口"。
			// 那条顾虑仍然成立，但它的两个代价在 V2.6 被重新计算了：
			//   1. 关麦时用户插话**完全没反应**，用户以为助手坏了（比噪声更常见）；
			//   2. 误入的环境噪声由 `echo.js` 文本级回声比对 + `asr.speechGate`
			//      语音有效性闸拦一道，剩下的最坏后果只是"重来一轮"。
			// 所以默认改开，但仍留 `steerWhileThinking: false` 退回旧行为。
			//
			// 判据与 `syncEngineListening()` 同源（`thinkListeningEnabled()`），
			// 不能在这里再写一份 —— 两处漂移会出"麦开了、分支没接"的静默丢弃。
			if (this.thinkListeningEnabled()) {
				// 这里不需要回声延迟：刚才是用户在说话，没有 TTS 余响；
				// 且思考期没有播报，`armEchoGuard` 也不会被武装。
				if (!this.engine.wanted) this.engine.start();
				// 清掉上一代残留的识别缓冲，避免把 ACTIVE 期最后那半句
				// 带进思考期、被当成打断（那会让用户"什么都没说就被打断"）。
				this.engine.reset?.();
				// 与播报期抢话同款的武装延迟：刚切到 THINKING 的一瞬，
				// 引擎里可能还残着用户提交那句话的尾部片段。不挡的话，
				// 每次提交都会立刻被自己的尾巴"打断"一次。
				this.thinkArmUntil = Date.now() + BARGE_ARM_MS;
			} else {
				this.engine.stop();
			}
			return;
		}

		if (to === STATES.SPEAKING) {
			// 无论开不开麦，攒下的旧片段都要丢：那是上一代识别器的残留，
			// 留着会在下一轮被一起提交（"你上次说的话又发了一遍"）。
			this.turnGate.reset();
			this.patch({ pending: "", pendingDueAt: null });
			if (this.bargeEnabled()) {
				// V2.6 阶段 1：播报期间保持开麦，用户能抢话。
				// 回声靠 `echoGuard` 文本比对 + 500ms 武装延迟挡掉；
				// 真正的安全 AEC 属于阶段 2。
				if (!this.engine.wanted) this.engine.start();
				this.engine.reset?.();
				this.bargeArmUntil = Date.now() + BARGE_ARM_MS;
				// 麦没关，工单/追加上的"确认"仍然听得到，不能再按旧理由作废。
				return;
			}
			this.engine.stop();
			// 关麦时用户不可能听到"确认"，旧逻辑照旧：立刻作废并留流水。
			this.discardWorkOrder("dropped", "speaking");
			this.dropPendingAppend("speaking");
			return;
		}
		// 其他情况不额外处理（event 仅用于诊断时打印）。
		void event;
	}

	/**
	 * 播报结束后延迟重开麦克风（切断声学回环）。
	 *
	 * 用 `generation` 做守卫：延迟期间用户可能又点了播报/休眠，
	 * 那时不该把这个旧定时器兑现成一次"擅自开麦"。
	 */
	armEchoGuard() {
		clearTimeout(this.echoTimer);
		const generation = this.generation;
		this.echoTimer = setTimeout(() => {
			this.echoTimer = null;
			if (this.disposed || generation !== this.generation) return;
			if (!this.engine.wanted) this.engine.start();
		}, ECHO_GUARD_MS);
	}

	/**
	 * 重置并武装"本轮结束"计时器。
	 *
	 * ## 三个截止点，取最早的那个
	 *
	 * | 情形 | 到点做什么 | 时限 |
	 * |---|---|---|
	 * | 唤醒后一直没开口 | 回待机继续等唤醒词 | `WAKE_GRACE_MS`（12s）|
	 * | 已攒下内容、静音了 | **提交这一轮**（`TurnGate` 自己管） | `turn.silenceMs` |
	 * | 彻底没动静了 | 休眠、释放麦克风 | `sleep.idleTimeoutMs` |
	 *
	 * ## 为什么休眠下限要随静音阈值抬高
	 *
	 * 两者都长在"静音"上，很容易撞在一起：默认休眠 60s、静音提交 60s，
	 * 若同时到点，休眠先执行 → 状态离开 `active` → 整轮发言被丢掉，
	 * 用户说了半天什么也没发生。这是最隐蔽的一类"说了没反应"。
	 *
	 * 所以本轮已有内容时，休眠下限抬到 `silenceMs + 5s`，保证提交一定
	 * 发生在休眠之前。（`TurnGate` 是唯一提交入口，它自己保证会提交。）
	 */
	armIdle() {
		clearTimeout(this.idleTimer);

		/**
		 * V2.4.8：有工单在等确认时，休眠必须**排在它后面**。
		 *
		 * 与上面"静音提交 vs 休眠"是同一类撞车：工单时限上限（60s）正好
		 * 等于 `sleep.idleTimeoutMs` 默认值（60s），两者同时到点时休眠先执行
		 * → 状态离开 `ACTIVE` → 工单被 `onTransition` 当作废丢掉 →
		 * 用户明明还在核对，工单却消失了。
		 *
		 * 抬到"工单剩余 + 5s"还有第二层好处：工单超时**自己会出声**说明
		 * （`ORDER_EXPIRED_TEXT`），比用户以为助手睡过去了清楚得多。
		 */
		const order = this.pendingWorkOrder;
		if (order !== null && order !== undefined && order.state === "pending") {
			const deadline = (order.createdAt ?? Date.now()) + order.timeoutMs;
			const need = deadline - Date.now() + 5000;
			this.idleTimer = setTimeout(() => {
				if (this.machine.get() === STATES.ACTIVE) this.sleep();
			}, Math.max(this.config.sleep.idleTimeoutMs, need));
			return;
		}

		// 注意：**结果确认（V2.5）刻意不在这里抬休眠下限**。
		//
		// 工单要抬，是因为休眠会把它丢掉（`onTransition` 里 `sleep` →
		// `discardWorkOrder`），抬＝救它。结果确认休眠**不丢**（见
		// `pendingTaskConfirm` 的"生命周期规则"），所以没必要抬。反过来说
		// 若在这里也加一条同款分支：用户听完播报就走开了，助手会为了一个
		// `confirmWindowMs`（默认 10 分钟）**一直不睡**、界面一直亮着"正在听"
		// —— 把一件"完全可以慢慢来"的事做成了对用户的打扰。
		//
		// 唯一要保证的是**过期判据别退化**：`taskConfirmTimer` 不受休眠影响
		// （休眠只清 `idleTimer`/`echoTimer`），`tryResolveTaskConfirm` 里
		// 还会对比对一次时限，所以睡着的确认照样会按时失效。

		// 已攒下内容：等门槛提交，休眠要排在它后面。
		if (this.turnGate.pending) {
			const need = (this.turnGate.silenceMs ?? SILENCE_SUBMIT_MS) + 5000;
			this.idleTimer = setTimeout(() => {
				if (this.machine.get() === STATES.ACTIVE) this.sleep();
			}, Math.max(this.config.sleep.idleTimeoutMs, need));
			return;
		}

		// 刚唤醒、一句话还没听到：用短时限回待机 —— 避免界面一直显示
		// "正在听"却什么都不发生，用户会以为功能坏了。
		if (this.awaitingFirstUtterance) {
			const grace = Math.min(WAKE_GRACE_MS, this.config.sleep.idleTimeoutMs);
			this.idleTimer = setTimeout(() => {
				if (this.machine.get() !== STATES.ACTIVE) return;
				// 期间用户开口了：改按"已攒下内容"那档，别把内容丢了。
				if (this.turnGate.pending) {
					this.armIdle();
					return;
				}
				this.machine.send(EVENTS.IDLE);
			}, grace);
			return;
		}

		// 已经聊过：等休眠静默时长。每次开口都会重新调用本方法，计时重排。
		this.idleTimer = setTimeout(() => {
			if (this.machine.get() === STATES.ACTIVE) this.sleep();
		}, this.config.sleep.idleTimeoutMs);
	}

	/** 播放提示音（受配置开关控制）。 */
	chime(kind) {
		if (this.config.sleep.chime === false) return;
		playChime(kind);
	}

	/** ── 识别事件 ─────────────────────────────────────────────────── */

	/**
	 * 记一条识别流水（只读诊断线，有界 20 条）。
	 * @param info - 引擎上报的 `{ bytes, ms, text, wake, dropped?, error? }`。
	 */
	recordSegment(info) {
		const entry = { at: Date.now(), status: this.machine.get(), ...(info ?? {}) };
		// 顺手把"是否命中唤醒词"算进去：待机/休眠外不算（那边不判唤醒）。
		if (entry.dropped !== true && typeof entry.text === "string" && entry.text !== "") {
			const hit = findWake(entry.text, { ...this.wakeOptions(), fuzzy: true });
			entry.hit = hit.hit;
			if (hit.hit) entry.via = hit.via;
		}
		this.asrLog.push(entry);
		if (this.asrLog.length > 20) this.asrLog.shift();
		// 播报期段内提前探针已录到真实插话，若完整段收尾为空/被丢，兜底把探针正文送进 TurnGate，避免丢失话头。
		if (
			this.pendingPeekBarge !== null &&
			this.machine.get() === STATES.ACTIVE &&
			!this.turnGate.pending &&
			(entry.dropped === true || !entry.text) &&
			Date.now() - this.pendingPeekBarge.at < 4500
		) {
			const rescued = this.pendingPeekBarge.text;
			this.pendingPeekBarge = null;
			this.pushFragment(rescued);
		}
		return entry;
	}

	/**
	 * 记一条"打断被挡"的诊断（V2.7）。
	 *
	 * @param from - `"thinking"` / `"speaking"`。
	 * @param text - 被挡下的片段原文。
	 * @param verdict - `isBargeWorthy()` 的返回值 `{ reason, chars, ratio }`。
	 */
	recordBargeRejected(from, text, verdict) {
		this.bargeRejectedLog.push({
			at: Date.now(),
			from,
			reason: String(verdict?.reason ?? ""),
			chars: Number(verdict?.chars ?? 0),
			ratio: Number(verdict?.ratio ?? 0),
			text: String(text ?? "").slice(0, 60),
		});
		if (this.bargeRejectedLog.length > 12) this.bargeRejectedLog.shift();
	}

	/**
	 * 唤醒自检：录一小段、走**当前引擎**的识别、报告"到底听到了什么"。
	 *
	 * ## 为什么需要它
	 *
	 * 待机态不显示识别结果，所以"唤不醒"在界面上永远只有一个表现：没反应。
	 * 但真实原因至少三种 —— 音频没录到、被字节下限丢掉、识别成别的字。
	 * 这个自检绕过 VAD（直接录 3 秒整段送去识别），把①③两类一次问清：
	 * 录到的音频能不能被识别成「壹号」，以及模型实际吐出的原文。
	 *
	 * 它不替代真机链路（VAD 部分不在内），但能把"模型听成什么"这个
	 * 一直是黑洞的环节摊开。
	 *
	 * @param ms - 录音时长，默认 3000ms。
	 * @returns `{ ok, text, hit, matched, via, bytes, ms }` 或 `{ ok:false, error }`。
	 */
	async selfCheckWake(ms = 3000) {
		const duration = Math.min(Math.max(Number(ms) || 3000, 800), 10000);
		const fail = (error) => {
			const result = { ok: false, error: String(error?.message ?? error) };
			this.selfCheck = result;
			this.patch({ selfCheckAt: Date.now() });
			return result;
		};
		if (typeof this.engine.recognize !== "function") return fail("当前引擎不支持自检（浏览器识别请直接用嘴测）");
		const devices = globalThis.navigator?.mediaDevices;
		if (typeof devices?.getUserMedia !== "function" || typeof globalThis.MediaRecorder !== "function") {
			return fail("这个浏览器没有录音能力");
		}

		let stream = null;
		try {
			stream = await devices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
			const chunks = [];
			const recorder = new globalThis.MediaRecorder(stream);
			recorder.ondataavailable = (event) => {
				if (event.data && event.data.size > 0) chunks.push(event.data);
			};
			const blob = await new Promise((resolve, reject) => {
				recorder.onerror = (event) => reject(event?.error ?? new Error("recorder-failed"));
				recorder.onstop = () => resolve(new Blob(chunks, { type: chunks[0]?.type || "audio/webm" }));
				recorder.start();
				setTimeout(() => {
					try {
						recorder.stop();
					} catch {
						// 已经停了。
					}
				}, duration);
			});

			const started = Date.now();
			const text = await this.engine.recognize(blob, this.config.language, { wake: true });
			const heard = String(text ?? "").trim();
			const hit = findWake(heard, { ...this.wakeOptions(), fuzzy: true });
			const result = {
				ok: true,
				text: heard,
				hit: hit.hit,
				matched: hit.hit ? hit.matched : "",
				via: hit.hit ? hit.via : "",
				bytes: blob.size,
				ms: Date.now() - started,
				audioMs: duration,
			};
			this.selfCheck = result;
			this.recordSegment({ bytes: blob.size, ms: result.ms, text: heard, wake: true, selfCheck: true });
			this.patch({ selfCheckAt: Date.now() });
			return result;
		} catch (error) {
			return fail(error);
		} finally {
			for (const track of stream?.getTracks?.() ?? []) track.stop();
		}
	}

	/**
	 * 中间结果：用于快速唤醒与实时字幕。
	 *
	 * 唤醒必须吃中间结果 —— 等最终结果要 900ms 静默，用户会觉得"喊完半天没反应"。
	 * @param text - 中间文本。
	 */
	handlePartial(text) {
		const status = this.machine.get();
		const text_ = String(text ?? "");
		// 回声过滤必须放在最前：待机时的回声虽然不提交，但它可能**含唤醒词**
		// （助手念"壹号…"时），会把机器从待机唤醒 —— 那就等于自己喊自己。
		if (this.config.turn?.echoGuard !== false && this.echoGuard.check(text_).echo) return;
		if (status === STATES.STANDBY || status === STATES.SLEEPING) {
			// 休眠常听唤醒词时（keepWakeWord），中间结果与待机同样处理。
			// 注意：内置 ASR 的「中间结果」目前只是「（识别中…）」占位符，
			// 不会命中；这条分支主要为 Web Speech 这类真·流式引擎留着。
			const hit = findWake(text_, this.wakeOptions());
			if (hit.hit) {
				this.chime("wake");
				this.machine.send(EVENTS.WAKE);
				this.engine.reset?.();
				this.patch({ partial: hit.rest });
			}
			return;
		}
		if (status === STATES.ACTIVE && !this.isInterruptibleSpeaking()) {
			// 唤醒词在已唤醒状态下仅剥离句首前缀（"壹号，帮我…"），不误伤句中「5月1号」「1号样本」。
			const hit = findWake(text_, { ...this.wakeOptions(), inline: false });
			this.patch({ partial: hit.hit ? hit.rest : text_ });
			this.armIdle();
		}
	}

	/**
	 * 最终结果：唤醒判定，或**攒进本轮**。
	 *
	 * ## 为什么这里不再直接提交
	 *
	 * 识别引擎的"最终结果"是**片段**（900ms / 700ms 静音就切一段），
	 * 不是**一轮发言**。直接把片段当指令提交会出两个真实故障：
	 * 用户说到一半（想词、换气）就被提交上半句；一个意图被拆成好几轮对话。
	 *
	 * 所以片段一律先经 `TurnGate` 攒着，只有
	 *   - 静音满 `turn.silenceMs`（默认 3 秒，面板可调），或
	 *   - 用户单击语音球（手动「我说完了」），或
	 *   - 触到单轮硬上限（连续不断说话的安全阀）
	 * 才真正走 `runCommand` 提交一次。
	 *
	 * @param text - 一段识别文本。
	 */
	/** 当前是否处于可语音打断的播报态（常规 SPEAKING 或可打断的规则/查询旁白）。 */
	isInterruptibleSpeaking() {
		const status = this.machine.get();
		if (status === STATES.SPEAKING) return true;
		return status === STATES.ACTIVE && this.asideSpeaking === true && this.asideInterruptible === true;
	}

	/**
	 * 执行播报期打断动作：抓话头、记流水、停 TTS、切回 ACTIVE 并按需推入本轮门槛。
	 * @param fragment - 已剥唤醒词的打断正文。
	 * @param options - `{ from, pushToTurnGate, meta }`。
	 */
	commitBargeInterrupt(fragment, { from = "asr", pushToTurnGate = true, meta = null } = {}) {
		this.captureThread(fragment);
		this.bargeLog.push({ at: Date.now(), from, text: fragment.slice(0, 60) });
		if (this.bargeLog.length > 12) this.bargeLog.shift();
		this.lastBargeAt = Date.now();
		if (this.asideSpeaking) {
			this.asideSpeaking = false;
			this.asideInterruptible = false;
			this.engine.setBargeMode?.(false);
		}
		this.speaker.cancel();
		if (this.machine.get() !== STATES.ACTIVE) this.machine.send(EVENTS.INTERRUPT);
		const pureCue = bargeCueKind(fragment) === "cue";
		// 纯叫停提示词（「停」「停一下」「等一下」「别说了」等）：停播报并提示「已停下，请讲」，不送 LLM；
		// 改口意图词（「换一个」「讲正事」等）与带实质内容的插话直接显示/推入话头。
		if (pureCue) {
			this.pendingPeekBarge = null;
			// 纯叫停词（如「停」「停一下」）停掉 TTS 后，立刻清掉段缓冲并短暂静默 380ms，
			// 截断 Windows SAPI5 音频硬件缓冲里还没排空的最后几个字，防止尾音落进 ACTIVE 当用户话录入。
			this.engine.reset?.();
			this.engine.muteFor?.(380);
			this.notice("已停下，请讲。", "info");
			if (!this.turnGate.pending) this.patch({ partial: "" });
			return;
		}
		if (pushToTurnGate) {
			this.pendingPeekBarge = null;
			// 整段插话已完整入队：清掉预录并短暂排空 SAPI5 取消尾音，防止紧跟一段尾音回声。
			this.engine.clearPreRoll?.();
			this.engine.muteFor?.(350);
			this.pushFragment(fragment, meta);
		} else {
			this.pendingPeekBarge = { text: fragment, at: Date.now(), epoch: meta?.epoch ?? this.engine?.epoch };
			this.patch({ partial: fragment });
		}
	}

	/**
	 * 播报期段内提前探针：用户开口插话未说完时即做轻量转写校验，
	 * 确认不是回声后**立刻停掉 TTS**，但不中断正在录的整句，让后半句在安静环境里录全。
	 */
	async handleBargeCheck(blob, meta) {
		if (!this.isInterruptibleSpeaking() || !this.bargeEnabled() || Date.now() < this.bargeArmUntil) return;
		if (typeof this.engine?.recognize !== "function") return;
		let text = "";
		try {
			text = await this.engine.recognize(blob, this.config.language, meta);
		} catch {
			return;
		}
		if (!this.isInterruptibleSpeaking() || !this.bargeEnabled() || Date.now() < this.bargeArmUntil) return;
		if (this.engine?.epoch !== undefined && meta?.epoch !== undefined && meta.epoch !== this.engine.epoch) return;
		const rawContent = String(text ?? "").trim();
		if (rawContent === "") return;
		const directCue = bargeCueKind(rawContent) === "cue" && rawContent.length >= 2;
		let content = rawContent;
		if (!directCue) {
			const mixed = stripMixedEcho(rawContent, this.echoGuard.spoken, {
				strictTail: true,
				keepShort: (t) => isBargeCue(t),
			});
			if (mixed.stripped && mixed.text === "") return;
			content = mixed.stripped ? mixed.text : rawContent;
			if (this.config.turn?.echoGuard !== false && this.echoGuard.check(content).echo) return;
			if (detectEcho(content, this.echoGuard.spoken, { minLength: 2 }).echo) return;
		}
		const hit = findWake(content, { ...this.wakeOptions(), inline: false });
		const fragment = (hit.hit ? hit.rest : content).trim();
		if (!directCue) {
			const worthy = isBargeWorthy(fragment, this.echoGuard.spoken, {
				minChars: bargeMinChars(this.config),
			});
			if (!worthy.worthy) return;
		}
		// 段内探针不因单字「停」抢停播报（避免环境音半截被误判成单字），等整段收尾再确认。
		if (fragment.length < 2) return;
		this.commitBargeInterrupt(fragment, { from: "asr-peek", pushToTurnGate: false, meta });
	}

	async handleFinal(text, meta = null) {
		const rawContent = String(text ?? "").trim();
		if (rawContent === "") return;
		const status = this.machine.get();

		// 若播报期/刚打断或播报刚结束的窗口内，片段头部/尾部混入了 TTS 回声，先精准剥离回声边沿；
		// 若剥离后无有效用户正文（如「庭亭举头望明月」「我活儿是干不完的」），直接按回声丢弃，避免误打断或误入队。
		let content = rawContent;
		const asideBarge = status === STATES.ACTIVE && this.asideSpeaking === true && this.asideInterruptible === true;
		const inBargeSpeaking = status === STATES.SPEAKING || asideBarge;
		// 独立的明确叫停词（如「停一下」「别说了」）：即便播报文案里碰巧提到了「停一下」
		// （例如使用帮助「播报时说停一下可以随时打断」），播报期也绝不能被当成回声吞掉。
		const directStopCue =
			inBargeSpeaking &&
			this.bargeEnabled() &&
			Date.now() >= this.bargeArmUntil &&
			bargeCueKind(rawContent) === "cue";
		const recentBarge = status === STATES.ACTIVE && !asideBarge && this.lastBargeAt > 0 && Date.now() - this.lastBargeAt < 5000;
		const awaitingShortReply =
			this.pendingWorkOrder !== null ||
			this.pendingAppend !== null ||
			this.pendingTaskConfirm !== null ||
			this.questions?.current !== null;
		const inTailStripWindow =
			inBargeSpeaking ||
			recentBarge ||
			(!awaitingShortReply && status === STATES.ACTIVE && this.aec.inPostSpeechWindow(3500));
		if (this.config.turn?.echoGuard !== false && inTailStripWindow && !directStopCue) {
			const mixed = stripMixedEcho(rawContent, this.echoGuard.spoken, {
				strictTail: recentBarge || inBargeSpeaking,
				keepShort: (t) => isBargeCue(t),
			});
			if (mixed.stripped) {
				if (mixed.text === "") {
					warn("丢弃混入尾音的回声", rawContent);
					if (inBargeSpeaking) {
						this.recordBargeRejected("speaking", rawContent, { reason: "echo-ish", chars: rawContent.length, ratio: 1 });
					}
					this.patch({ partial: "" });
					if (
						status === STATES.ACTIVE &&
						!asideBarge &&
						this.pendingPeekBarge !== null &&
						Date.now() - this.pendingPeekBarge.at < 4500 &&
						!this.turnGate.pending
					) {
						const rescued = this.pendingPeekBarge.text;
						this.pendingPeekBarge = null;
						this.pushFragment(rescued, meta);
					}
					return;
				}
				// 播报态只在剥离后的正文确实够格打断时才采用剥离结果；
				// 若剥离后剩的仍是短回声碎片（如「查寻任务状态正」剩「状态正」），保留原串交给 isBargeWorthy 判 echo-ish。
				if (!inBargeSpeaking || isBargeWorthy(mixed.text, this.echoGuard.spoken, { minChars: bargeMinChars(this.config) }).worthy) {
					content = mixed.text;
				}
			}
		}

		// ── 回声抑制 ──────────────────────────────────────────────────────
		//
		// 助手自己刚念的话被麦克风录回来，绝不能当成用户指令 —— 那是
		// "自说自话"闭环的声学入口。放在状态分支**之前**：任何状态下
		// 识别到的回声都该丢掉（播报余响可能在状态已切走之后才送达）。
		if (this.config.turn?.echoGuard !== false && !directStopCue) {
			const postSpeech =
				!awaitingShortReply &&
				!inBargeSpeaking &&
				status !== STATES.THINKING &&
				(this.aec.inPostSpeechWindow(3500) || recentBarge);
			let echo = this.echoGuard.check(content, {
				fuzzy: !awaitingShortReply && !inBargeSpeaking && status !== STATES.THINKING,
			});
			// 播报刚结束或刚打断的 3.5s 窗口内，收紧到 2 字比对，堵住 SAPI5 早发 onend / cancel 排空漏出的 2–3 字尾音。
			// 若正等用户对工单/追问/提问做简短确认（如「确认」「好的」），不启用 2 字尾音紧闸，避免把用户的「确认」当成「确认吗」的回声吞掉。
			if (!echo.echo && postSpeech) {
				const tailEcho = detectEcho(content, this.echoGuard.spoken, { minLength: 2, fuzzy: false });
				if (tailEcho.echo) echo = tailEcho;
			}
			if (echo.echo) {
				warn("丢弃识别到的回声", echo.matched);
				this.patch({ partial: "" });
				// 若整段因为混了过多回声被拦，但提前探针已可靠听到用户插话，用探针正文兜底入队。
				if (
					status === STATES.ACTIVE &&
					this.pendingPeekBarge !== null &&
					Date.now() - this.pendingPeekBarge.at < 4500 &&
					!this.turnGate.pending
				) {
					const rescued = this.pendingPeekBarge.text;
					this.pendingPeekBarge = null;
					this.pushFragment(rescued, meta);
				}
				return;
			}
		}

		if (status === STATES.STANDBY || status === STATES.SLEEPING) {
			// V2.4.2：休眠默认常听唤醒词（keepWakeWord），所以 sleeping 与
			// standby 走同一条判定。SLEEPING + WAKE → ACTIVE 在状态机里已有。
			//
			// 内置 ASR 没有实时中间结果，唤醒就落在**这一段最终结果**上：
			// VAD 短档（300ms 收尾 / 600 字节下限）保证「壹号」两个字不会
			// 被当作噪声碎片丢掉，也不必等 700ms 才收尾。
			const hit = findWake(content, this.wakeOptions());
			if (!hit.hit) return; // 待机/休眠时的日常说话不理会。
			this.chime("wake");
			this.machine.send(EVENTS.WAKE);
			// 唤醒词后面带的内容同样进轮次门槛：用户可能还要接着说。
			// 带了内容就**不出声应答** —— 用户已经说出来了，再念「我在，请说」
			// 只会挡在他自己的指令前面（应答期间关麦，下一段还会被吞掉）。
			if (hit.rest !== "") this.pushFragment(hit.rest, meta);
			else void this.wakeAck();
			return;
		}

		if (status === STATES.ACTIVE && !asideBarge) {
			this.armIdle();
			// 已唤醒状态只剥句首唤醒词前缀，避免「分析1号切片」「5月1号」句中数字编号被误截。
			const hit = findWake(content, { ...this.wakeOptions(), inline: false });
			const fragment = (hit.hit ? hit.rest : content).trim();
			if (fragment === "") {
				// 已唤醒时又单独喊了一次唤醒词：同样出声应答（V2.4.7）。
				void this.wakeAck();
				return;
			}
			// 刚刚由段内探针触发过打断，完整段收尾若只是纯叫停词（如「停一下」），
			// 不再送进 LLM（否则助手又会念一遍「已停止，请说」）。
			if (
				!this.turnGate.pending &&
				this.lastBargeAt > 0 &&
				Date.now() - this.lastBargeAt < 3500 &&
				bargeCueKind(fragment) === "cue"
			) {
				this.pendingPeekBarge = null;
				this.patch({ partial: "" });
				return;
			}
			this.pendingPeekBarge = null;
			this.pushFragment(fragment, meta);
			return;
		}

		// ── 思考期听到了话（V2.6 全双工）───────────────────────────────────
		//
		// 思考期开麦后有两种语义，由 `agent.steer` 决定（`turn.steerWhileThinking`
		// 只管"开不开麦"，这一层才决定"听到了怎么处置"）：
		//
		//   - `steer === true`（默认）→ **插话纠偏**：把话 steer 进正在跑的 turn，
		//     agent 在下一个 step 边界消费。**不**丢弃思考 —— 用户在给当前任务
		//     补要求（"记得带上 hg38"），杀掉重来反而更差。
		//   - `steer === false`      → **打断丢弃**：cancel 当前 turn、丢掉这一轮
		//     思考，把新话当作**全新一轮**重新提交（需求：思考打断就丢弃该思考）。
		//
		// 两种语义的分界线是"这句话是在补充当前任务，还是换了个话题" —— 机器
		// 判不准，所以交给配置。默认走 steer（更保守：不杀任务）。
		if (status === STATES.THINKING && this.thinkListeningEnabled() && Date.now() >= this.thinkArmUntil) {
			// 先剥句首唤醒词：思考期用户可能又喊了一次（"壹号，不对"）。
			const hit = findWake(content, { ...this.wakeOptions(), inline: false });
			const fragment = (hit.hit ? hit.rest : content).trim();
			if (fragment === "") return;

			// 思考期同样要挡回声：工单朗读、唤醒应答都可能在这时被录回来
			// （它们走 speakAside，不改变状态机，于是在 THINKING 态出声）。
			const thinkEcho = detectEcho(fragment, this.echoGuard.spoken, { minLength: 2, fuzzy: false });
			if (thinkEcho.echo) {
				warn("思考期丢弃回声", thinkEcho.matched);
				this.patch({ partial: "" });
				return;
			}
			// V2.7（需求：容易被环境打断）：回声闸只管"是不是自己刚说的"，
			// 环境里的旁人短促人声、噪声幻觉（「嗯。」「对。」）不是助手说的，
			// 躲得过回声比对，却能一路走到下面两个分支 —— 轻则喂进当前 turn
			// 污染思考，重则直接丢弃整轮。再加一道**资格**判据：太短、
			// 或与播报内容高度重叠（回音的变形体）一律不够格。
			// 判据在纯函数 `barge-policy.js` 里（可离线穷举，见其注释）。
			const thinkWorthy = isBargeWorthy(fragment, this.echoGuard.spoken, {
				minChars: bargeMinChars(this.config),
			});
			if (!thinkWorthy.worthy) {
				this.recordBargeRejected("thinking", fragment, thinkWorthy);
				this.patch({ partial: "" });
				return;
			}

			if (this.steerEnabled()) {
				this.patch({ partial: `插话：${fragment}` });
				const accepted = await this.session.steer(fragment);
				if (accepted) this.notice("已插话纠偏。", "info");
				return;
			}

			// 打断丢弃：与播报期抢话同一套动作（cancel → 换代 → 迁 ACTIVE → 攒新话），
			// 只是这里还多一步"丢掉这一轮思考"。
			this.bargeLog.push({ at: Date.now(), from: "thinking", text: fragment.slice(0, 60) });
			if (this.bargeLog.length > 12) this.bargeLog.shift();
			// 先**作废**再 cancel：作废是"这一轮不许再播报"这个事实，
			// 必须在 cancel 之前立下 —— cancel 会让状态迁移，等它回来再标记
			// 就晚了一步（那一轮的 `turn/end` 可能已在同一 tick 里排队）。
			// 没有这步，"丢弃该思考"只做到了"停"，没做到"丢"。
			this.discardCurrentTurn();
			await this.cancelTurn();
			// cancelTurn 已 cancel 播报 + 会话语义取消；它内部按状态发 ERROR
			// （`THINKING + ERROR → ACTIVE`）。这里显式再发一次 INTERRUPT 是
			// 幂等的（已在 ACTIVE 时不产生迁移），但**语义更准**：流水里能
			// 分清这是"用户打断"而不是"这轮出错了"。
			this.machine.send(EVENTS.INTERRUPT);
			this.pushFragment(fragment);
			this.notice("已停下，请讲。", "info");
			return;
		}
		if (
			inBargeSpeaking &&
			this.bargeEnabled() &&
			Date.now() >= this.bargeArmUntil
		) {
			if (!directStopCue) {
				const tightEcho = detectEcho(content, this.echoGuard.spoken, { minLength: 2, fuzzy: false });
				if (tightEcho.echo) {
					warn("播报期丢弃短回声", tightEcho.matched);
					this.patch({ partial: "" });
					return;
				}
			}
			if (!directStopCue) {
				const bargeHit = findWake(content, { ...this.wakeOptions(), inline: false });
				const bargeProbe = (bargeHit.hit ? bargeHit.rest : content).trim();
				const worthy = isBargeWorthy(bargeProbe, this.echoGuard.spoken, {
					minChars: bargeMinChars(this.config),
				});
				if (!worthy.worthy) {
					this.recordBargeRejected("speaking", content, worthy);
					this.patch({ partial: "" });
					return;
				}
			}
			const hit = findWake(content, { ...this.wakeOptions(), inline: false });
			const fragment = (hit.hit ? hit.rest : content).trim();
			if (fragment.length < 2 && !isBargeCue(fragment)) return;
			this.commitBargeInterrupt(fragment, { from: "asr", pushToTurnGate: true, meta });
			return;
		}
		// speaking 期间的非打断结果一律丢弃：那是上一代识别器的残留，
		// 处理它会造成重复提交。（sleeping 已在上面单独处理唤醒词。）
	}

	/**
	 * 思考期是否开麦听（`turn.steerWhileThinking`，V2.6 默认开）。
	 *
	 * 判据与 `listen-policy.js` 的 `steer` 入参**必须同源**：那边控制"引擎开不开"，
	 * 这边控制"听到了接到哪条分支"。两处写不一致就会出现最糟的组合 ——
	 * 麦开了、分支没接，于是思考期听到的话被静默丢弃（用户以为助手聋了）。
	 *
	 * @returns 是否在思考期听。
	 */
	thinkListeningEnabled() {
		return this.config.turn?.steerWhileThinking === true;
	}

	/**
	 * 思考期听到的话走哪种语义（`agent.steer`，默认 true）。
	 *
	 * `true` = 插话注入当前 turn（不丢弃）；`false` = 打断并丢弃思考、重新提交。
	 * 与 `lib/config.js` 的 `agent.steer`、`routing` 的 steer 下发同源。
	 *
	 * @returns 是否走插话纠偏。
	 */
	steerEnabled() {
		return this.config.agent?.steer !== false;
	}

	/** 当前会话 id（断点按它分桶，切会话不串台）。 */
	threadScope() {
		return this.session?.sessionId ?? this.config.agent?.sessionId ?? "default";
	}

	/**
	 * 记下播报已经**开始念**的分句。
	 * @param chunk - 分句文本。
	 * @param index - 从 0 起的分句序号。
	 */
	recordSpokenChunk(chunk, index) {
		const text = String(chunk ?? "");
		const at = Date.now();
		if (!Number.isFinite(index) || index === 0 || this.spokenChunks.length === 0) {
			this.spokenChunks = [{ text, index: 0, at }];
			return;
		}
		if (index < this.spokenChunks.length) return; // 重复回调，幂等。
		this.spokenChunks.push({ text, index, at });
	}

	/**
	 * 抓一份话头快照（只在确有已念内容时写盘）。
	 * @param userText - 打断用户的话（仅用于诊断，不进快照正文）。
	 * @returns 是否写入成功。
	 */
	captureThread(userText = "") {
		const spokenText = this.spokenChunks.map((row) => row.text).join("");
		const ok = this.threadMemory.capture({
			sessionId: this.threadScope(),
			answer: this.currentSpeechFullText,
			spokenText,
			cutText: this.spokenChunks.at(-1)?.text ?? "",
			cutChunkIndex: this.spokenChunks.at(-1)?.index ?? -1,
			at: Date.now(),
		});
		if (ok) {
			log(`话头已存（${spokenText.length} 字，打断句：${String(userText).slice(0, 12)}）`);
		}
		return ok;
	}

	/**
	 * 取并消费续话提示：只有"继续/接着说"这类短句才吃断点。
	 * @param text - 用户这一轮发言。
	 * @returns 提示文本；没有断点或不是续话意图时返回空串。
	 */
	takeResumeHint(text) {
		if (!isResumeIntent(text)) return "";
		const thread = this.threadMemory.consume(this.threadScope());
		if (thread === null) return "";
		this.patch({ resumeHint: makeResumeHint(thread, text) });
		return this.snapshot.resumeHint;
	}

	/**
	 * 把一个识别片段攒进本轮发言（不提交）。
	 *
	 * 重复片段会被门槛丢掉（引擎 `onend` 重启时可能把同一句再送一遍）。
	 * @param fragment - 片段文本。
	 */
	/** 用户此刻是否仍在开口或还有语音段在途识别（TurnGate 顺延提交判据，防只听半句话就抢答）。 */
	isUserStillSpeaking() {
		if (this.machine.get() !== STATES.ACTIVE) return false;
		const engine = this.engine;
		if (!engine) return false;
		return engine.inSpeech === true || (engine.loudFrames ?? 0) > 0 || (engine.pendingCount ?? 0) > 0;
	}

	/**
	 * 判断当前已攒文本是否像「未说完的半句话」（如「分析专家。」「帮我…」「然后…」）：
	 * 命中的短小/悬空片段多给 450ms 停顿宽限，避免句中换气或想词被截成半句；
	 * 已知的完整短回复（闲聊、工单确认/取消、叫停/续话词、问句）不加宽限，保持秒回。
	 */
	isLikelyIncompleteFragment(text) {
		const raw = String(text ?? "").trim();
		if (raw === "") return false;
		if (/[?？]$/.test(raw)) return false;
		if (classifySmallTalk(raw) !== null) return false;
		if (classifyOrderReply(raw).action !== "unclear") return false;
		if (isBargeCue(raw) || isResumeIntent(raw)) return false;
		const norm = raw.replace(/[\s\p{P}\p{S}]/gu, "");
		if (norm.length === 0) return false;
		if (/(?:然后|但是|不过|而且|并且|所以|如果|因为|关于|就是|那个|帮我|麻烦|请你|让他|让她|叫|让|把|给|想|准备|打算|比如|或者|还有)$/.test(norm)) {
			return true;
		}
		return norm.length <= 5;
	}

	/** 当前是否处于等待用户语音确认的状态（工单 / 追加 / 结果确认）。 */
	isAwaitingConfirm() {
		if (this.pendingWorkOrder !== null && this.pendingWorkOrder !== undefined && this.pendingWorkOrder.state === "pending") {
			return true;
		}
		if (this.pendingAppend !== null && this.pendingAppend !== undefined) return true;
		if (this.pendingTaskConfirm !== null && this.pendingTaskConfirm !== undefined) return true;
		return false;
	}

	/**
	 * 同步确认期的短句快速 VAD 档位：
	 * 等待用户说「确认 / 好的 / 取消」时切到低门限短尾音档（50ms 起音、300ms 收尾），
	 * 解决确认时反应迟钝、需要大声或重复说的问题；确认结束后自动切回常规整句档。
	 */
	syncConfirmVadMode() {
		if (typeof this.engine?.setWakeMode !== "function") return;
		const status = this.machine.get();
		if (status === STATES.ACTIVE) {
			this.engine.setWakeMode(this.isAwaitingConfirm());
		}
	}

	pushFragment(fragment, meta = null) {
		// 用户已经说出来了：把还没念完的唤醒应答掐掉。
		// 应答只有几秒，但它**和用户的指令在抢同一段时间** ——
		// 不掐的话，「壹号」之后紧接的那半句会在应答的尾音里被掩盖。
		if (this.wakeAckSpeaking) {
			this.wakeAckSpeaking = false;
			this.speaker.cancel();
		}
		// V2.4.8：工单朗读同理，而且更紧要 —— 用户听到一半就明白了会直接
		// 抢答「确认」，若不掐，那句抢答会和朗读尾音叠在一起。
		if (this.asideSpeaking) {
			this.asideSpeaking = false;
			this.asideInterruptible = false;
			this.engine.setBargeMode?.(false);
			this.speaker.cancel();
		}

		// 等待确认期间收到明确的确认/取消短词（如「确认」「好的」「算了」）：
		// 立刻提交，不再白等 TurnGate 的 500ms 静音倒计时。
		const awaitingConfirm = this.isAwaitingConfirm();
		const normFrag = String(fragment ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
		const instantConfirmHit =
			awaitingConfirm &&
			this.turnGate.text === "" &&
			normFrag !== "" &&
			(classifyOrderReply(fragment).action !== "unclear" ||
				(this.pendingTaskConfirm !== null &&
					/^(确认|好的?|可以|行|对|是的?|完成了?|满意|没问题|重做|重试|不满意|重新跑|改一版)$/.test(normFrag)));
		if (instantConfirmHit) {
			if (!this.turnGate.push(fragment, { elapsedSilenceMs: 0, extraDelayMs: 0 })) return;
			this.awaitingFirstUtterance = false;
			this.patch({ partial: "", pending: this.turnGate.text, pendingDueAt: this.turnGate.deadline });
			this.turnGate.flush("confirm");
			return;
		}

		// 仅补偿 ASR 推理耗时（且最多扣减 35% 静音阈值，绝不扣掉 VAD hangover 把 500ms 压成 80ms）；
		// 若当前片段明显像半句话（如「分析专家」或以连词/介词结尾），额外给 450ms 换气想词宽限。
		const previewText = `${this.turnGate.text}${fragment}`.trim();
		const likelyIncomplete = this.stopSilenceMs < 1500 && this.isLikelyIncompleteFragment(previewText);
		let elapsedSilenceMs = 0;
		let extraDelayMs = 0;
		if (likelyIncomplete) {
			extraDelayMs = 450;
		} else if (meta?.endedAt && !this.isUserStillSpeaking()) {
			const asrDelay = Math.max(0, Date.now() - meta.endedAt);
			elapsedSilenceMs = Math.min(asrDelay, Math.floor(this.stopSilenceMs * 0.35));
		}
		if (!this.turnGate.push(fragment, { elapsedSilenceMs, extraDelayMs })) return;
		this.awaitingFirstUtterance = false;
		// 先 push 再 armIdle：`armIdle` 要按"本轮在攒"抬高下限，
		// 否则休眠静默会和静音提交撞在同一刻，睡着就把整轮丢了。
		this.armIdle();
		// `partial` 必须清空：引擎的 `onPartial` 给的是"已确认最终文本 +
		// 当前中间结果"的**累计**串，片段入队后那部分已经进了 `pending`，
		// 不清的话界面会把同一句显示两遍（`pending` 一份、`partial` 一份）。
		this.patch({ partial: "", pending: this.turnGate.text, pendingDueAt: this.turnGate.deadline });
	}

	/**
	 * 轮次门槛到点：真正把整轮发言提交进会话。
	 * @param payload - `{ text, reason }`；`reason` 为 `silence` / `cap` / `manual`。
	 */
	async handleTurnCommit(payload) {
		const text = String(payload?.text ?? "").trim();
		this.patch({ pending: "", pendingDueAt: null });
		if (text === "") return;
		// 状态已不是"正在听"（用户打断了、休眠了、或这轮已被提交）就别再发了。
		if (this.machine.get() !== STATES.ACTIVE) return;
		// V2.6 阶段 1：续话意图优先于其它闸。快照消费一次就没了，
		// 同一句"继续"不会在下一轮反复注入旧上下文。放在工单/结果确认之前，
		// 因为用户说"继续"时指的就是助手刚被打断的那句话。
		const resumeHint = this.takeResumeHint(text);
		if (resumeHint !== "") {
			await this.runCommand(text, { resumeHint });
			return;
		}
		if (payload?.reason !== "silence") {
			log(`本轮提交（${payload?.reason}，${text.length} 字）`);
		}
		// 需求变更：**点名任务**（"任务 7 怎么样了" / "给任务 7 追加：换成 hg38"）
		// 排在**最前面**判定，理由与顺序有关：
		//
		// ## 为什么比工单闸还靠前
		//
		// 工单闸等着的是"这句是不是确认"（对助手刚念的工单表态），而点名的
		// 那句话里**明确带着任务编号** —— 它自己就表达了意图，不依赖上下文。
		// 若排在工单闸之后，用户说"任务 7 追加：换成 hg38"会被工单闸先拿去
		// 当"对工单的回答"（它里面可能有"换"字，而工单闸的取消词表收着
		// 改主意类说法）→ 工单被作废，而追加的意图丢了。
		//
		// ## 为什么排在结果确认之前
		//
		// 同理但更直接：结果确认的追问回的是"可以了/重做"，而点名句自带编号。
		// 用户说"任务 7 呢"时若被确认闸拦走，会消费掉这一轮却没答他的问题。
		//
		// 三种去向（判据在宿主 `parseTaskRef`）：
		//   - `none`   → 不是点名，**继续往下走**（很可能是普通指令）；
		//   - `query`  → 念 `speech`，这一轮被消费（用户就是想听进度）；
		//   - `append` → 念核对句，挂起等用户点头（不在这里写库/重派）。
		if (await this.tryResolveTaskRef(text)) return;
		// 需求变更：上一轮点名追加、还等着用户点头时，这一轮先当成对那句
		// **核对句**的回答去判（确认 / 取消 / 未明确）。
		//
		// 排在点名判定之后：用户可能等不及就直接说"确认"（不带编号），
		// 那也要能对上；但若他改口又说了一遍带编号的话，点名判定优先
		// —— 那句自带的新意图比"对旧核对的回答"更明确。
		if (await this.tryResolveAppendConfirm(text)) return;
		// V2.4.8：有工单在等确认时，这一轮发言**先当成对工单的回答**去判
		// （确认 / 取消 / 未明确）。放在最前面是因为工单朗读是助手刚刚说的
		// **最后一句话**，用户接下来的话默认就是在回它。
		//
		// 三种结果的去向（判据全在 `work-order.js` 里，三条入口共用）：
		//   - `confirm` → 派单，这一轮被消费；
		//   - `cancel`  → 作废 + 出声回执，这一轮被消费；
		//   - `unclear` → **当作新指令**：作废旧工单，让这句话继续走正常链路
		//     （用户裁定"没听清就是改主意了"，这样用户想改口最顺手）。
		if (await this.tryResolveWorkOrder(text)) return;
		// V2.5 需求 3：正等结果确认时，这一轮**先当成对那句追问的回答**去判。
		//
		// 为什么排在工单之后、提问之前：工单闸更紧（20 秒窗口、且它拦着
		// "派不派"这个不可逆动作），而结果确认的追问**是助手刚刚说的最后
		// 一句话**，紧接着的回答默认就是在回它 —— 比可能已经挂了几分钟的
		// 提问更"新鲜"。
		//
		// 与工单闸的关键差别：这里 `unclear` **返回 `false`**，让这句话继续
		// 走正常链路（用户可能压根是在问别的事）。判据与取向见
		// `tryResolveTaskConfirm` 的注释。
		if (await this.tryResolveTaskConfirm(text)) return;
		// 有未答问题时，这一轮发言**先当成回答**去匹配。
		//
		// 放在这里而不是 `handleFinal`：回答也是一个"整轮发言"，同样要
		// 等用户说完（静音满阈值）再匹配 —— 否则用户刚说"第一个"就会被
		// 立刻当成答案提交，而他其实还要补充"不是，我是说第三个"。
		//
		// 匹配不上时会返回 `false` 并继续走指令路径（见 `tryAnswerQuestion`
		// 的注释：宁可当新指令，也不能猜一个选项替用户答）。
		if (await this.tryAnswerQuestion(text)) return;
		// 需求：缩短思考时间 —— 常用闲聊/基础控制在**本地**接住，不走
		// `/polish` + `/route` 两次 LLM 往返（实测 0.5s + 1–1.5s，冷启动约 6s）。
		//
		// 为什么排在**所有**上下文判据之后：前面那几个回答的是"用户在回助手
		// 刚说过的话"（工单确认、结果确认、提问作答），语境比"通用闲聊"强
		// 得多。放在它们之前，一句「好的」会被当成打招呼回掉，工单**永远等
		// 不到确认** —— 所以词表也刻意不收工单闸的词表词（见 small-talk.js）。
		if (await this.trySmallTalk(text)) return;
		await this.runCommand(text);
	}

	/**
	 * 本地规则库：常用闲聊与基础控制的**免 LLM** 应答（V2.7）。
	 *
	 * ## 为什么必须"整串命中"
	 *
	 * 判据在纯函数 `small-talk.js` 里（可离线穷举词表，不必起浏览器）。
	 * 这里只负责**执行**动作：
	 *   - `reply` → `speakAside()` 出声回一句，**不动状态机**（与唤醒应答、
	 *     工单朗读同一条取舍：进 `SPEAKING` 会关麦，把用户紧接着的话吞掉）；
	 *   - `stop`  → 先掐掉正在念的播报，再出声确认（不掐的话用户听见的是
	 *     旧的播报尾音，不知道"停止"生效了没有）；
	 *   - `sleep` → 回一句后进休眠（用户明确表示不用了，不该再占着麦克风）。
	 *
	 * ## 界面上也要留痕
	 *
	 * `speakAside()` 内部已经 `notice()` + `pushHistory()`，用户回头看面板
	 * 能看到这句回复与它的来源，不会以为是"模型答的"。
	 *
	 * @param text - 整轮发言原文。
	 * @returns 是否已被规则库消费（`true` 时调用方不得再走普通指令链路）。
	 */
	async trySmallTalk(text) {
		if (this.smallTalkEnabled() !== true) return false;
		const hit = classifySmallTalk(text, {
			now: new Date(),
			lastAnswer: this.snapshot.answer,
			workers: this.config.routing?.workers ?? [],
			pendingDelegations: this.snapshot.pendingDelegations ?? 0,
			wakeWord: this.config.wake?.word,
		});
		if (hit === null) return false;

		this.smallTalkLog.push({ at: Date.now(), id: hit.id, matched: hit.matched, text: String(text).slice(0, 60) });
		if (this.smallTalkLog.length > 12) this.smallTalkLog.shift();

		// `stop`：先掐播报再回话。顺序不能反 —— 反了的话那句确认会跟旧播报
		// 叠在一起念，用户听到的是两句话混着说。
		if (hit.action === "stop") this.speaker.cancel();

		await this.speakAside(hit.reply, { interruptible: true });

		// `sleep`：念完再睡（`sleep()` 会 cancel 播报，先睡就等于没念）。
		// 判据用 `machine.get()` 现读：`speakAside()` 期间用户可能已经打断。
		if (hit.action === "sleep" && this.machine.get() === STATES.ACTIVE) this.sleep();
		return true;
	}

	/** 本地规则库开关（`smallTalk.enabled`，默认开）。 */
	smallTalkEnabled() {
		return this.config.smallTalk?.enabled !== false;
	}

	/**
	 * 手动提交当前这一轮（单击语音球）。
	 *
	 * 等满静音阈值是默认行为，但人总有"我说完了，快答"的时候，所以留这个逃生口。
	 * @returns 是否真的提交了（没有攒下内容时为 `false`）。
	 */
	submitTurn() {
		if (this.asideSpeaking) {
			this.asideSpeaking = false;
			this.asideInterruptible = false;
			this.engine.setBargeMode?.(false);
			this.speaker.cancel();
			this.notice("已停下，请讲。", "info");
			this.patch({ partial: "" });
			return true;
		}
		if (!this.turnGate.pending) return false;
		this.turnGate.flush("manual");
		return true;
	}

	/**
	 * 唤醒匹配参数。
	 *
	 * `fuzzy`（读音等价容错）**只在待机/休眠态开**：那两个状态等的就是
	 * 唤醒词，识别器把「壹号」写成「壹號」「易号」时也该唤醒；而 `active`
	 * 里调 `findWake` 是为了剥掉正文里可能带的前缀，此时若开 fuzzy，
	 * 会把「小缝纫机」这类正常中文当成唤醒词切掉 —— 那是帮倒忙。
	 */
	wakeOptions() {
		const status = this.machine.get();
		return {
			word: this.config.wake.word,
			aliases: this.config.wake.aliases,
			inline: this.config.wake.inlineCommand,
			fuzzy: status === STATES.STANDBY || status === STATES.SLEEPING,
		};
	}

	/**
	 * 唤醒应答（V2.4.7）：喊到唤醒词后**出声**回一句。
	 *
	 * ## 为什么以前只有界面文字
	 *
	 * 唤醒分支自 V1.0 起只调 `notice()`（界面提示）与 `chime()`（提示音），
	 * **从不走 `speaker.speak()`**。于是用户听到的只有一声"叮咚"，界面上写着
	 * 「我在，请说」—— 而语音场景里**界面文字等于没说**（用户不看屏幕）。
	 * 这不是回归，是一处能力缺失：能用耳朵确认"它听到了"才是语音助手的
	 * 基本反馈。修复就是把应答真正接到播报器上。
	 *
	 * ## 为什么不进 `SPEAKING`（本次最关键的取舍）
	 *
	 * 走 `SPEAKING` 会在应答期间关麦（"播报时关麦"那条约束），但唤醒应答
	 * 之后**紧接着**就该是用户的指令：内置 ASR 的唤醒短档只要求 300ms 静默
	 * 就收尾，所以「壹号，帮我打开…」很容易被切成两段，而第二段（用户的
	 * 真正指令）正好落在应答期间 —— 关麦就等于**把用户刚说的话吞掉**，
	 * 比"没有应答"严重得多。
	 *
	 * 所以这里保持麦克风开着，改由**两道既有防线**挡住自回声：
	 *   1. `echoGuard.remember(ack)`：文本级防线（应答 6 字，够得到 4 字下限）；
	 *   2. 麦克风采流本身带 `echoCancellation: true`（见 `engines/http.js`）。
	 * 若用户抢先说话，`pushFragment()` 会取消还没念完的应答（打断取向）。
	 *
	 * 与 `handleTurnEnd` 的播报同一条纪律：**记在前、念在后** —— 记晚了，
	 * 被录回来的那句就永远补不上（播报被打断时更是如此）。
	 */
	async wakeAck() {
		const raw = this.config.wake?.ackText;
		const ack = typeof raw === "string" && raw.trim() !== "" ? raw.trim() : WAKE_ACK_FALLBACK;
		// 界面提示始终保留：应答被关掉（`ackEnabled:false`）时它就是唯一反馈。
		this.notice(ack, "info");
		const record = (action, extra) => {
			this.wakeAckLog.push({ at: Date.now(), ack, action, ...(extra ?? {}) });
			if (this.wakeAckLog.length > 20) this.wakeAckLog.shift();
		};
		if (this.config.wake?.ackEnabled === false) {
			record("disabled");
			return;
		}
		// 用户已停用语音（应答是异步的，中间可能被停掉）就不该突然开口。
		if (this.machine.get() === STATES.OFF) {
			record("off");
			return;
		}
		const now = Date.now();
		// 同一句唤醒可能被判两次（VAD 把「壹号」切成两段、流式引擎的中间结果
		// 与最终结果各命中一次）。不去重就会听到**两遍**应答。
		if (now - this.lastWakeAckAt < WAKE_ACK_DEDUPE_MS) {
			record("deduped");
			return;
		}
		this.lastWakeAckAt = now;
		this.echoGuard.remember(ack);
		this.wakeAckSpeaking = true;
		try {
			await this.speaker.speak(ack);
			record("spoken");
		} catch (error) {
			// 播报器不可用（无 speechSynthesis、上游 TTS 挂掉）不该拖垮唤醒链路 ——
			// 界面提示与之前的提示音已经给过反馈。
			record("error", { message: error?.message ?? String(error) });
			warn("唤醒应答播报失败", error?.message ?? error);
		} finally {
			this.wakeAckSpeaking = false;
		}
	}

	/** 休眠时是否保持唤醒词监听（默认 true，见 config / wake-preference）。 */
	get keepWakeWord() {
		return this.config.sleep?.keepWakeWord !== false;
	}

	/**
	 * 设置面板开关：改「休眠常听唤醒词」并立刻生效。
	 *
	 * 立刻生效是必需的 —— 用户关掉时若正处休眠，麦克风应该**当场**关掉；
	 * 反之打开时当场开麦。只改配置不碰设备的话，要等下一次休眠才生效，
	 * 界面上看着像开关没反应。
	 *
	 * @param value - true/false。
	 * @returns 实际生效的值。
	 */
	setKeepWakeWord(value) {
		const next = writeWakePreference(value === true);
		this.config = { ...this.config, sleep: { ...this.config.sleep, keepWakeWord: next } };
		const status = this.machine.get();
		if (status === STATES.SLEEPING) {
			if (next) {
				this.engine.setWakeMode?.(true);
				if (!this.engine.wanted) this.engine.start();
			} else {
				this.engine.setWakeMode?.(false);
				this.engine.stop();
			}
		} else if (status === STATES.STANDBY) {
			this.engine.setWakeMode?.(true);
		}
		// 广播一次让面板的勾选状态跟着变（纯 config 变更不会触发重渲染）。
		this.patch({ keepWakeWordAt: Date.now() });
		return next;
	}

	/** 当前生效的静音提交阈值（毫秒）。 */
	get stopSilenceMs() {
		return this.turnGate?.silenceMs ?? this.baseSilenceMs ?? SILENCE_SUBMIT_MS;
	}

	/**
	 * 设置面板：改「停止时长」并立刻生效、刷新后保留。
	 *
	 * `null` / `"config"` 是「跟随配置」：回到宿主下发的 `turn.silenceMs`，
	 * 而不是回到某个写死的默认值 —— 否则用户改了 cordis.patch.yml 之后
	 * 点「跟随配置」反而会被客户端默认值顶掉。
	 *
	 * 若此刻已有待提交片段，`TurnGate.setSilenceMs()` 会从切换时刻重新
	 * 起算计时，避免改设置本身触发一次提交。
	 *
	 * @param value - 毫秒档位或「跟随配置」哨兵。
	 * @returns 实际生效的阈值（毫秒）。
	 */
	setStopSilence(value) {
		const next = writeSilencePreference(value);
		const effective = next ?? this.baseSilenceMs;
		this.stopSilencePreference = next;
		this.config = { ...this.config, turn: { ...this.config.turn, silenceMs: effective } };
		this.turnGate?.setSilenceMs(effective);
		// 广播一次让面板的下拉值跟着变（纯 config 变更不会触发重渲染）。
		this.patch({ stopDurationAt: Date.now() });
		return effective;
	}

	/**
	 * 执行一条指令：润色 → 写入会话。
	 * @param raw - 原始转录文本。
	 * @param options - `{ resumeHint }`：续话背景，只进润色上下文，不改用户原话。
	 */
	async runCommand(raw, options = {}) {
		const generation = this.generation;
		this.patch({ heard: raw, partial: raw, error: "" });

		// V1.7：专家管理命令在**润色前**用规则识别（润色会把结构化命令改写成
		// 自然语言，反而丢参数）。命中就执行并口头回报，不再走 LLM 路由。
		const command = parseExpertCommand(raw);
		if (command !== null) {
			await this.runExpertManagement(command, generation);
			return;
		}
		// V1.8：专家会话命令（列/开/切/关会话），同样在润色前用规则识别。
		const sessionCommand = parseSessionCommand(raw);
		if (sessionCommand !== null) {
			await this.runSessionManagement(sessionCommand, generation);
			return;
		}

		let text = raw;
		let via = "off";
		let task = raw;
		let workerId = "";
		let workerLabel = "";
		let routeVia = "";
		const canRoute =
			this.config.routing?.enabled === true &&
			Array.isArray(this.config.routing.workers) &&
			this.config.routing.workers.length > 0 &&
			!(this.session.mode === "switched" && this.session.routerPinned !== true);
		const resumeHint = typeof options.resumeHint === "string" ? options.resumeHint : "";

		if (this.config.polish.enabled && canRoute && this.routeFn === route) {
			// 合并润色 + 路由为一次 LLM 调用，节省整整一跳远程往返（实测省 0.5–2.0s）。
			try {
				const outcome = await polishAndRoute(raw, resumeHint);
				if (generation !== this.generation) return;
				if (typeof outcome?.polished === "string" && outcome.polished.trim() !== "") {
					text = outcome.polished.trim();
					via = typeof outcome.polishVia === "string" ? outcome.polishVia : "llm";
				}
				if (typeof outcome?.task === "string" && outcome.task.trim() !== "") {
					task = outcome.task.trim();
				} else {
					task = text;
				}
				const routedId = typeof outcome?.worker === "string" ? outcome.worker : "general";
				const worker =
					this.config.routing.workers.find((row) => row.id === routedId) ??
					this.config.routing.workers.find((row) => row.id === "general");
				routeVia = typeof outcome?.routeVia === "string" ? outcome.routeVia : typeof outcome?.via === "string" ? outcome.via : "llm";
				if (worker !== undefined) {
					workerId = worker.id;
					workerLabel = worker.label ?? "";
				}
			} catch (error) {
				warn("联合润色路由不可用，回落分步/原话", error);
				this.notice("润色路由服务异常，已按原话发送。", "warn");
				routeVia = "error";
			}
			this.patch({ heard: text, polishVia: via, routedWorker: "", routeVia });
		} else {
			if (this.config.polish.enabled) {
				try {
					const result = await polish(raw, resumeHint);
					if (generation !== this.generation) return;
					if (typeof result?.text === "string" && result.text.trim() !== "") {
						text = result.text.trim();
						via = typeof result.via === "string" ? result.via : "llm";
					}
				} catch (error) {
					// 润色失败不影响主链路：原话照发，但要让用户知道这次没润色。
					warn("润色不可用", error);
					this.notice("润色服务不可用，已按原话发送。", "warn");
				}
			}
			this.patch({ heard: text, polishVia: via });
			task = text;
			if (canRoute) {
				try {
					const outcome = await this.routeFn(text);
					if (generation !== this.generation) return;
					if (typeof outcome?.task === "string" && outcome.task.trim() !== "") task = outcome.task.trim();
					const routedId = typeof outcome?.worker === "string" ? outcome.worker : "general";
					const worker =
						this.config.routing.workers.find((row) => row.id === routedId) ??
						this.config.routing.workers.find((row) => row.id === "general");
					routeVia = typeof outcome.via === "string" ? outcome.via : "llm";
					if (worker !== undefined) {
						workerId = worker.id;
						workerLabel = worker.label ?? "";
					}
				} catch (error) {
					warn("意图路由不可用，按原目标发送", error);
					routeVia = "error";
				}
			}
			this.patch({ routedWorker: "", routeVia });
		}

		// V2.4.8 工单闸：**只对真专家**出工单等二次确认（用户裁定收窄）。
		// 通用（general）与无路由（语音助手自己处理）直接派单 —— 那两条路径
		// 没有"派错人"的风险，而专家派单不可挽回。判据在纯函数
		// `requiresWorkOrder()` 里，与"总开关"正交（见那里的注释）。
		if (requiresWorkOrder(workerId, this.config.confirm?.enabled !== false)) {
			await this.askWorkOrder({ task, workerId, workerLabel, routeVia, generation });
			return;
		}
		// 工单闸关着时保留旧行为（直接派单）。**不往流水里塞 `disabled`**：
		// 关闸后每次指令都记一条会把 20 条的有界流水刷满，反而盖掉真正要看的
		// 记录；"闸到底开没开"由 `__xfvDebug.workOrder().enabled` 直接回答。
		await this.dispatchTarget({ task, workerId, workerLabel, routeVia, generation });
	}

	/** 工单闸的**总开关**（与"目标是不是专家"正交，后者见 `requiresWorkOrder()`）。 */
	get orderGateEnabled() {
		return this.config.confirm?.enabled !== false;
	}

	/** 念完工单等确认的时限（毫秒）。 */
	get orderTimeoutMs() {
		const value = this.config.confirm?.timeoutMs;
		return Number.isFinite(value) && value > 0 ? value : 20000;
	}

	/**
	 * V2.4.8 工单闸：把识别结果念回成一张**工单**，等用户语音确认再派单。
	 *
	 * ## 为什么"念完才开始计时"
	 *
	 * `createdAt` 在朗读**返回之后**才落值。若在生成对象时就落值，一张
	 * 十秒长的工单会自己吃掉十秒确认窗口（念 10 秒 + 等 20 秒 = 实际只剩
	 * 10 秒可答）。而 `isOrderLive()` 对 `createdAt === null` 返回**有效**
	 * —— 用户完全可能听到一半就明白了，直接抢答，那一句要过 3 秒静音门槛
	 * 才提交，提交时文案可能还没念完。
	 *
	 * ## 为什么不进 `SPEAKING`
	 *
	 * 与 `wakeAck()` 同一条取舍（V2.4.7 已付过学费）：进播报态会关麦，
	 * 而工单念完之后**紧接着**就是用户那句「确认」—— 关麦等于把答案吞掉。
	 * 所以工单朗读走 `speakAside()`（不迁状态、不关麦），靠 `echoGuard`
	 * 挡住自回声（工单文案远超 4 字下限，能挡住）。
	 *
	 * @param options - `{ task, workerId, workerLabel, routeVia, generation }`。
	 */
	async askWorkOrder({ task, workerId, workerLabel, routeVia, generation }) {
		// 上一张还在等确认 → 用户改主意了，**静默**作废。出声会挡在用户
		// 自己新指令的前面，而且那句"旧工单作废"还可能被识别成指令的一部分。
		this.discardWorkOrder("superseded", "new-command");
		// 需求变更：追加挂起同理丢掉 —— 它也在等一句返回，而用户此刻说的是
		// 一件**新事**（新指令已走到派单前这一步）。留着它会让紧接着的那句
		// "确认"歧义：既像在答新工单、又像在答旧追加。
		this.dropPendingAppend("new-command");

		const speech = this.orderSpeech(task, workerLabel);
		const order = {
			id: `order-${(this.workOrderSeq += 1)}`,
			task,
			workerId,
			workerLabel,
			routeVia,
			speech,
			createdAt: null,
			timeoutMs: this.orderTimeoutMs,
			grace: 0,
			state: "pending",
		};
		this.pendingWorkOrder = order;
		this.patch({ pendingWorkOrder: this.workOrderView() });
		this.recordWorkOrder("asked", { id: order.id, task, workerId, workerLabel, speech });
		this.pushHistory("assistant", speech);
		// 先抬高休眠下限**再开口**。长工单念十几秒，而 `pushFragment` 那次
		// 武装的休眠计时是「静音阈值 + 5s」（默认约 8s）—— 不抬高的话，
		// 它会赶在朗读中途到点，把刚建好的工单当成"用户离开了"睡掉。
		// （此时 `createdAt` 还是 null，`armIdle` 按"现在 + 时限"算，只会更宽。）
		this.armIdle();

		await this.speakAside(speech);
		if (generation !== this.generation) return;
		// 念的过程中用户已经开口说了新指令 → 这张工单已被顶掉，别再起点。
		if (this.pendingWorkOrder !== order) return;
		order.createdAt = Date.now();
		this.armOrderTimer(order);
		this.armIdle();
		this.syncConfirmVadMode();
	}

	/** 按配置渲染工单朗读文案（同时用作界面文字，保证"看到的等于听到的"）。 */
	orderSpeech(task, workerLabel) {
		const cfg = this.config.confirm ?? {};
		return renderOrderSpeech({ task, workerLabel }, cfg.template, cfg.maxTaskChars);
	}

	/**
	 * 念一句**旁白**：工单、超时作废、取消回执。
	 *
	 * ## 为什么这段期间要**关麦**（与唤醒应答相反，是刻意的分歧）
	 *
	 * 唤醒应答（`wakeAck`）故意**不**关麦：它后面紧接的就是用户的指令，
	 * 关麦会把用户那半句吞掉。这三句旁白的场景完全不同 —— 用户的任务
	 * **早已提交**，接下来唯一该发生的事就是等他听完再回一句确认。
	 *
	 * 而这里不关麦有一个**灾难级**的失败方向：旁白自己就含"确认"「确认吗」
	 * 「先不派」这类词，而回声抑制的最短比对长度是 4 字（`MIN_ECHO_LENGTH`）
	 * —— 「确认吗」只有 3 字，**整段越不过闸门**，会被当成用户说的话
	 * 攒进本轮、3 秒后提交，于是助手**拿自己的问句确认了自己的工单**。
	 * 这不是猜测：旁白长度上限（`maxTaskChars` 60 + 固定句式）远超应答的
	 * 6 字，被切成短碎片的机会大得多。
	 *
	 * 代价显式接受：用户不能在朗读期间抢答。若他真抢答了，那句话会被丢掉，
	 * 但 20 秒确认窗口还在，再说一遍即可 —— 而"助手自我确认并派单"是不可
	 * 挽回的。两个错误的代价不对称，所以选关麦。
	 *
	 * ## 为什么不走 `SPEAKING` 状态
	 *
	 * 三个硬理由：① `onTransition(SPEAKING)` 会作废工单（麦克风都关了，
	 * 还等谁确认）；② 迁移会 `generation += 1`，而 `askWorkOrder` 正要靠
	 * 代号确认"念完之后这张工单还在不在"，一迁就自我作废；
	 * ③ 界面标签会来回闪「播报中」。所以这里做**局部**的引擎控制 ——
	 * 停麦、念、按既有的 `armEchoGuard()` 静默 700ms 后重开（复用
	 * 「播报完不立刻开麦」那条已验证的防线，含 `generation` 守卫）。
	 *
	 * @param text - 朗读文本。
	 */
	async speakAside(text, options = {}) {
		const content = String(text ?? "").trim();
		if (content === "") return;
		// 用户已停用语音就不该突然开口（旁白是异步的，中间可能被停掉）。
		if (this.machine.get() === STATES.OFF) return;
		this.notice(content, "info");
		// 记在前、念在后：记晚了，被自己录回来的那句就永远补不上。
		this.echoGuard.remember(content);
		const micWasOpen = this.machine.get() === STATES.ACTIVE;
		const wantInterruptible = options?.interruptible === true && micWasOpen && this.bargeEnabled();
		// 可打断模式（规则库回复、SQLite 任务列表播报、派单回执等）：
		// 保持麦克风开启并切入播报期插话档（与常规 SPEAKING 同级防回声 + 随时可语音打断）。
		const canLiveBarge = wantInterruptible && this.engine?.wanted === true;
		// 不可打断模式（工单/追加的「确认吗」短问句，防自我确认）：
		// 直采 PCM 引擎采用热静音不拆流；旧引擎则停麦 + armEchoGuard。
		const canSoftMute =
			!canLiveBarge &&
			micWasOpen &&
			this.engine?.wanted === true &&
			typeof this.engine?.setSoftMuted === "function" &&
			typeof this.engine?.reset === "function";

		if (canLiveBarge) {
			this.engine.reset?.();
			this.engine.setSoftMuted?.(false);
			this.engine.setWakeMode?.(false);
			this.engine.setBargeMode?.(true);
			this.bargeArmUntil = Date.now() + 260;
		} else if (canSoftMute) {
			this.engine.reset();
			this.engine.setSoftMuted(true);
		} else if (micWasOpen) {
			this.engine.stop();
		}
		this.asideSpeaking = true;
		this.asideInterruptible = canLiveBarge;
		let speakRes = null;
		try {
			speakRes = await this.speaker.speak(content);
		} catch (error) {
			warn("旁白播报失败", error?.message ?? error);
		} finally {
			const wasInterrupted = !this.asideSpeaking;
			this.asideSpeaking = false;
			this.asideInterruptible = false;
			if (canLiveBarge) {
				this.engine.setBargeMode?.(false);
				if (!wasInterrupted) {
					const exactWebAudio = speakRes?.reason === "local-wav" || speakRes?.reason === "http";
					const guardMs = exactWebAudio ? 120 : 350;
					this.engine.clearPreRoll?.();
					if (typeof this.engine.muteFor === "function") this.engine.muteFor(guardMs);
				}
				this.syncConfirmVadMode();
			} else if (canSoftMute) {
				// WebAudio 精确播完仅留 120ms 房间余响，SAPI5 退路留 450ms；立即切确认短句快档。
				const exactWebAudio = speakRes?.reason === "local-wav" || speakRes?.reason === "http";
				const guardMs = exactWebAudio ? 120 : 450;
				this.engine.reset();
				this.engine.setSoftMuted(false);
				this.engine.muteFor?.(guardMs);
				this.syncConfirmVadMode();
				clearTimeout(this.echoTimer);
				const generation = this.generation;
				this.echoTimer = setTimeout(() => {
					this.echoTimer = null;
					if (this.disposed || generation !== this.generation) return;
					this.engine.muteFor?.(0);
					this.syncConfirmVadMode();
				}, guardMs);
			} else if (micWasOpen) {
				this.armEchoGuard();
			}
		}
	}

	/**
	 * 武装工单超时（`remaining` 按 `createdAt` 现算，不要直接用 `timeoutMs`
	 * —— 宽限过一次之后剩余时间只剩宽限量，拿总时长去等会白等 20 秒）。
	 *
	 * @param order - 工单对象。
	 */
	armOrderTimer(order) {
		clearTimeout(this.orderTimer);
		const deadline = (order.createdAt ?? Date.now()) + order.timeoutMs;
		const remaining = Math.max(1000, deadline - Date.now());
		this.orderTimer = setTimeout(() => {
			this.orderTimer = null;
			if (this.pendingWorkOrder !== order || order.state !== "pending") return;
			// 用户此刻**正在说话**（还有攒着没提交的片段）→ 他就是在回答这张
			// 工单，只是慢半步。宽限一次：否则"第 19 秒开口、第 22 秒提交"
			// 会被判超时，而那句「确认」随后还会被当成新指令派出去 —— 最坏结果。
			if (this.turnGate.pending && order.grace < 1) {
				order.grace += 1;
				order.timeoutMs += this.stopSilenceMs + 1000;
				this.patch({ pendingWorkOrder: this.workOrderView() });
				this.armOrderTimer(order);
				this.armIdle();
				return;
			}
			this.expireWorkOrder(order);
		}, remaining);
	}

	/**
	 * V2.4.8：这一轮是不是对**待确认工单**的回答。
	 *
	 * 判据集中在 `work-order.js` 的纯函数里（三条入口共用），这里只做路由：
	 *   - `confirm` → 派单；`cancel` → 作废并回一句；`unclear` → **当作新指令**
	 *     （用户裁定），作废旧工单后让这句话继续走正常链路。
	 *
	 * @param text - 整轮发言文本。
	 * @returns 是否已被这一轮消费（`true` 时调用方不得再当指令处理）。
	 */
	async tryResolveWorkOrder(text) {
		const order = this.pendingWorkOrder;
		if (order === null || order === undefined || order.state !== "pending") return false;
		if (!isOrderLive(order, Date.now())) {
			// 计时器本该已经作废它；走到这里是被别的事挤掉了（主线程忙）。
			// 补一次作废，别让僵尸工单继续拦后面的指令。
			this.expireWorkOrder(order);
			return false;
		}
		const verdict = classifyOrderReply(text);
		if (verdict.action === "confirm") {
			await this.confirmWorkOrder(order);
			return true;
		}
		if (verdict.action === "cancel") {
			this.cancelWorkOrder(order);
			return true;
		}
		this.discardWorkOrder("superseded", `unclear:${verdict.matched || "none"}`);
		return false;
	}

	/**
	 * 需求变更：有**追加在等确认**时，这一轮先当成对它的回答去判。
	 *
	 * ## 判据复用 `classifyOrderReply`（而不是新写一套）
	 *
	 * 用户的回答形态与工单闸**完全同类**（"确认/可以/行" vs "算了/取消" vs
	 * 别的）。再写一份词表必然漂移，而漂移的后果在这里尤其重：用户说了
	 * "确认"而两份词表一处认一处不认，就会出现"客户端认为已确认、宿主没
	 * 收到"这种两边对不上的状态。
	 *
	 * ## 三种去向，与工单闸**刻意不同的一处**
	 *
	 * | 判定 | 工单闸 | 追加（这里） |
	 * |---|---|---|
	 * | `confirm` | 派单，消费 | 提交追加（同 id 改正文并重跑），消费 |
	 * | `cancel` | 作废 + 出声，消费 | 作废 + 出声，消费 |
	 * | `unclear` | 作废 + **继续当新指令** | 同上（用户改主意最顺手） |
	 *
	 * `unclear` 的处理两边一致：作废并让这句话继续走正常链路 —— 用户可能
	 * 压根在说别的事，把"没听懂"当成"确认"是不可逆的错误。
	 *
	 * @param text - 整轮发言原文。
	 * @returns 是否已被这一轮消费。
	 */
	async tryResolveAppendConfirm(text) {
		const pending = this.pendingAppend;
		if (pending === null || pending === undefined) return false;
		// 计时器可能被别的事挤掉了：补一次作废，别让僵尸挂起拦后面的指令。
		if (Date.now() > (pending.createdAt ?? 0) + pending.windowMs) {
			this.expirePendingAppend(pending);
			return false;
		}
		const verdict = classifyOrderReply(text);
		if (verdict.action === "confirm") {
			await this.submitPendingAppend(pending);
			return true;
		}
		if (verdict.action === "cancel") {
			this.dropPendingAppend("cancelled");
			void this.speakAside("好，那就不改了。");
			return true;
		}
		this.dropPendingAppend(`unclear:${verdict.matched || "none"}`);
		return false;
	}

	/**
	 * 用户点头 → **真的提交追加**（同 id 改正文并重跑）。
	 *
	 * ## 为什么念的话术必须用宿主回的那句
	 *
	 * 与结果确认同一条纪律：**库里的状态与用户听到的话必须对得上**。
	 * 客户端自己拼一句"好，改了"，而宿主那边可能因为"任务已完成"拒绝了 ——
	 * 用户听到的是"改了"，台账里什么都没变。所以只念宿主回的 `speech`。
	 *
	 * ## 失败要如实说
	 *
	 * 追加提交失败（库里没这条、终态拒绝、重派没出去）时**不能沉默**：
	 * 用户说过要求、也听到了自己的核对句被复述（那意味着"这单成立了"），
	 * 此时静默 = 他以为改好了，而专家还在按老正文跑。
	 *
	 * @param pending - `pendingAppend` 对象。
	 */
	async submitPendingAppend(pending) {
		clearTimeout(this.appendTimer);
		this.appendTimer = null;
		this.pendingAppend = null;
		this.patch({ pendingAppend: null });
		let payload;
		try {
			payload = await this.taskAppendFn(pending.id, pending.addition);
		} catch (error) {
			warn("追加提交失败", pending.id, error?.message ?? error);
			this.recordTaskRef("error", { short: pending.short, message: String(error?.message ?? error) });
			this.notice("这次追加没提交上去，请再说一次。", "warn");
			return;
		}
		if (this.disposed) return;
		this.recordTaskRef("submitted", { short: pending.short, ok: payload?.ok === true, error: payload?.error ?? "" });
		const speech = String(payload?.speech ?? "").trim();
		if (speech !== "") {
			this.pushHistory("assistant", speech);
			await this.speakAside(speech);
			return;
		}
		// 宿主没给话术（老宿主/异常）：如实回一句，别让用户悬着。
		if (payload?.ok !== true) this.notice("这次追加没提交上去，请再说一次。", "warn");
	}

	/** 用户确认 → 真的派单。 */
	async confirmWorkOrder(order) {
		clearTimeout(this.orderTimer);
		this.orderTimer = null;
		order.state = "confirmed";
		this.pendingWorkOrder = null;
		this.patch({ pendingWorkOrder: null });
		this.syncConfirmVadMode();
		this.recordWorkOrder("dispatched", { id: order.id, workerId: order.workerId, workerLabel: order.workerLabel, via: order.routeVia });
		// 工单撤了，休眠计时回到正常档（问工单时被抬高了）。
		this.armIdle();
		try {
			await this.dispatchTarget({
				task: order.task,
				workerId: order.workerId,
				workerLabel: order.workerLabel,
				routeVia: order.routeVia,
				generation: this.generation,
			});
		} catch (error) {
			this.recordWorkOrder("error", { id: order.id, message: String(error?.message ?? error) });
			warn("工单派单失败", error?.message ?? error);
			void this.speakAside("这次派单没成功，请再说一次。");
		}
	}

	/** 用户明确取消 → 作废并回一句（回执必须出声，用户不看屏幕）。 */
	cancelWorkOrder(order) {
		clearTimeout(this.orderTimer);
		this.orderTimer = null;
		order.state = "cancelled";
		this.pendingWorkOrder = null;
		this.patch({ pendingWorkOrder: null });
		this.syncConfirmVadMode();
		this.recordWorkOrder("cancelled", { id: order.id, task: order.task });
		this.armIdle();
		void this.speakAside(ORDER_CANCELLED_TEXT);
	}

	/** 超时 → 作废并回一句（不吭声地丢掉一张工单，用户只会以为助手没听见）。 */
	expireWorkOrder(order) {
		clearTimeout(this.orderTimer);
		this.orderTimer = null;
		order.state = "expired";
		this.pendingWorkOrder = null;
		this.patch({ pendingWorkOrder: null });
		this.syncConfirmVadMode();
		this.recordWorkOrder("expired", { id: order.id, task: order.task, workerLabel: order.workerLabel });
		this.armIdle();
		void this.speakAside(ORDER_EXPIRED_TEXT);
	}

	/**
	 * 丢掉当前工单：`superseded`（被新指令顶掉 / 用户改主意）、
	 * `dropped`（状态迁走、麦克风要关、工单已无人可答）。
	 *
	 * 两者都**不出声** —— 这两类情形下用户要么正在说新话，要么已经离开。
	 *
	 * @param action - `superseded` | `dropped`。
	 * @param reason - 原因（`new-command` / `sleep` / `off` / `speaking` / …）。
	 */
	discardWorkOrder(action, reason) {
		const order = this.pendingWorkOrder;
		if (order === null || order === undefined) return;
		clearTimeout(this.orderTimer);
		this.orderTimer = null;
		order.state = action === "dropped" ? "dropped" : "superseded";
		this.pendingWorkOrder = null;
		this.patch({ pendingWorkOrder: null });
		this.syncConfirmVadMode();
		this.recordWorkOrder(action, { id: order.id, reason, task: order.task });
	}

	/** 工单的对外只读投影（快照与诊断面共用，避免两处形状漂移）。 */
	workOrderView() {
		const order = this.pendingWorkOrder;
		if (order === null || order === undefined) return null;
		return {
			id: order.id,
			task: order.task,
			workerId: order.workerId,
			workerLabel: order.workerLabel,
			speech: order.speech,
			createdAt: order.createdAt,
			timeoutMs: order.timeoutMs,
			deadline: (order.createdAt ?? Date.now()) + order.timeoutMs,
		};
	}

	/** 记一条工单流水（只读诊断线，有界 20 条）。 */
	recordWorkOrder(action, extra) {
		this.workOrderLog.push({ at: Date.now(), action, ...(extra ?? {}) });
		if (this.workOrderLog.length > 20) this.workOrderLog.shift();
	}

	/**
	 * 真正把任务发出去：专家走 `/delegate` 后台执行，其余写进（根）会话。
	 *
	 * 从 `runCommand()` 里抽出来的唯一理由是**工单闸**：确认之后要派的是
	 * "当时那张工单里记下的目标"，而不是"现在重新路由一遍"。重路由会让
	 * 用户确认的东西和实际派出去的东西不是一回事 —— 那这道闸就白设了。
	 *
	 * 降级链原样保留：委托失败 → 也进根 agent（用户最多损失"分错了人"，
	 * 不会损失指令本身）。
	 *
	 * @param options - `{ task, workerId, workerLabel, routeVia, generation }`。
	 */
	async dispatchTarget({ task, workerId, workerLabel, routeVia, generation }) {
		if (workerId !== "" && workerId !== "general") {
			// 真正的专家：提交给宿主后台执行，不切会话、不旁听中间过程。
			try {
				const result = await this.delegateFn(workerId, task);
				if (generation !== this.generation) return;
				if (result?.ok === true) {
					this.patch({
						routedWorker: workerLabel,
						routeVia,
						pendingDelegations: this.snapshot.pendingDelegations + 1,
						sessionTarget: this.session.describe(),
					});
					// 收到用户确认并成功派单后**必须出声回执**（并报出任务短码），
					// 避免静默提交导致用户以为没听见而反复说「确认」。
					const codePart = Number.isSafeInteger(result.short) && result.short > 0 ? `任务${result.short}，` : "";
					const ackSpeech =
						result.openedSession === true
							? `好的，已建立${codePart}${workerLabel}当时没有活跃会话，已新开会话交给它处理，完成后我会向您汇报。`
							: `好的，已建立${codePart}交给${workerLabel}处理，完成后我会向您汇报。`;
					this.pushHistory("assistant", ackSpeech);
					void this.speakAside(ackSpeech, { interruptible: true });
					// 立刻探一次（worker 可能几百毫秒就完成），并启动轮询。
					this.startReportPolling();
					this.pollReports();
					this.pollInteractions();
					return;
				}
				warn("委托被拒，指令改投根会话", workerId, result?.error);
				this.notice(`${workerLabel}暂时不可用，我先来处理。`, "warn");
			} catch (error) {
				warn("委托提交失败，指令改投根会话", error);
				this.notice("专家派单暂不可用，我先来处理。", "warn");
			}
			this.patch({ routedWorker: "", routeVia });
		} else if (workerId === "general") {
			// general = 根 agent「壹号」：**回家**（回常驻绑定），不 pin。
			if (this.session.usingPersistent() && this.session.mode !== "persistent") {
				await this.session.switchToPersistent();
			}
			this.patch({ routedWorker: "", routeVia, sessionTarget: this.session.describe() });
		} else {
			this.patch({ routedWorker: "", routeVia });
		}

		// 非委托路径：正常把任务写进（根）会话，等它的 turn/end 播报。
		this.machine.send(EVENTS.COMMAND);
		// 迁移会换代，所以要在 send 之后重新取一次代号再比较，
		// 否则 `accepted` 的失败处理会被自己刚触发的迁移判成"过期的回调"而跳过。
		const afterSend = this.generation;
		const accepted = await this.session.ask(task);
		if (afterSend !== this.generation) return;
		if (!accepted) {
			this.fail(new Error("prompt-rejected"));
		}
	}


	/**
	 * V1.7：执行一条专家管理命令（增 / 删 / 列）并口头回报。
	 *
	 * 与正常指令不同：管理命令不写会话、不派单，执行完直接说话。走完整的
	 * COMMAND → AGENT_MESSAGE → SPEAK_END 状态机，避免播完停在"思考中"。
	 *
	 * @param command - `parseExpertCommand()` 的结果。
	 * @param generation - 进入时的代号，用于检测期间被打断。
	 */
	async runExpertManagement(command, generation) {
		this.machine.send(EVENTS.COMMAND);
		let result;
		let speech;
		try {
			if (command.kind === "list") {
				const data = await listExperts();
				const names = (data?.workers ?? []).map((w) => w.label ?? w.id).join("、");
				result = { ok: data?.ok === true, ...data };
				speech = result.ok && names !== "" ? `现在的专家有：${names}。` : "现在没有可用专家。";
				if (Array.isArray(data?.workers)) this.refreshExperts(data.workers);
			} else if (command.kind === "add") {
				result = await addExpert(command.expert);
				speech = formatCommandSpeech(result, "add");
				if (result?.ok === true) {
					// 带上生成的 id，方便用户后续用名字删除。
					speech += `它的编号是 ${result.expert.id}。`;
					await this.syncExpertsAfterChange();
				}
			} else if (command.kind === "remove") {
				result = await removeExpert(command.id);
				speech = formatCommandSpeech(result, "remove");
				if (result?.ok === true) await this.syncExpertsAfterChange();
			}
		} catch (error) {
			warn("专家管理命令失败", error?.message ?? error);
			result = { ok: false, error: String(error?.message ?? error) };
			speech = formatCommandSpeech(result, command.kind);
		}
		if (generation !== this.generation) return;

		this.notice(speech, result?.ok === true ? "info" : "warn");
		this.patch({ lastReport: speech, answer: speech, routedWorker: "", routeVia: "expert-command" });
		this.pushHistory("assistant", speech);
		this.echoGuard.remember(speech);
		try {
			await this.speaker.speak(speech);
		} catch (error) {
			warn("管理命令播报失败", error?.message ?? error);
		}
		if (generation !== this.generation) return;
		this.machine.send(EVENTS.SPEAK_END);
		this.patch({ partial: "" });
	}

	/**
	 * V1.8：执行一条专家会话命令（列出 / 开 / 切 / 关会话）并口头回报。
	 *
	 * 与专家管理命令同一状态机：不写会话、不派单，直接说话。
	 *
	 * @param command - `parseSessionCommand()` 的结果。
	 * @param generation - 代号，检测期间被打断。
	 */
	async runSessionManagement(command, generation) {
		this.machine.send(EVENTS.COMMAND);
		let result;
		let speech;
		try {
			if (command.kind === "session-list") {
				const data = await listSessions();
				const sessions = data?.sessions ?? {};
				const parts = [];
				for (const [id, view] of Object.entries(sessions)) {
					const worker = (this.config.routing?.workers ?? []).find((w) => w.id === id);
					const label = worker?.label ?? id;
					// V2.4：逐条念出**会话名 + 状态**，不再只说序号 —— 用户要
					// 判断"哪个该激活"必须知道每个会话在干什么、现在什么状态。
					const list = (view.sessions ?? [])
						.map((s, i) => {
							const status = statusWord(s);
							const mark = s.active === true || s.status === "active" ? "（当前活跃）" : `（${status}）`;
							return `${i + 1}、${s.label ?? "未命名"}${mark}`;
						})
						.join("；");
					parts.push(`${label}：${list || "无"}`);
				}
				result = { ok: data?.ok === true, ...data };
				speech = parts.length > 0 ? `专家会话情况：${parts.join("；")}。` : "现在还没有会话。";
			} else {
				// 把中文 label 解析成专家 id。
				const worker = this.resolveExpertByIdOrLabel(command.expertLabel);
				if (!worker) {
					result = { ok: false, error: "worker-not-found" };
					speech = formatSessionSpeech(result, command.kind);
				} else {
					const id = worker.id;
					if (command.kind === "session-create") {
						result = await createSession(id);
						speech = formatSessionSpeech(result, "session-create");
					} else if (command.kind === "session-switch") {
						const data = await listSessions(id);
						const view = data?.sessions?.[id];
						const sessions = (view?.sessions ?? []).map((s) => s.sessionId);
						const target = this.pickSessionId(sessions, command.index, view?.activeSessionId);
						if (!target) {
							result = { ok: false, error: "session-not-found" };
							speech = formatSessionSpeech(result, "session-switch");
						} else {
							result = await switchSession(id, target);
							speech = result?.ok === true ? `已切换到${worker.label}的会话。` : formatSessionSpeech(result, "session-switch");
						}
					} else if (command.kind === "session-close") {
						const data = await listSessions(id);
						const view = data?.sessions?.[id];
						const sessions = (view?.sessions ?? []).map((s) => s.sessionId);
						const target = this.pickSessionId(sessions, command.index, view?.activeSessionId);
						if (!target) {
							result = { ok: false, error: "session-not-found" };
							speech = formatSessionSpeech(result, "session-close");
						} else {
							result = await closeSession(id, target);
							speech = result?.ok === true ? `已关闭${worker.label}的一个会话。` : formatSessionSpeech(result, "session-close");
						}
					} else if (command.kind === "session-status") {
						// V2.4 需求④：改状态走 setSessionStatus（宿主唯一写入口）。
						const data = await listSessions(id);
						const view = data?.sessions?.[id];
						const sessions = (view?.sessions ?? []).map((s) => s.sessionId);
						const target = this.pickSessionId(sessions, command.index, view?.activeSessionId);
						if (!target) {
							result = { ok: false, error: "session-not-found" };
							speech = formatSessionSpeech(result, "session-status");
						} else {
							result = await setSessionStatus(id, target, command.status);
							speech = result?.ok === true
								? (result.speech ?? `已改好${worker.label}的会话状态。`)
								: formatSessionSpeech(result, "session-status");
						}
					}
				}
			}
		} catch (error) {
			warn("会话命令失败", error?.message ?? error);
			result = { ok: false, error: String(error?.message ?? error) };
			speech = formatSessionSpeech(result, command.kind);
		}
		if (generation !== this.generation) return;

		this.notice(speech, result?.ok === true ? "info" : "warn");
		this.patch({ lastReport: speech, answer: speech, routedWorker: "", routeVia: "session-command" });
		this.pushHistory("assistant", speech);
		this.echoGuard.remember(speech);
		try {
			await this.speaker.speak(speech);
		} catch (error) {
			warn("会话命令播报失败", error?.message ?? error);
		}
		if (generation !== this.generation) return;
		this.machine.send(EVENTS.SPEAK_END);
		this.patch({ partial: "" });
	}

	/** 按 id 或展示名（含部分匹配）解析专家。 */
	resolveExpertByIdOrLabel(text) {
		const raw = String(text ?? "").trim().toLowerCase();
		if (raw === "") return null;
		const workers = this.config.routing?.workers ?? [];
		return workers.find((w) => w.id === raw || String(w.label ?? "").toLowerCase() === raw)
			?? workers.find((w) => String(w.label ?? "").toLowerCase().includes(raw) || w.id.includes(raw))
			?? null;
	}

	/** 按序号（1-based）挑会话 id；序号为 0 时用活跃会话。 */
	pickSessionId(sessionIds, index, activeId) {
		if (!Array.isArray(sessionIds) || sessionIds.length === 0) return "";
		if (Number.isInteger(index) && index > 0) return sessionIds[Math.min(index, sessionIds.length) - 1];
		return sessionIds.includes(activeId) ? activeId : sessionIds[sessionIds.length - 1];
	}

	/** 增删后重新拉清单，更新本地配置（卡通桌宠浮层据此增减）。 */
	async syncExpertsAfterChange() {
		try {
			const data = await listExperts();
			if (Array.isArray(data?.workers)) this.refreshExperts(data.workers);
		} catch (error) {
			warn("刷新专家清单失败", error?.message ?? error);
		}
	}

	/** 原地替换本地专家清单（保住配置对象引用）。 */
	refreshExperts(workers) {
		if (!Array.isArray(this.config.routing?.workers)) return;
		this.config.routing.workers.splice(0, this.config.routing.workers.length, ...workers);
	}

	/** ── 需求④ 统一互动流：按发生时间依次播报 ──────────────────────────
	 *
	 * ## 为什么是"一条流"而不是"各播各的"
	 *
	 * 三类需要用户介入的事来自不同通道：
	 *   - 权限审核 —— 宿主旁听会话事件的 `approval/asked`；
	 *   - 模型提问 —— 客户端自己旁听当前会话的 `tool/call`；
	 *   - 结果汇报 —— 委托中枢完成后入队。
	 *
	 * 各播各的话，两件几乎同时发生的事谁先出声取决于哪条通道先跑完，用户
	 * 听到的顺序是乱的。这里全部收进 `interactionQueue`（一个**按 `at` 排序**
	 * 的队列），由单一 drain 循环串行播报 —— 听到的顺序 = 发生的顺序。
	 *
	 * ## 游标为什么要 `"latest"` 起步
	 *
	 * 队列在宿主侧跨刷新存活。首帧从 0 拉会把上次会话（甚至几天前）的事
	 * 一次性全念出来。所以首帧只同步水位、不重放。
	 *
	 * ## 与 `/reports` 的关系（不重复播报）
	 *
	 * 宿主把汇报**同时**放进了 `/reports`（旧口径，冒烟脚本与既有调用仍在用）
	 * 与 `/interactions`（新口径）。本控制器只播报**后者**。开启统一流时
	 * 就不再单独轮询 `/reports`，否则同一条汇报会被念两遍。
	 * 统一流不可用时（老宿主）自动退回 `/reports` —— 降级链不断。
	 */

	/**
	 * 启动互动流轮询（幂等）。首次成功委托后调用（没有后台任务就无需轮询）。
	 *
	 * ## 起点：账本优先，`latest` 只是最后手段
	 *
	 * 早先的实现每次启动都把游标设成 `"latest"`（"只对齐水位、不重放历史"）。
	 * 那条策略挡得住"整批历史涌入"，但有两个洞 —— 也正是真机上"前面汇报过的
	 * 内容再打开又播一遍"的成因：
	 *
	 *   1. `latest` 对齐的是**服务端当前游标**，而它是 `max(Date.now(), …)`。
	 *      刷新发生在两次播报之间时，上次已播的条目会重新落进增量窗口；
	 *   2. 双通道：`/reports` 与 `/interactions` 是同一条汇报的两个端点，
	 *      首帧各拉一次，谁先到谁念（`interactionsAvailable` 要到第二轮才生效）。
	 *
	 * 现在改为：**有账本就从账本续**（水位 + 已播集合双重去重），
	 * 只有账本为空（首次使用、或用户清了存储）才退回 `latest` 对齐。
	 */
	startReportPolling() {
		if (this.disposed || this.reportTimer !== null) return;
		// 账本里有水位 → 从它续上（这就是"记住回答到哪个位置"）。
		if (this.interactionCursor === undefined) {
			const saved = this.ledger.cursor;
			this.interactionCursor = saved > 0 ? saved : "latest";
		}
		if (this.reportCursor === undefined) {
			const saved = this.ledger.cursor;
			this.reportCursor = saved > 0 ? saved : "latest";
		}
		const interval = Number.isFinite(this.config.interactions?.pollMs)
			? Math.max(500, this.config.interactions.pollMs)
			: Number.isFinite(this.config.routing?.reportPollMs)
				? Math.max(500, this.config.routing.reportPollMs)
				: 1500;
		this.reportTimer = setInterval(() => {
			this.pollReports();
			this.pollInteractions();
		}, interval);
		log(`互动流轮询已启动（间隔 ${interval}ms，水位 ${this.ledger.cursor > 0 ? this.ledger.cursor : "首次"}）`);
	}

	/** 停止互动流轮询。 */
	stopReportPolling() {
		if (this.reportTimer !== null) {
			clearInterval(this.reportTimer);
			this.reportTimer = null;
		}
	}

	/**
	 * 拉一次新汇报，入队后依次播报（**仅统一流不可用时走这条**）。
	 *
	 * ## 为什么"首帧 latest"不能省
	 *
	 * 常驻 agent / 汇报队列跨会话、跨刷新存活。若首帧从 0 开始拉，会把上次
	 * 会话（甚至几天前）的汇报一次性全念出来 —— 与会话事件的水位线同一类
	 * 事故。首帧只同步游标，之后才取增量。
	 */
	async pollReports() {
		if (this.disposed) return;
		// 统一互动流可用时由 pollInteractions 独占播报（避免同一条念两遍）。
		if (this.interactionsAvailable) return;
		try {
			const payload = await fetchReports(this.reportCursor);
			if (this.disposed) return;
			if (typeof payload?.cursor === "number") {
				if (this.cursorSeeded) this.ledger.advance(payload.cursor);
				else {
					this.ledger.seed(payload.cursor);
					this.cursorSeeded = true;
				}
				this.reportCursor = payload.cursor;
			}
			const incoming = Array.isArray(payload?.reports) ? payload.reports : [];
			if (incoming.length > 0) {
				// 服务端已按完成时间升序；客户端只做去重。
				//
				// 去重用**同一个账本**（`kind:"report"` + jobId）：这样降级通道
				// 与统一流共享一份"播过了"的记录 —— 即便两条通道同时活着、
				// 同一条汇报两边都拿到，也只会念一次（需求②的硬防线）。
				let queued = 0;
				for (const report of incoming) {
					const entry = {
						kind: "report",
						at: typeof report?.at === "number" ? report.at : undefined,
						key: String(report?.jobId ?? ""),
						label: String(report?.label ?? ""),
						speech: String(report?.speech ?? report?.summary ?? ""),
					};
					if (!this.ledger.claim(entry)) continue;
					if (!withinCatchup(entry, { now: Date.now(), windowMs: this.catchupWindowMs() })) {
						log("跳过过期汇报（太老了不补播）");
						continue;
					}
					this.interactionQueue.push(entry);
					queued += 1;
				}
				if (queued > 0) {
					this.patch({ pendingDelegations: Math.max(0, this.snapshot.pendingDelegations - queued) });
					this.drainInteractions();
				}
			}
		} catch (error) {
			// 轮询失败不打扰用户（间隔短、会重试），但要留一条可见结论。
			warn("汇报轮询失败（稍后重试）", error?.message ?? error);
		}
	}

	/**
	 * 拉一次统一互动流（权限审核 / 模型提问 / 结果汇报），入队后依次播报。
	 *
	 * 失败一次就把 `interactionsAvailable` 置假并退回报废的 `/reports` 轮询：
	 * 老宿主没有这个端点，持续 404 刷屏没有意义。但**每次**都会重试探测
	 * （见下面的恢复逻辑），所以临时故障不会永久降级。
	 */
	async pollInteractions() {
		if (this.disposed) return;
		if (this.config.interactions?.enabled === false) return;
		try {
			const payload = await fetchInteractions(this.interactionCursor);
			if (this.disposed) return;
			if (typeof payload?.cursor === "number") {
				// 首次（游标是 `latest`）只**对齐水位**不记账；之后每轮都推进账本，
				// 这样"重开时从哪儿续"有一个跨刷新可用的答案。
				if (this.cursorSeeded) this.ledger.advance(payload.cursor);
				else {
					this.ledger.seed(payload.cursor);
					this.cursorSeeded = true;
				}
				this.interactionCursor = payload.cursor;
			}
			if (!this.interactionsAvailable) {
				this.interactionsAvailable = true;
				log("统一互动流已接入（审批 / 提问 / 汇报按时间播出）");
			}
			const incoming = Array.isArray(payload?.interactions) ? payload.interactions : [];
			if (incoming.length === 0) return;
			const settings = this.config.interactions ?? {};
			let queued = 0;
			for (const entry of incoming) {
				// 宿主已按类型过滤过一遍，客户端再按配置守一次：两头都判才能
				// 保证"关掉审批播报"这件事在任一端改配置都立刻生效。
				if (entry?.kind === "approval" && settings.announceApprovals === false) continue;
				if (entry?.kind === "question" && settings.announceQuestions === false) continue;
				// 需求②的硬防线：同一条内容（按 `kind:key`）一辈子只播一次。
				// 跨刷新有效 —— 刷新后游标可能把旧条目重新纳入窗口，但账本认得它。
				if (!this.ledger.claim(entry)) continue;
				// 追补窗口：太老的条目记账（在上面 claim 里已记）但不真出声。
				// 用户关页面一天再回来时，不至于被一次性念完整个队列。
				if (!withinCatchup(entry, { now: Date.now(), windowMs: this.catchupWindowMs() })) {
					log(`跳过过期互动（${String(entry?.kind ?? "")}，太老了不补播）`);
					continue;
				}
				this.interactionQueue.push(entry);
				queued += 1;
				if (entry?.kind === "report") {
					this.patch({ pendingDelegations: Math.max(0, this.snapshot.pendingDelegations - 1) });
				}
			}
			if (queued > 0) this.drainInteractions();
		} catch (error) {
			if (this.interactionsAvailable) {
				this.interactionsAvailable = false;
				warn("统一互动流不可用，回退到汇报轮询", error?.message ?? error);
			}
		}
	}

	/**
	 * 追补窗口长度（毫秒）。配置可覆盖；`0` = 关掉窗口限制（全部补播）。
	 * @returns 窗口长度。
	 */
	catchupWindowMs() {
		const raw = this.config.interactions?.catchupWindowMs;
		return Number.isFinite(raw) ? Math.max(0, raw) : undefined;
	}

	/**
	 * 逐条播报互动队列（发生先后 = `at` 升序 = 入队顺序）。
	 *
	 * ## 为什么必须串行 + 等 SPEAK_END
	 *
	 * 多项几乎同时发生时，如果各自直接 `speak()`，后一条会 cancel 前一条
	 * —— 用户只听到最后一句。这里用 `interactionDraining` 做互斥，一条
	 * 播完（含回声静默）再播下一条，保证"按时间先后依次呈现"。
	 */
	async drainInteractions() {
		if (this.disposed || this.interactionDraining) return;
		this.interactionDraining = true;
		try {
			while (this.interactionQueue.length > 0 && !this.disposed) {
				// 用户停用语音：队列留着，等下次 start() 再播，不擅自出声。
				if (this.machine.get() === STATES.OFF) break;
				const entry = this.interactionQueue.shift();
				const text = String(entry?.speech ?? "").trim();
				if (text === "") continue;

				this.patch({ lastReport: text, lastInteractionKind: String(entry?.kind ?? ""), answer: text });
				this.pushHistory("assistant", text);
				const wasSleeping = this.machine.get() === STATES.SLEEPING;
				if (wasSleeping) this.chime("wake");
				this.machine.send(EVENTS.AGENT_MESSAGE);
				this.echoGuard.remember(text);

				const generation = this.generation;
				try {
					await this.speaker.speak(text);
				} catch (error) {
					warn("互动播报失败", error?.message ?? error);
				}
				if (generation !== this.generation) break; // 期间被打断/休眠。
				this.machine.send(EVENTS.SPEAK_END);
				this.patch({ partial: "" });
				// V2.5 需求 3：**这条真的念完了** → 告诉宿主、接念追问。
				//
				// 位置刻意放在 `SPEAK_END` 之后而不是 `speak()` 之前：
				// 「结果播报完成」这个状态的定义就是"已经出声"，而
				// `speak()` 可能被 cancel（用户打断）、也可能自己失败。
				// 提前上报会把"没念出来"记成"念完了"，之后那个任务就
				// 永远停在 `announced` 等一个用户根本没听到的确认。
				//
				// ⚠️ **必须重取代号**（不要把上面那个 `generation` 传下去）。
				// `onTransition` 每迁一次都 `generation += 1`，而上面那行
				// `SPEAK_END`（`speaking → active`）**正好就是一次迁移** ——
				// 沿用旧代号会让 `announceTaskResult` 开头的
				// `generation !== this.generation` 判据**每一轮都成立**、
				// 直接 return。症状极难查：任务真的被推到 `announced` 了
				// （宿主那半边完全正常），但追问一句都不念、`pendingTaskConfirm`
				// 永远是 null —— 用户只听到结果，永远等不到那句"确认吗"。
				// 这里踩过一次，所以代号在**跨过状态迁移之后**重新取。
				const afterSpeak = this.generation;
				await this.announceTaskResult(entry, afterSpeak);
				if (afterSpeak !== this.generation) break;
				// 两条之间留一小段静默，避免连读糊成一句。
				await new Promise((resolve) => setTimeout(resolve, 400));
			}
		} finally {
			this.interactionDraining = false;
		}
	}

	/** ── V2.5 结果确认（需求 3）：播报完成 → 追问 → 用户点头 ────────── */

	/**
	 * 一条汇报**真的念完之后**：告诉宿主 + 接念追问，并进入"等确认"。
	 *
	 * ## 为什么这一步必须存在（而不是宿主自己知道）
	 *
	 * 需求 4 把「结果播报完成」列为一个**独立状态**。而"有没有出声"这件事
	 * 只有浏览器知道 —— 宿主发完汇报就再也收不到任何信号。所以由客户端
	 * 在播报返回后回调 `/tasks/<id>/announce`，宿主才把 `run_done` 推到
	 * `announced` 并回一句追问。
	 *
	 * ## 只对汇报做，不对审批/提问做
	 *
	 * 审批与提问的任务 id 是调用 id（`callId`），在任务库**没有对应的行**。
	 * 对它们发 announce 只会拿到 404，白花一次往返。
	 *
	 * @param entry - 互动条目（`kind` / `key` / `jobId` / `label` / `task`）。
	 * @param generation - 调用时的代号（期间被打断/休眠就放弃后续步骤）。
	 */
	async announceTaskResult(entry, generation) {
		if (String(entry?.kind ?? "") !== "report") return;
		// 关掉追问 = 退回 V2.4.7：结果照念，但没有确认闭环。
		if (this.config.tasks?.announce === false) return;
		const id = String(entry?.key ?? entry?.jobId ?? "").trim();
		if (id === "") return;
		const speech = String(entry?.speech ?? "").trim();

		let payload;
		try {
			payload = await this.taskAnnounceFn(id, speech);
		} catch (error) {
			// 老宿主没有这个端点（404）、或 `taskStore` 没建起来（503）。
			// **不是用户要处理的事**：结果已经念出来了，追问这一步缺失
			// 只是少了一个闭环，不该弹错误提示打断他。
			warn("结果播报上报失败（本次不追问确认）", id, error?.message ?? error);
			this.recordTaskConfirm("error", { id, message: String(error?.message ?? error) });
			return;
		}
		if (this.disposed || generation !== this.generation) return;

		// 幂等：已经播报过时 `first:false` 且 `speech` 为空。
		// 客户端轮询/重试都可能重复调到同一条汇报 —— 此时**绝不能**再追问一遍。
		if (payload?.first !== true) {
			this.recordTaskConfirm("dup", { id, reason: String(payload?.reason ?? "not-first") });
			return;
		}

		const prompt = String(payload?.speech ?? "").trim();
		const task = payload?.task ?? null;
		// 顶掉上一张（见 `pendingTaskConfirm` 的长注释：一句"可以了"不能结两件事）。
		this.supersedeTaskConfirm("new-report");
		const windowMs = Number.isFinite(this.config.tasks?.confirmWindowMs)
			? Math.max(1000, this.config.tasks.confirmWindowMs)
			: TASK_CONFIRM_WINDOW_FALLBACK_MS;
		this.pendingTaskConfirm = {
			id,
			label: String(task?.label ?? entry?.label ?? ""),
			task: String(task?.task ?? entry?.task ?? ""),
			speech: prompt,
			createdAt: Date.now(),
			windowMs,
		};
		this.patch({ pendingTaskConfirm: this.taskConfirmView() });
		this.recordTaskConfirm("announced", { id, speech: prompt });

		// 追问本身**不能进 `SPEAKING`**（同工单朗读那条取舍）：进播报态会关麦，
		// 而这句问完之后紧接着就是用户的"可以了"—— 关麦等于把答案吞掉。
		// 走 `speakAside()`：停麦 → 念 → 700ms 静默后重开。
		this.pushHistory("assistant", prompt);
		await this.speakAside(prompt);
		if (this.disposed || generation !== this.generation) return;
		// 念完才开始计时（同工单闸：念 5 秒却按念前开始算，窗口就白短 5 秒）。
		const current = this.pendingTaskConfirm;
		if (current !== null && current.id === id) this.armTaskConfirmTimer(current);
	}

	/**
	 * 武装/重置结果确认的窗口计时器。
	 *
	 * ## 为什么到点是**静默放弃**而不是出声催
	 *
	 * 工单超时会说一句「那张工单我先作废了」—— 因为它拦着用户接下来的指令，
	 * 不交代会让用户以为助手没听见。结果确认完全不同：它**不拦任何东西**，
	 * 用户想说什么都可以直接说。窗口过了就过了，任务留在 `announced`
	 * （诚实状态：结果确实报过了、只是用户没点头）。
	 *
	 * 出声催反而有害：用户可能已经出门了，回来听到一句"那个结果您确认吗"
	 * 只会莫名其妙。
	 *
	 * @param pending - `pendingTaskConfirm` 对象。
	 */
	armTaskConfirmTimer(pending) {
		clearTimeout(this.taskConfirmTimer);
		const deadline = (pending.createdAt ?? Date.now()) + pending.windowMs;
		const remaining = Math.max(1000, deadline - Date.now());
		this.taskConfirmTimer = setTimeout(() => {
			this.taskConfirmTimer = null;
			if (this.pendingTaskConfirm !== pending) return;
			// 用户此刻正在说话（有攒着没提交的片段）→ 他就是在回答这句追问，
			// 只是慢半步。宽限一轮：否则"窗口最后一秒开口、下一句才提交"
			// 会被判过期，而那句"可以了"随后还会被当成普通指令发给助手。
			if (this.turnGate.pending) {
				this.armTaskConfirmTimer({ ...pending, createdAt: Date.now() });
				return;
			}
			this.expireTaskConfirm(pending);
		}, remaining);
	}

	/** 窗口到点：静默放弃（见 `armTaskConfirmTimer` 的注释）。 */
	expireTaskConfirm(pending) {
		clearTimeout(this.taskConfirmTimer);
		this.taskConfirmTimer = null;
		if (this.pendingTaskConfirm !== pending) return;
		this.pendingTaskConfirm = null;
		this.patch({ pendingTaskConfirm: null });
		this.recordTaskConfirm("expired", { id: pending.id });
	}

	/** 丢掉当前等待中的结果确认（不出声）。 */
	dropTaskConfirm(reason) {
		const pending = this.pendingTaskConfirm;
		if (pending === null || pending === undefined) return;
		clearTimeout(this.taskConfirmTimer);
		this.taskConfirmTimer = null;
		this.pendingTaskConfirm = null;
		this.patch({ pendingTaskConfirm: null });
		this.recordTaskConfirm("dropped", { id: pending.id, reason });
	}

	/** 被新一轮播报结果顶掉（不出声，理由见 `pendingTaskConfirm` 的注释）。 */
	supersedeTaskConfirm(reason) {
		const pending = this.pendingTaskConfirm;
		if (pending === null || pending === undefined) return;
		clearTimeout(this.taskConfirmTimer);
		this.taskConfirmTimer = null;
		this.pendingTaskConfirm = null;
		this.patch({ pendingTaskConfirm: null });
		this.recordTaskConfirm("superseded", { id: pending.id, reason });
	}

	/** 结果确认的对外只读投影（快照与诊断面共用，避免两处形状漂移）。 */
	taskConfirmView() {
		const pending = this.pendingTaskConfirm;
		if (pending === null || pending === undefined) return null;
		return {
			id: pending.id,
			label: pending.label,
			task: pending.task,
			speech: pending.speech,
			createdAt: pending.createdAt,
			windowMs: pending.windowMs,
			deadline: (pending.createdAt ?? Date.now()) + pending.windowMs,
		};
	}

	/** 记一条结果确认流水（只读诊断线，有界 20 条）。 */
	recordTaskConfirm(action, extra) {
		this.taskConfirmLog.push({ at: Date.now(), action, ...(extra ?? {}) });
		if (this.taskConfirmLog.length > 20) this.taskConfirmLog.shift();
	}

	/**
	 * V2.5：这一轮是不是对**已播报结果**的回应。
	 *
	 * ## 与工单闸的判序不同（这是刻意的不对称）
	 *
	 * 工单闸里 `unclear` 的处置是"**当作新指令**、作废旧工单"；这里
	 * 恰恰相反：`unclear` 要**返回 `false`**，让这句话继续走正常链路。
	 *
	 * 理由：两者的失败代价方向相反。
	 *   - 工单闸判不清 → 用户多半是改主意了，让他改口最顺手；
	 *   - 结果确认判不清 → 用户那句话**很可能根本不是对这条结果说的**
     *     （他在问别的事、在跟别人讲话）。当作"对结果的态度"去处理
	 *     会既答错事、又动状态。所以判不清就**什么都不做**，让正常
	 *     链路照常走 —— 这与 `announced` 状态"不推进"是同一条取向。
	 *
	 * 判据本身在**宿主**（`lib/task-status.js` 的 `classifyTaskReply`）：
	 * 客户端只把原话发上去，拿到 `action` 再决定怎么念。
	 *
	 * @param text - 整轮发言原文。
	 * @returns 是否已被这一轮消费（`true` 时调用方不得再当指令处理）。
	 */
	async tryResolveTaskConfirm(text) {
		const pending = this.pendingTaskConfirm;
		if (pending === null || pending === undefined) return false;
		// 窗口已过（计时器可能被别的事挤掉了）：补一次作废，别让僵尸确认拦后面的指令。
		if (Date.now() > (pending.createdAt ?? 0) + pending.windowMs) {
			this.expireTaskConfirm(pending);
			return false;
		}

		let payload;
		try {
			payload = await this.taskReplyFn(pending.id, text);
		} catch (error) {
			// 判据在宿主、这里只负责念 —— 宿主不可用时**不做任何猜测**
			// （猜错的代价是"把没做完的事记成用户已确认"，那是终态）。
			warn("结果确认判定失败（当作普通指令继续）", pending.id, error?.message ?? error);
			this.recordTaskConfirm("error", { id: pending.id, message: String(error?.message ?? error) });
			return false;
		}
		if (this.disposed) return false;
		const action = String(payload?.action ?? "unclear");

		if (action === "unclear") {
			// 见方法注释：不消费这一轮，也不动状态。
			this.recordTaskConfirm("unclear", { id: pending.id, matched: String(payload?.matched ?? "") });
			return false;
		}

		if (action === "accept") {
			clearTimeout(this.taskConfirmTimer);
			this.taskConfirmTimer = null;
			this.pendingTaskConfirm = null;
			this.patch({ pendingTaskConfirm: null });
			this.syncConfirmVadMode();
			this.recordTaskConfirm("accepted", { id: pending.id, ok: payload?.ok === true, reason: payload?.reason ?? "" });
			// 宿主回的是**已经写好**的收尾话（"好，XX 那边就算完成了"）。
			// 客户端拼一句自己的会让"库里记的"和"用户听到的"失去对应关系。
			const speech = String(payload?.speech ?? "").trim();
			if (speech !== "") await this.speakAside(speech, { interruptible: true });
			return true;
		}

		if (action === "reopen") {
			clearTimeout(this.taskConfirmTimer);
			this.taskConfirmTimer = null;
			this.pendingTaskConfirm = null;
			this.patch({ pendingTaskConfirm: null });
			this.syncConfirmVadMode();
			this.recordTaskConfirm("reopened", { id: pending.id, ok: payload?.ok === true, error: payload?.error ?? "" });
			const speech = String(payload?.speech ?? "").trim();
			if (speech !== "") await this.speakAside(speech, { interruptible: true });
			return true;
		}

		// 宿主回了没见过的 action（版本不匹配）：**不消费**，让正常链路兜住。
		this.recordTaskConfirm("unknown", { id: pending.id, action });
		return false;
	}

	/** ── 需求变更：点名任务（查询 / 追加） ─────────────────────────── */

	/**
	 * 用户**点名了一个任务**时这一轮的处置（需求变更核心）。
	 *
	 * ## 为什么判定整个在宿主、客户端一点都不判
	 *
	 * 用户裁定的规则是「任务边界由用户指定」：只有明确说出编号才算指向某个
	 * 既有任务。判定这件事要靠词表 + 编号解析（`parseTaskRef`），而**词表
	 * 只能有一份** —— 客户端再写一份必然漂移（工单闸与结果确认都吃过亏）。
	 * 所以客户端把**用户原话**整句发上去，宿主回 `kind` 与可直接念的话术。
	 *
	 * ## 三种 kind
	 *
	 * - `none`：不是点名 → **返回 `false`**，让这句话继续走正常链路
	 *   （它很可能是普通指令，里面碰巧带了个"任务"字）；
	 * - `query`：用户就是想听进度 → 念 `speech`，**消费这一轮**；
	 * - `append`：要改内容 → 念核对话术（宿主给的 `speech`），挂起等确认，
	 *   **消费这一轮**（用户接下来那句"确认"是回答它，不该被当成新指令）。
	 *
	 * ## 为什么念核对句用 `speakAside()`
	 *
	 * 与工单闸、结果确认追问同一条取舍：进 `SPEAKING` 会**关麦**，而这句
	 * 问完之后紧接着就是用户的回答 —— 关麦等于自己把答案吞掉。`speakAside`
	 * 是"停麦 → 念 → 静默后重开"，用户的回答能落进麦克风。
	 *
	 * @param text - 整轮发言原文。
	 * @returns 是否已被这一轮消费（`true` 时调用方不得再当指令处理）。
	 */
	async tryResolveTaskRef(text) {
		// 没启用任务台账时不问宿主 —— 那只会拿到 503，白花一次往返。
		if (this.taskRefFn === undefined || this.taskRefFn === null) return false;
		let payload;
		try {
			payload = await this.taskRefFn(text);
		} catch (error) {
			// 宿主不可用（老版本没这个端点、库没建起来）：**不做任何猜测**。
			// 猜错的代价是双向的（同一件事裂成两条 / 两件事混在一起），
			// 且都无法从界面上看出来，所以宁可当普通指令继续走。
			warn("点名任务判定失败（当作普通指令继续）", error?.message ?? error);
			return false;
		}
		if (this.disposed) return false;
		const kind = String(payload?.kind ?? "none");
		if (kind === "none") return false;

		const speech = String(payload?.speech ?? "").trim();

		if (kind === "query") {
			this.recordTaskRef("query", { short: payload?.short, found: payload?.found === true });
			if (speech !== "") {
				this.pushHistory("assistant", speech);
				await this.speakAside(speech, { interruptible: true });
			}
			return true;
		}

		if (kind === "append") {
			// 找不到那个编号、或它已经完成并经用户确认 → 宿主给的是交代句，
			// **不挂起**（没有可确认的动作），但这一轮要消费掉 —— 用户明确
			// 点了个编号，不能话都不回就把它当普通指令派出去。
			if (payload?.accepted !== true || speech === "") {
				this.recordTaskRef("append-rejected", { short: payload?.short, reason: payload?.error ?? "not-found-or-closed" });
				if (speech !== "") await this.speakAside(speech);
				return true;
			}
			const task = payload?.task ?? null;
			const id = String(task?.id ?? "").trim();
			const addition = String(payload?.addition ?? "").trim();
			// 缺 id 或正文 → 挂起也没意义（确认之后无从执行）。如实回一句，
			// 不硬造一个待确认对象 —— 那种对象点完头会无声失败。
			if (id === "" || addition === "") {
				this.recordTaskRef("append-incomplete", { short: payload?.short, hasId: id !== "", hasAddition: addition !== "" });
				if (speech !== "") await this.speakAside(speech);
				return true;
			}
			// 顶掉上一张挂起（见 `pendingAppend` 的注释：一句"确认"不能结两件事）。
			this.dropPendingAppend("superseded");
			const windowMs = Number.isFinite(this.config.tasks?.confirmWindowMs)
				? Math.max(1000, this.config.tasks.confirmWindowMs)
				: TASK_CONFIRM_WINDOW_FALLBACK_MS;
			this.pendingAppend = {
				id,
				short: Number(payload?.short ?? 0),
				task: String(task?.task ?? ""),
				addition,
				speech,
				createdAt: Date.now(),
				windowMs,
			};
			this.patch({ pendingAppend: this.appendView() });
			this.recordTaskRef("append-asked", { short: payload?.short, addition });
			this.pushHistory("assistant", speech);
			await this.speakAside(speech);
			if (this.disposed) return;
			// 念完才开始计时（同工单闸/结果确认：念 4 秒却按念前算，窗口就白短）。
			const current = this.pendingAppend;
			if (current !== null && current.id === id && current.addition === addition) {
				this.armAppendTimer(current);
				this.syncConfirmVadMode();
			}
			return true;
		}

		// 宿主回了没见过的 kind（版本不匹配）：**不消费**，让正常链路兜住。
		this.recordTaskRef("unknown", { kind });
		return false;
	}

	/**
	 * 追加确认的窗口计时器。
	 *
	 * ## 为什么到点**出声**（与结果确认刻意不同）
	 *
	 * 结果确认超时是静默放弃 —— 它不拦任何东西，用户想说什么都行。
	 * 追加不同：它拦着"这句话到底算不算要改任务"这个判断。用户说完
	 * "任务 7 换成 hg38"、助手念了一遍核对、然后**什么都没发生** ——
	 * 用户会以为改好了（他明明听到助手复述了一遍），而实际上没有任何东西
	 * 被改。所以到点必须说一句"那张追加我先作废了，您再重说一遍"。
	 *
	 * @param pending - `pendingAppend` 对象。
	 */
	armAppendTimer(pending) {
		clearTimeout(this.appendTimer);
		const deadline = (pending.createdAt ?? Date.now()) + pending.windowMs;
		const remaining = Math.max(1000, deadline - Date.now());
		this.appendTimer = setTimeout(() => {
			this.appendTimer = null;
			if (this.pendingAppend !== pending) return;
			// 用户此刻正在说话 → 他就是在回答这句核对，宽限一轮（同工单闸）。
			if (this.turnGate.pending) {
				this.armAppendTimer({ ...pending, createdAt: Date.now() });
				return;
			}
			this.expirePendingAppend(pending);
		}, remaining);
	}

	/** 追加确认超时 → 作废 + 出声交代（见 `armAppendTimer` 的取舍）。 */
	expirePendingAppend(pending) {
		clearTimeout(this.appendTimer);
		this.appendTimer = null;
		if (this.pendingAppend !== pending) return;
		this.pendingAppend = null;
		this.patch({ pendingAppend: null });
		this.recordTaskRef("append-expired", { short: pending.short });
		void this.speakAside("那张追加我先作废了，您再重说一遍就行。");
	}

	/** 丢掉挂起中的追加（不出声：用户要么正在说新话、要么已经离开）。 */
	dropPendingAppend(reason) {
		const pending = this.pendingAppend;
		if (pending === null || pending === undefined) return;
		clearTimeout(this.appendTimer);
		this.appendTimer = null;
		this.pendingAppend = null;
		this.patch({ pendingAppend: null });
		this.recordTaskRef("append-dropped", { short: pending.short, reason });
	}

	/** 追加挂起的对外只读投影（快照与诊断面共用）。 */
	appendView() {
		const pending = this.pendingAppend;
		if (pending === null || pending === undefined) return null;
		return {
			id: pending.id,
			short: pending.short,
			task: pending.task,
			addition: pending.addition,
			speech: pending.speech,
			createdAt: pending.createdAt,
			deadline: (pending.createdAt ?? Date.now()) + pending.windowMs,
		};
	}

	/** 记一条点名/追加流水（只读诊断线，有界 20 条）。 */
	recordTaskRef(action, extra) {
		this.taskRefLog.push({ at: Date.now(), action, ...(extra ?? {}) });
		if (this.taskRefLog.length > 20) this.taskRefLog.shift();
	}

	/** ── 跨会话：列出 / 切换 / 新建（需求 ②） ───────────────────────── */

	/**
	 * 列出可以把语音指令投过去的会话（界面用）。
	 *
	 * 只读本地投影（不发请求）；要最新的宿主列表先 `refreshSessions()`。
	 * @returns `{ id, title, cwd, running, current }[]`，宿主顺序。
	 */
	listSessions() {
		return this.session.listTargets();
	}

	/**
	 * 拉一次宿主最新的会话列表（网络往返）。
	 *
	 * 与 `listSessions()` 分开，是因为两者代价差一个数量级：界面每次渲染
	 * 都读投影是免费的，而 refresh 要走一次 RPC。只有用户点"刷新"或
	 * 打开会话选择器时才该付这个代价。
	 * @returns 是否刷新成功。
	 */
	async refreshSessions() {
		const sessions = this.ctx.get("sessions");
		if (sessions === null || sessions === undefined || typeof sessions.refresh !== "function") return false;
		try {
			await sessions.refresh();
			return true;
		} catch (error) {
			warn("刷新会话列表失败", error?.message ?? error);
			return false;
		}
	}

	/**
	 * 把语音指令的目标切到另一个会话。
	 *
	 * ## 为什么必须先把界面切过去（`openInUi`）而不是切完就算了
	 *
	 * 用户是**用眼睛确认**目标换对了没有。切完不打开，界面上还停在
	 * 原来的会话，用户会以为没生效 —— 接着说的话进了新会话，自己却
	 * 在旧会话里找回答。所以这里切成功后**主动打开**那个会话。
	 *
	 * @param sessionId - 目标会话 id。
	 * @returns 是否切换成功。
	 */
	async switchSession(sessionId) {
		const ok = await this.session.switchTo(sessionId);
		if (!ok) {
			this.notice("没能切到那个会话，已退回当前会话。", "error");
			return false;
		}
		this.patch({ sessionId: this.session.sessionId });
		const label = this.listSessions().find((row) => row.id === this.session.sessionId)?.title ?? "";
		this.notice(`已切到「${label === "" ? String(this.session.sessionId).slice(0, 8) : label}」。`, "info");
		await this.session.ensure({ open: true });
		return true;
	}

	/**
	 * 新建一个会话并把语音目标切过去（"开个新会话派任务"）。
	 * @param options - `{ cwd, title }`；只填一项也可以。
	 * @returns 新会话 id，失败为 `null`。
	 */
	async newSession(options = {}) {
		const id = await this.session.createAndSwitch(options);
		if (id === null) {
			this.notice("新建会话失败，请稍后重试。", "error");
			return null;
		}
		this.patch({ sessionId: id });
		this.notice("已开一个新会话，接下来我说的都进这里。", "info");
		await this.session.ensure({ open: true });
		return id;
	}

	/** ── V2.4 需求③④：专家会话（状态机 + 命名）──────────────────────── */

	/**
	 * 拉一次宿主侧的专家会话清单（含 status）。
	 *
	 * 与 `listSessions()`（DSH 会话投影，用于"语音去向"）是**两件事**：
	 * 那个是"壹号的语音投到哪个 DSH 会话"，这个是"每位专家名下有哪些会话、
	 * 各自什么状态"。需求④只关心后者，所以单独一个读写面。
	 *
	 * @returns `{ [workerId]: {sessions, activeSessionId, digestCount} }`；失败返回 `{}`。
	 */
	async refreshExpertSessions() {
		try {
			const data = await listSessions();
			const sessions = data?.sessions ?? {};
			// 存进快照，界面重渲染时直接可用（不必每次渲染都发请求）。
			this.patch({ expertSessions: sessions });
			return sessions;
		} catch (error) {
			warn("拉取专家会话失败", error?.message ?? error);
			return this.snapshot.expertSessions ?? {};
		}
	}

	/**
	 * V2.4 需求④：改某个专家会话的状态（**用户确认后才调**）。
	 *
	 * 面板上点按钮 → 这里 → 宿主 `/sessions/<id>/status`。改完顺手刷新列表，
	 * 让界面立刻反映"原来那个活跃的变成挂起了"。
	 *
	 * @param workerId - 专家 id。
	 * @param sessionId - 目标会话。
	 * @param status - `active` / `suspended` / `finished`。
	 * @returns 宿主返回的结果对象。
	 */
	async setExpertSessionStatus(workerId, sessionId, status) {
		let result;
		try {
			result = await setSessionStatus(workerId, sessionId, status);
		} catch (error) {
			warn("设置会话状态失败", error?.message ?? error);
			result = { ok: false, error: String(error?.message ?? error) };
		}
		const worker = (this.config.routing?.workers ?? []).find((w) => w.id === workerId);
		const label = worker?.label ?? workerId;
		const word = { active: "活跃", suspended: "挂起", finished: "完结" }[status] ?? status;
		this.notice(
			result?.ok === true ? `已把${label}的这个会话设为${word}。` : formatSessionSpeech(result, "session-status"),
			result?.ok === true ? "info" : "warn",
		);
		await this.refreshExpertSessions();
		return result;
	}

	/**
	 * V2.4 需求③：手动给专家会话改名。
	 * @returns 宿主返回的结果对象。
	 */
	async renameExpertSession(workerId, sessionId, label) {
		let result;
		try {
			result = await renameSession(workerId, sessionId, label);
		} catch (error) {
			warn("会话改名失败", error?.message ?? error);
			result = { ok: false, error: String(error?.message ?? error) };
		}
		if (result?.ok !== true) this.notice("改名没成功。", "warn");
		await this.refreshExpertSessions();
		return result;
	}

	/**
	 * 切回常驻助手会话（跨会话聊完之后的"回家"）。
	 * @returns 是否成功。
	 */
	async backToAssistant() {
		const ok = await this.session.switchToPersistent();
		if (!ok) {
			this.notice("没找到常驻助手会话（可能未启用）。", "warn");
			return false;
		}
		this.patch({ sessionId: this.session.sessionId });
		this.notice("已切回壹号常驻助手。", "info");
		return true;
	}

	/** ── 提问应答（只做「模型提问」，不碰「工具审批」）────────────────── */

	/**
	 * 把问答桥接到当前会话的投影上（换会话/首次绑定后都要调）。
	 *
	 * @returns 是否接上（接不上不是错误：精简 profile 没装 `dsh-user-questions`）。
	 */
	attachQuestions() {
		const binding = this.session.binding;
		const sessionId = this.session.sessionId;
		if (binding === null || sessionId === null) return false;
		// 换绑时把"正在等答"清掉：那条问题是上一个会话的。
		this.patch({ question: null });
		return this.questions.attach(sessionId, binding);
	}

	/**
	 * 收到一个新问题：响提示音 → 念出来 → 进"等作答"状态。
	 *
	 * ## 为什么 `open` 状态也要念
	 *
	 * `open` = 工具调用还开着、界面问题卡还在。这时**我不能替用户答**
	 * （`answer()` 只收 `continued`），但用户可能根本没在看屏幕 ——
	 * 念出来仍然有价值（他可以抬手点界面）。念完在界面上标注
	 * "请到界面上确认"，让他知道该看哪儿。
	 *
	 * @param payload - `{ sessionId, callId, state, questions }`。
	 */
	async handleQuestion(payload) {
		if (this.disposed) return;
		// 用户已停用语音时不要突然开口。
		if (this.machine.get() === STATES.OFF) return;
		const questions = Array.isArray(payload?.questions) ? payload.questions : [];
		if (questions.length === 0) return;

		const spoken = questions
			.map((item, index) => speakQuestion(item, index, questions.length))
			.join(" ");
		this.patch({
			question: {
				callId: payload.callId,
				state: payload.state,
				spoken,
				questions: questions.map((item) => ({
					id: String(item?.id ?? ""),
					question: String(item?.question ?? ""),
					header: typeof item?.header === "string" ? item.header : "",
					multiSelect: item?.multiSelect === true,
					options: Array.isArray(item?.options)
						? item.options.map((option) => ({
								label: String(option?.label ?? ""),
								description: typeof option?.description === "string" ? option.description : "",
							}))
						: [],
				})),
			},
		});

		// 响一声再念：用户可能正在做别的事，直接开口会被当成环境噪声。
		if (this.config.answers?.chime !== false) this.chime("wake");
		// 提示文案按有无权威 state 分开说：
		//   - `continued`：前台窗口已结束，语音能答；
		//   - `open`（含 legacy 模式下的保守值）：界面问题卡还在，
		//     DSH 的 `answer()` 会拒绝语音代答 → 让用户去界面点。
		// 不把话说死成"只能去界面"：timed 模式下 `continued` 是能语音答的。
		this.notice(
			payload.state === "continued" ? "有个问题要确认，您可以直接说答案。" : "有个问题要确认，请在界面上选（我念给您听）。",
			"info",
		);

		// 念问题本身不改状态机 —— 提问与"思考中/播报中"是两条正交的线：
		// agent 可能还在跑（`thinking`），而问题只是它中途要的信息。
		// 复用播报器意味着会打断当前播报，这正是想要的（问题更紧急）。
		this.echoGuard.remember(spoken);
		try {
			await this.speaker.speak(spoken);
		} catch (error) {
			warn("念问题失败", error?.message ?? error);
		}
	}

	/**
	 * 尝试把一段识别文本当成"对当前问题的回答"。
	 *
	 * ## 为什么返回 `true` 就不再走指令路径
	 *
	 * 有未答问题时，用户说的话**几乎一定**是在回答问题 —— 这时把它当
	 * 新指令投给模型，会造成"模型和用户各说各话"（用户以为在答问，
	 * 模型以为来了新任务）。所以只要**匹配上了**就拦下来作答。
	 *
	 * 反过来，**没匹配上就交回指令路径**：用户可能就是在说一件别的事
	 * （"先别管那个，帮我看下 D 盘"）。宁可让这句话变成一条新指令，
	 * 也不能猜一个选项替他答 —— 猜错的代价是替用户做了决定。
	 *
	 * @param text - 识别文本。
	 * @returns 是否已当作回答处理（`true` = 不要再当指令提交）。
	 */
	async tryAnswerQuestion(text) {
		const question = this.snapshot.question;
		if (question === null || question === undefined) {
			this.lastAnswerAttempt = { text, outcome: "no-question" };
			return false;
		}
		const first = question.questions[0];
		if (first === undefined) {
			this.lastAnswerAttempt = { text, outcome: "no-question" };
			return false;
		}
		const matched = matchAnswer(text, first.options, first.multiSelect);
		if (matched.matched !== true) {
			// 没匹配上：不猜。交给上层当普通指令处理。
			this.lastAnswerAttempt = { text, outcome: "no-match" };
			this.notice("没听清您选哪个，再说一次，或到界面上点。", "info");
			return false;
		}

		// 多问题批次：一次只答一个会更稳（模型要的是每个问题各一条答案），
		// 但语音场景下用户通常只面对一个问题。多个问题时**只答第一个**，
		// 其余留给界面 —— 这比瞎猜其余几个安全。
		if (question.questions.length > 1) {
			// 必须凑齐每个问题各一条（DSH 的 `answer()` 会校验条数），
			// 凑不齐时如实退回界面，不硬造答案。
			this.lastAnswerAttempt = { text, outcome: "multi-question" };
			this.notice("这组问题有多个，请到界面上一次答完。", "info");
			return false;
		}
		const batch = { answers: [{ id: first.id, selected: matched.selected, ...(matched.custom === "" ? {} : { custom: matched.custom }) }] };

		// ## 为什么不再预先按 `state` 拒绝
		//
		// 原实现是 `if (state !== "continued") 直接拒绝`。那在**默认配置下
		// 等于永远拒绝** —— 因为 legacy 模式根本进不了投影（见 questions.js
		// 顶部），事件流给出的 `state` 恒为保守值 `open`。
		//
		// 改为**先尝试、再按结果如实回报**：DSH 的 `answer()` 只在 `continued`
		// 里找 callId（`dsh-user-questions/lib/index.js:560`），所以界面还能答时
		// 它会返回 `false` → 我们据此告诉用户"去界面点"。这样既不越权，
		// 又不会把"宿主其实能收"的情况一起挡掉。
		const result = await this.questions.submit(question.callId, batch);
		if (result.ok) {
			this.lastAnswerAttempt = { text, outcome: "submitted", selected: matched.selected };
			log(`已按语音作答（${matched.skip === true ? "跳过" : matched.selected.join("/") || matched.custom}）`);
			this.pushHistory("user", matched.skip === true ? "（跳过这个问题）" : text);
			this.notice("已提交您的回答。", "info");
			return true;
		}
		// `not-answerable` = 问题还挂在界面上（DSH 的护栏：界面能答时我插不进去）。
		// 这不是错误，是预期行为，用 info 而不是 error 播报。
		//
		// ## 为什么"没提交成功"也要返回 `true`（**已消费这句话**）
		//
		// 返回值表达的是"这句话**是不是在回答问题**"，不是"答上了没有"。
		// 匹配上了就说明用户在对那个问题说话 —— 这时若返回 `false`，
		// 上层会把「第一个」当成**新指令**投给模型，正是本函数开头要避免的
		// "模型和用户各说各话"。真实结果由 `lastAnswerAttempt()` 如实记录
		// （真机冒烟就是这么把这两种情况分开断言的）。
		if (result.reason === "not-answerable") {
			this.lastAnswerAttempt = { text, outcome: "not-answerable", selected: matched.selected };
			this.notice("这个问题请在界面上点选（界面还能答时语音不代答）。", "info");
			return true;
		}
		// 其余失败要如实说 —— 用户以为答了、实际没答是最坏的情形。
		this.lastAnswerAttempt = { text, outcome: "failed", reason: result.reason, selected: matched.selected };
		this.notice(`回答没能提交（${result.reason}），请到界面上确认。`, "error");
		return true;
	}

	/** ── 会话事件 ─────────────────────────────────────────────────── */

	/**
	 * turn 开始：确保处于"思考中"（含用户手打触发的 turn）。
	 *
	 * 同时**记下 turn 号**（V2.6 丢弃闸需要它）。宿主事件里带 turn 号
	 * （`session.js` 的 `onTurnStart({ turn })`），这里必须接住 —— 早年
	 * 这个回调把 payload **整个丢掉**（`onTurnStart: () => …`），于是
	 * 控制器根本不知道当前是第几轮，只能靠"最近一次出错"之类的时间戳
	 * 去猜轮次归属。判据要精确（只丢被丢弃那一轮），就必须把号传到这里。
	 *
	 * @param payload - `{ turn }`，可能为空（测试缝 / 老宿主）。
	 */
	handleTurnStart(payload) {
		const turn = payload?.turn;
		if (turn !== null && turn !== undefined) {
			this.currentTurn = turn;
		}
		// ⚠️ 这里**绝不能**清 `discardPending`，也不能删 `discardedTurns` 里的号。
		//
		// 看起来顺手：新一轮开始了、旧的当然过期了。但真机上被丢弃那一轮的
		// `turn/end` 往往**比新一轮的 `turn/start` 稍晚**到达（两人赛跑）。
		// 若在这里就把标记清掉，赛道就是：
		//   用户打断 → 标记丢弃 N → 用户新话提交 → `turn/start` N+1（清标记）
		//   → N 的 `turn/end` 才到（标记没了）→ **把被丢弃的答案念了出来**。
		// 也就是说，"顺手清理"恰好把这道闸拆在它最该生效的那一刻。
		//
		// 标记的唯一合法清除点是 `handleTurnEnd` 判中并消费它（见那里）——
		// 由"被丢弃那一轮真的收尾了"这个事实来清，而不是由"新一轮开始"来猜。
		const status = this.machine.get();
		if (status === STATES.ACTIVE || status === STATES.STANDBY || status === STATES.SLEEPING) {
			this.patch({ answer: "" });
		}
	}

	/**
	 * turn 结束：把回答念出来，或按原因如实收尾。
	 *
	 * 休眠中被唤醒的情形（需求 5）正是走这里：
	 * `machine.send(AGENT_MESSAGE)` 让状态从 `sleeping` 直接进 `speaking`，
	 * 于是先响提示音、再播报，播完回到 `active`（**正在听**）等用户继续。
	 *
	 * ## 播完的落点是「正在听」，不是「待机」（本轮修复）
	 *
	 * `SPEAK_END` 现在迁到 `ACTIVE`：助手说完就直接进入可续话的听写态，
	 * 用户接着说话即可 —— **不必每轮重新喊唤醒词**。收尾交给 `active` 里的
	 * 休眠计时（`sleep.idleTimeoutMs`，默认 60s）：静默满 60 秒才休眠。
	 *
	 * 曾经的落点是 `standby`，而 `standby` **不参与**计时，于是症状是
	 * "每答完一轮都要重新唤醒、同时永远不休眠" —— 两个极端同时出现，
	 * 而且方向相反，光看状态名（`standby` 看起来挺正常）完全看不出问题。
	 *
	 * ## 三种"空 turn"必须分开对待（真机踩坑）
	 *
	 * turn 没有文字有三种成因，对用户的含义完全不同：
	 *
	 * | reason.kind | 真相 | 该怎么说 |
	 * |---|---|---|
	 * | `error` | 这一轮**失败了**（例如模型路由缺失） | 把错误说出来 |
	 * | `blocked` | 这一轮被**闸门拒了**，压根没跑（例如会话在归档集合里） | 说清是"没跑起来" |
	 * | 其它（如 `completed`） | **纯工具轮**：agent 只调了工具、没说话 | 静默收尾即可 |
	 *
	 * 早期只特判了 `error`，`blocked` 掉进"纯工具轮"分支 —— 等于把最严重的
	 * 故障伪装成正常（见下）。现在按 reason 三分流。
	 *
	 * ## 为什么 `blocked` 必须单独说（本项目最坏的一次失败模式）
	 *
	 * 本 profile 注册了 `ArchivedSessionGate`：会话一旦在
	 * `workspaceRegistry.archivedSessionIds` 里，**每一轮** `agent/pre-step`
	 * 都被 reject，`dsh-agent-loop` 于是记成
	 * `turn/end reason={"kind":"blocked"}` 并**不发起任何模型请求**。
	 *
	 * 关键坑在于：`prompt()` 的原始返回是 `{"ok":true,"value":{"accepted":true}}`
	 * —— **提交是成功的**。于是客户端这边"提交成功、状态回弹、界面无报错"，
	 * 看起来一切正常，只是永远没有回答。用户只能猜"是不是我没说清"。
	 *
	 * `blocked` 的具体成因（归档）由宿主半自愈
	 * （`lib/identity.js` 的 `ensureSessionNotArchived`），客户端这一层保证
	 * "万一还是发生了，用户一定看得见"。
	 *
	 * @param payload - `{ text, reason, turn }`。
	 */
	async handleTurnEnd(payload) {
		const text = typeof payload?.text === "string" ? payload.text.trim() : "";
		// 用户已停用语音时不要突然开口 —— 会话仍在订阅，事件照样会到。
		if (this.machine.get() === STATES.OFF) return;

		// ── 丢弃代数闸（V2.6，必须在**任何副作用之前**）────────────────
		//
		// 思考期被打断 = "丢弃该思考"：`cancelTurn()` 叫停了会话，但宿主
		// 那一轮可能照样吐 `turn/end` 回来。若放进下面的主路径，用户会听到
		// **被自己明确丢弃的那个答案**被念出来 —— 界面还写着"已停下，请讲"。
		// 所以这道闸放在最前面：判中就直接返回，一个副作用都不做
		// （不 patch、不播报、不 `echoGuard.remember`、不推进状态机）。
		//
		// 精确匹配靠 `turn` 号（宿主事件自带）；无号时退回一次性布尔。
		// 两者**互斥**：有号走集合（精确），无号才看兜底布尔 —— 不让宽松的
		// 兜底在"有号"的场合也有机会生效，那会误吞下一轮的正常回答。
		// （判据的完整推理见构造函数里 `discardedTurns` 的注释）
		const turnId = payload?.turn;
		const hasTurnId = turnId !== null && turnId !== undefined;
		if (hasTurnId) {
			// 带号事件一到，无号兜底闸就失去意义（它不是给带号事件用的）。
			// 顺手清掉，避免它悬着去误吞后续的无号事件。
			this.discardPending = false;
			if (this.discardedTurns.has(turnId)) {
				this.discardedTurns.delete(turnId);
				log(`丢弃被中断那一轮的回答（turn ${turnId}，${text.length} 字）`);
				return;
			}
		} else if (this.discardPending) {
			this.discardPending = false;
			// 陈旧标记（超期）不认账：那时它多半不属于这一轮了，
			// 认下来会静默吞掉用户当前这句正常的回答。
			if (Date.now() - this.discardPendingAt <= DISCARD_FALLBACK_MS) {
				log(`丢弃被中断那一轮的回答（无 turn 号兜底，${text.length} 字）`);
				return;
			}
			log("丢弃标记已超期，按正常回答处理");
		}

		// 宿主侧根助手可能在本轮通过 delegate_task 直接向专家投递了任务：
		// 若路由开启且轮询尚未启动，立即补起轮询。
		if (this.config.routing?.enabled === true && this.reportTimer === null) {
			this.startReportPolling();
		}
		const reason = payload?.reason;
		const kind = reason !== null && typeof reason === "object" ? String(reason.kind ?? "") : "";
		const isError = kind === "error";
		if (text === "") {
			if (this.machine.get() === STATES.THINKING) {
				if (isError) {
					const detail = String(reason.error?.message ?? reason.error?.code ?? "未知原因");
					// 错误优先走统一错误出口：语音场景下用户不看屏幕，静默失败等于没发生。
					// 注意 fail() 会按状态发 ERROR 事件，这里就不再补 REPLY/SPEAK_END。
					this.fail(new Error(detail));
					return;
				}
				if (kind === "blocked") {
					// 这一轮被闸门拒了（最典型：常驻会话在归档集合里），根本没跑。
					// 见过 `blocked` 就等于见过"提交成功却永远没回答"，必须说出来。
					this.notice(
						"这一轮没跑起来（会话被系统拦下了，通常是常驻会话被归档）。可在界面点开会话确认，或重启 DSH 让插件自动解除归档。",
						"error",
					);
					this.machine.send(EVENTS.REPLY);
					this.machine.send(EVENTS.SPEAK_END);
					return;
				}
				// 纯工具轮（只调工具、没有文本）是正常路径。
				this.notice("这一轮没有可播报的文字。", "info");
				this.machine.send(EVENTS.REPLY);
				this.machine.send(EVENTS.SPEAK_END);
			}
			return;
		}

		const wasSleeping = this.machine.get() === STATES.SLEEPING;
		if (wasSleeping) this.chime("wake");
		this.machine.send(EVENTS.AGENT_MESSAGE);
		this.patch({ answer: text });

		// 记下"我即将说什么"，供回声抑制比对。
		//
		// 放在**播报之前**而不是之后，是为了覆盖被中途打断的情形：用户
		// 打断时播报器被 cancel，那句回答已经念出去一部分，尾音照样会被
		// 录回来；若等播报返回再记，那条记录就永远补不上。窗口只有 30s，
		// 提前一点点记不会误伤用户的新指令。
		this.echoGuard.remember(text);

		const generation = this.generation;
		const result = await this.speaker.speak(text);
		if (generation !== this.generation) return;
		if (result.spoken === false && result.reason === "empty") {
			this.machine.send(EVENTS.SPEAK_END);
			return;
		}
		this.pushHistory("assistant", text);
		this.patch({ partial: "" });
		this.machine.send(EVENTS.SPEAK_END);
	}

	/** ── 用户可调的操作 ───────────────────────────────────────────── */

	/** 让助手主动说一句（界面上的"试听"按钮）。 */
	async say(text) {
		unlockAudio();
		const content = String(text ?? "").trim();
		if (content === "") return;
		if (this.machine.get() === STATES.OFF) {
			// 试听不改变状态机，直接借用播报器。
			await this.speaker.speak(content);
			return;
		}
		this.machine.send(EVENTS.AGENT_MESSAGE);
		// 试听同样要登记：否则"试听"的内容被录回去会被当成用户指令。
		this.echoGuard.remember(content);
		await this.speaker.speak(content);
		this.machine.send(EVENTS.SPEAK_END);
	}

	/**
	 * 打断当前播报（用户主动）。
	 *
	 * 与"助手自然说完"区分开的是**语义**，不是目标状态：
	 *   - **自然说完**（`handleTurnEnd` 播完）→ 发 `SPEAK_END`，落到**正在听**，
	 *     接着说话即可（不必再喊唤醒词）；
	 *   - **用户点击打断** → 发 `WAKE`，同样落到**正在听**。
	 *
	 * 两者现在都进 `ACTIVE`（用户点那个正在说话的球，意思基本是"我要说"），
	 * 且都从 `SPEAKING` 出发 —— 所以都会走那 700ms 回声静默期：
	 * 无论哪种情况，外放余响都已经存在，不能立刻开麦。
	 */
	interrupt() {
		this.speaker.cancel();
		if (this.machine.get() !== STATES.SPEAKING) return;
		// V2.6：手动打断同样留话头，之后说"继续"能接上。
		// 事件用 INTERRUPT 而不是 WAKE，流水里能区分"用户抢话"与"点了唤醒球"。
		this.captureThread("手动打断");
		this.bargeLog.push({ at: Date.now(), from: "manual", text: "手动打断" });
		if (this.bargeLog.length > 12) this.bargeLog.shift();
		this.lastBargeAt = Date.now();
		this.engine.reset?.();
		this.engine.muteFor?.(400);
		this.machine.send(EVENTS.INTERRUPT);
	}

	/** 停止当前 turn（在会话里点"停止"）。 */
	async cancelTurn() {
		this.speaker.cancel();
		await this.session.cancel();
		if (this.machine.get() === STATES.THINKING) this.machine.send(EVENTS.ERROR);
	}

	/**
	 * 标记"当前这一轮被丢弃"，让它的 `turn/end` 不再播报（V2.6）。
	 *
	 * 与 `cancelTurn()` **分开**：`cancelTurn()` 是"停下"这个动作，
	 * 本方法是"这一轮作废"这个事实。手动点"停止"（`cancelTurn` 的其它
	 * 可能调用方）不一定想让回答作废，而**思考期被用户打断**必然要作废
	 * —— 所以只在那里显式调用，不把作废塞进 `cancelTurn` 里连带生效。
	 *
	 * @returns 是否记下了有效的作废标记。
	 */
	discardCurrentTurn() {
		if (this.currentTurn !== null && this.currentTurn !== undefined) {
			this.discardedTurns.add(this.currentTurn);
			// 只留最近几条：正常情形下每条在 `handleTurnEnd` 里被消费即删；
			// 留下的是"始终没等到 `turn/end`"的少数。留个上界，避免长期运行
			// （长会话、连续多次插话）把集合撑大。`Set` 保持插入顺序，
			// 超限就从最老的开始丢 —— 最老的那一条本来也早就超期了。
			while (this.discardedTurns.size > 4) {
				const oldest = this.discardedTurns.values().next().value;
				this.discardedTurns.delete(oldest);
			}
		}
		// 兜底闸**两条路径都要设**：即使有 turn 号，也留一份无号退路 ——
		// 被丢弃那一轮的 `turn/end` 有可能恰好**不带号**（老宿主、或历史
		// 回放形态），那时集合匹配不上，只能靠它。带号且命中集合时优先走
		// 集合（精确）；两者互斥，无号分支只在 `!hasTurnId` 时评估。
		this.discardPending = true;
		this.discardPendingAt = Date.now();
		return this.currentTurn !== null && this.currentTurn !== undefined;
	}

	/**
	 * 记一条历史。
	 * @param role - `user` | `assistant`。
	 * @param text - 文本。
	 */
	pushHistory(role, text) {
		const history = [...this.snapshot.history, { role, text, time: Date.now() }].slice(-HISTORY_LIMIT);
		this.patch({ history });
	}

	/**
	 * 在界面上显示一条短提示。
	 * @param message - 文本。
	 * @param kind - `info` | `warn` | `error`。
	 */
	notice(message, kind = "info") {
		clearTimeout(this.noticeTimer);
		this.patch({ notice: message, noticeKind: kind });
		this.noticeTimer = setTimeout(() => this.patch({ notice: "" }), NOTICE_TTL_MS);
	}

	/**
	 * 统一错误出口：界面提示 + 状态回退。
	 * @param error - 任意错误。
	 */
	fail(error) {
		const message = String(error?.message ?? error);
		warn("语音链路错误", message);
		this.patch({ error: message });
		// 记下调用来源。语音场景里"回答念出来了、同时却报错"这种自相矛盾
		// 的状态必须能一眼定位到是哪条路径调进来的（prompt 被拒 / 错误轮 /
		// 引擎异常），否则只能靠猜。
		this.failLog.push({
			at: Date.now(),
			message: message.slice(0, 200),
			status: this.machine.get(),
			from: (new Error().stack ?? "").split("\n").slice(1, 5).map((line) => line.trim()).join(" <- "),
		});
		if (this.failLog.length > 8) this.failLog.shift();

		if (message === "mic-denied") {
			this.notice("麦克风被拒绝。请在浏览器地址栏允许麦克风后重试。", "error");
			this.machine.send(EVENTS.STOP);
			this.patch({ powered: false });
			return;
		}
		if (message === "prompt-rejected") {
			this.notice("指令没能送进会话，请稍后重试。", "error");
			this.machine.send(EVENTS.ERROR);
			return;
		}
		if (message === "asr-unreachable") {
			// 浏览器识别（Chrome/Edge 的 Web Speech）把音频送到**境外云端**
			// 做识别。受限网络下这条永远不通 —— 实测 `www.google.com` 超时。
			// 界面上原样抛 `speech-network` 等于没说：用户既不知道是网络，
			// 也不知道下一步能做什么。这里翻译成能照着做的话，并**主动**
			// 尝试换一条能用的路（若配置里有）。
			// 标的是**浏览器识别这个族**，而不是 `snapshot.engine`。
			//
			// 为什么不按当前引擎标：`asr-unreachable` 这个错误码**只可能**来自
			// `WebSpeechEngine`（`engines/webspeech.js` 独家抛出），来源是确定的；
			// 而 `snapshot.engine` 在启动早期可能是 `none`（还没定下来），
			// 拿它去标会把 "none" 记进死名单、真正该禁的 webspeech 反而漏掉。
			// 又因为 `engineFamily()` 会把 `webspeech-fallback` 归到
			// `webspeech`，标一次就覆盖了降级态。
			this.markEngineDead("webspeech");
			const switched = this.tryFallbackFromDeadEngine();
			this.notice(
				switched
					? `浏览器识别连不上识别服务（它依赖境外云端）。已自动改用「${this.engineLabel(this.snapshot.engine)}」。`
					: "浏览器识别连不上识别服务（它依赖境外云端）。请在设置里改用内置本地识别或上游 ASR 端点。",
				"error",
			);
			return;
		}
		this.notice(`语音出错：${message}`, "error");
		const status = this.machine.get();
		if (status === STATES.THINKING) this.machine.send(EVENTS.ERROR);
	}

	/** 引擎名 → 中文标签（与界面面板同一套词）。 */
	engineLabel(name) {
		return (
			{
				webspeech: "浏览器识别",
				"webspeech-fallback": "浏览器识别（已降级）",
				http: "上游转写",
				"http-fallback": "上游转写（已降级）",
				ears: "内置本地 Whisper",
				sensevoice: "内置本地 SenseVoice",
				none: "无可用引擎",
			}[name] ?? name
		);
	}

	/**
	 * 引擎的**族名**：`webspeech-fallback` 与 `webspeech` 是同一个引擎的
	 * 两种标注（有没有降级），底层能力完全一样。
	 *
	 * 为什么必须归一：判断"这条路是不是已经确认不通"时若按字面比，
	 * 只把 `webspeech` 记进死名单、当前引擎却是 `webspeech-fallback` 时
	 * 就认不出，回退时又会把死引擎选回来。
	 * @param name - 引擎名。
	 * @returns 族名。
	 */
	engineFamily(name) {
		return String(name).replace(/-fallback$/, "");
	}

	/** 记下"这个引擎在这台机器上不可用"，供回退时跳过（按族归一）。 */
	markEngineDead(name) {
		this.deadEngines.add(this.engineFamily(name));
	}

	/**
	 * 从"已确认不可用"的引擎换到一条可用的路。
	 *
	 * 为什么需要它：`detectEars()` 在探测失败时会回退到
	 * `webSpeechAvailable() ? "webspeech" : ...` —— 只看**浏览器有没有这个 API**，
	 * 不看它**能不能真的工作**。于是受限网络下会出现"从 ears 退回 webspeech、
	 * 而 webspeech 恰好就是那个连不上服务的" —— 回退到一个已知坏掉的引擎，
	 * 用户再说话又是同一条报错。
	 *
	 * 候选按可靠性排序：dsh-ears（多后端，确认可用才选）→ 上游 HTTP → 其余。
	 * @returns 是否真的换了。
	 */
	tryFallbackFromDeadEngine() {
		if (!this.deadEngines.has(this.engineFamily(this.snapshot.engine))) return false;
		// `ears` 的可否用是异步探测出来的，这里只能信 `earsAvailable` 这个结论；
		// 贸然切过去会与 `detectEars()` 的失败回退形成来回横跳。
		if (this.earsAvailable && !this.deadEngines.has("ears")) {
			this.swapEngine("ears");
			return true;
		}
		if (this.speechAvailable && !this.deadEngines.has("sensevoice")) {
			this.swapEngine("sensevoice");
			return true;
		}
		for (const name of ["http", "http-fallback", "webspeech", "webspeech-fallback"]) {
			if (this.deadEngines.has(this.engineFamily(name))) continue;
			if (!this.engineUsable(name)) continue;
			this.swapEngine(name);
			return true;
		}
		return false;
	}

	/**
	 * 某个引擎"看起来能用吗"（纯本地判据，不打网络）。
	 * @param name - 引擎名。
	 * @returns 是否可用作回退目标。
	 */
	engineUsable(name) {
		if (this.deadEngines.has(this.engineFamily(name))) return false;
		if (name === "webspeech" || name === "webspeech-fallback") return webSpeechAvailable();
		if (name === "http" || name === "http-fallback") return this.config.asr.httpReady && httpAsrAvailable();
		if (name === "ears") return this.earsAvailable === true;
		if (name === "sensevoice") return this.speechAvailable === true;
		return false;
	}

	/** 释放所有资源。 */
	dispose() {
		this.disposed = true;
		this.stopReportPolling();
		clearTimeout(this.idleTimer);
		clearTimeout(this.noticeTimer);
		clearTimeout(this.echoTimer);
		// V2.4.8：工单计时器必须一起清掉。漏掉它有两个后果 ——
		// ① node 里跑回归时进程**不退出**（未清理的 `setTimeout` 会一直挂住
		// 事件循环，`node --test` 只能靠超时杀进程，输出还可能被缓冲吞掉）；
		// ② 浏览器里 dispose 之后计时器仍会醒来跑一次 `expireWorkOrder`，
		// 对着一个已经释放的控制器读状态、发通知。
		clearTimeout(this.orderTimer);
		this.orderTimer = null;
		// V2.5：结果确认的窗口计时器同理，而且窗口长达 10 分钟 ——
		// 漏清的后果比工单那一个更重：`node --test` 跑客户端回归时，
		// 每个用真 `VoiceController` 的用例都会留下一个十分钟后才醒的
		// 定时器，`node --test` 的进程退出**永远等不到**（表现为整轮
		// 回归卡死到超时，输出还被缓冲吞掉，看起来像"测试跑了但没结果"）。
		clearTimeout(this.taskConfirmTimer);
		this.taskConfirmTimer = null;
		this.pendingTaskConfirm = null;
		// 需求变更：追加挂起的计时器同理。**每个新增定时器都必须在这里清掉**
		// ——漏一个的后果是 `node --test` 的进程永远不退出（本轮回归卡死到
		// 超时，输出还被缓冲吞掉，看起来像"测试跑了但没结果"）。这是踩过的坑。
		clearTimeout(this.appendTimer);
		this.appendTimer = null;
		this.pendingAppend = null;
		this.turnGate.dispose();
		this.engine.stop();
		this.speaker.cancel();
		// 先释放问答桥再释放会话：桥持有会话投影的订阅，反过来会留下
		// 一个指向已释放 binding 的回调（下次变更时在里面读空值）。
		this.questions.dispose();
		this.session.dispose();
		this.listeners.clear();
	}
}
