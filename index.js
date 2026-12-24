/**
 * 「壹号」语音助手 —— DSH bundle 插件（宿主半）。
 *
 * ## 这个插件解决什么
 *
 * 让 DeepSeek Harness 从「打字对话」变成「对着电脑说话」：
 * 常驻待机 → 喊「壹号」唤醒 → 说话 → 自动润色 → 进入会话 → 念出回答；
 * 静默 1 分钟自动休眠，休眠后由提示音或 agent 消息唤醒。
 *
 * ## 宿主半 / 客户端半怎么分工
 *
 * | 职责 | 半边 | 原因 |
 * |---|---|---|
 * | 麦克风、唤醒词、播报 | 客户端 | 音频设备在浏览器里 |
 * | 状态机、休眠计时、字幕 | 客户端 | 全部是本地交互状态 |
 * | 会话写入、事件订阅 | 客户端 | 走 DSH 官方 `ctx.sessions` |
 * | 转录润色 | **宿主** | 复用 DSH 已配模型，不必再配 key |
 * | ASR/TTS 上游代理 | **宿主** | 密钥不外泄、绕开 CORS |
 *
 * ## 为什么配置要走 `index-inject`
 *
 * 客户端 bundle 的 `apply(ctx, config)` 拿到的是**客户端侧**配置，
 * 而 `cordis.patch.yml` 写的是插件级配置；两者不通。宿主半用
 * `webserver/index-inject` 把归一化后的安全配置编成
 * `<script>globalThis["…"] = {…}</script>` 塞进首帧，
 * 客户端 bundle 求值时即可读到 —— 比等一次 HTTP 往返早一帧，
 * 界面不会出现"先渲染默认值再跳变"的闪烁。
 *
 * ## 失败策略
 *
 * 没有 `webServer`（纯 CLI 场景）时**整段宿主职责跳过、插件照常加载**：
 * 客户端半此时会自检发现拿不到配置，退化为手动热键模式而不是崩溃。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clientConfig, normalizeConfig } from "./lib/config.js";
import { API_PREFIX, installApiRoutes } from "./lib/routes.js";
import { installAvatarRoutes } from "./lib/avatars.js";
import { agentInfo, ensurePersistentAgent } from "./lib/agent.js";
import { ensureWorkerAgents } from "./lib/workers.js";
import { describeExpertSkills, loadSkillCatalog } from "./lib/skills.js";
import { createDelegationHub } from "./lib/delegation.js";
import { createInteractionHub } from "./lib/interactions.js";
import { createExpertManager, defaultExpertDir, expertDirFromConfig } from "./lib/expert-manager.js";
import { createExpertSessionStore } from "./lib/expert-sessions.js";
import { createSessionManager } from "./lib/session-manager.js";
import { labelAgentSession, registerGlobalMemory, registerTaskMemory, ensureSessionNotArchived } from "./lib/identity.js";
import { PLUGIN_VERSION } from "./lib/version.js";
import { createLocalAsr } from "./lib/asr/runtime.js";
import { createLocalTts } from "./lib/tts-local.js";
import { describeEnvDeclarations } from "./lib/env-check.js";
import { createTaskStore } from "./lib/task-store.js";
import { registerTaskQueryTool } from "./lib/task-db-tool.js";
import { registerExpertSessionTool } from "./lib/expert-session-tool.js";
import { registerExpertDelegateTool } from "./lib/expert-delegate-tool.js";

/** 插件名（fiber 诊断与日志前缀）。 */
export const name = "dsh-voice-assistant";

/**
 * 专家回报状态用的 CLI 绝对路径（`lib/task-status-cli.mjs`）。
 *
 * ## 为什么必须算成绝对路径，不能写相对路径
 *
 * 这条路径会被拼进**环境准备任务书**交给专家，而专家的工作目录是它自己的
 * （可能是某个项目目录、也可能是别的地方）—— 相对路径 `lib/task-status-cli.mjs`
 * 在专家那边几乎必然不存在。绝对路径才是"在哪里都能调起来"的形态。
 *
 * 从 `import.meta.url` 推：`index.js` 与 `lib/` 同根（见 task-store.js 的
 * `PROJECT_ROOT`，同一套算法）。
 *
 * @returns CLI 的绝对路径。
 */
function taskStatusCliPath() {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "task-status-cli.mjs");
}

/**
 * 软依赖：`webServer` 存在才装宿主职责。
 * 不写成硬 `inject`，是为了在无 Web 载体的 profile 里也能安全加载。
 */
export const inject = [];

/** 下发给客户端半的全局变量名。 */
const CLIENT_CONFIG_GLOBAL = "__VOICE_ASSISTANT_CONFIG__";

/**
 * V1.8：把会话注册表压成 health 可见的精简视图 —— 只报会话元信息与摘要条数，
 * 不下发摘要正文（那是给模型注入用的，塞进 health 既占带宽又无意义）。
 * V2.4：补 `status`（活跃/挂起/完结）—— 需求④的状态机要能从健康面看到。
 */
function summarizeSessions(all) {
	const out = {};
	for (const [workerId, view] of Object.entries(all ?? {})) {
		out[workerId] = {
			sessions: (view.sessions ?? []).map((s) => ({
				sessionId: s.sessionId,
				label: s.label,
				status: s.status,
				active: s.active,
			})),
			activeSessionId: view.activeSessionId ?? "",
			digestCount: (view.digest ?? []).length,
		};
	}
	return out;
}

/**
 * 插件主体。
 * @param ctx - 宿主 Cordis 上下文。
 * @param config - `cordis.patch.yml` 中 `voice-assistant` 条目的 `config`。
 */
export function apply(ctx, config = {}) {
	// V2.2：专家定义唯一真相源是目录 JSON（~/.dsh/voice-assistant/experts）。
	// 用户没显式配 expertDirs 时，把默认目录补进配置：这样管理接口 add/remove
	// 写入的 JSON 与配置扫描的目录永远是同一个，不会出现"文件写了、运行时却
	// 读不到"的双源漂移（需求①③）。effectiveConfig 同时作为 expertManager 的
	// originalConfig，保证 applyChanges() 重扫时口径一致。
	const rawRouting =
		config !== null && typeof config === "object" && !Array.isArray(config) &&
		config.routing !== null && typeof config.routing === "object"
			? config.routing
			: {};
	const hasExplicitDirs =
		(Array.isArray(rawRouting.expertDirs) && rawRouting.expertDirs.length > 0) ||
		(typeof rawRouting.expertDir === "string" && rawRouting.expertDir.trim() !== "");
	const effectiveConfig = hasExplicitDirs
		? config
		: { ...(config ?? {}), routing: { ...rawRouting, expertDirs: [defaultExpertDir()] } };
	const normalized = normalizeConfig(effectiveConfig);

	/**
	 * V2.1：自包含本地识别服务。模型与原生包都在本项目内（vendor/ + .data/asr/），
	 * 不再依赖 dsh-ears / voice-input-bundle 是否安装。推理是懒启动的，
	 * 这里只建对象、不加载 addon，所以不影响 DSH 启动耗时。
	 */
	const localAsr = createLocalAsr(normalized, ctx.logger);
	ctx.effect(() => () => localAsr.dispose(), "voice-assistant: 内置识别服务生命周期");
	/**
	 * 本机 WAV 语音合成（Windows SAPI5 常驻子进程，懒启动）：
	 * 让浏览器走 AudioContext 播放语音，从而激活 Chromium WebRTC AEC3 并喂入精确参考波形给信号级回音相减。
	 */
	const localTts = createLocalTts(ctx.logger);
	ctx.effect(() => () => localTts.dispose(), "voice-assistant: 本机 WAV TTS 生命周期");
	if (normalized.asr.local.enabled && (normalized.asr.engine === "sensevoice" || normalized.asr.engine === "auto")) {
		// 非阻塞后台预热：消除第一句说话时加载 SenseVoice 模型的冷启动卡顿。
		void localAsr.warmup("sensevoice");
	}

	/**
	 * V2.5（需求变更）：环境准备**归专家**，宿主不再代跑检测。
	 *
	 * ## 为什么这里什么都不建了
	 *
	 * 旧版在这里建一个 `envChecker`，供 `/delegate` 在派单前代跑专家声明的
	 * 检测命令。用户裁定「环境检测/安装是专家在干活之前做的准备工作，
	 * 由专家来填写和更新这个状态」之后，这套宿主闸整个去掉了：
	 *
	 * - 专家是 LLM agent，它自己知道**什么时候**该准备（可能接手任务后
	 *   先看一眼数据规模再决定装什么）；
	 * - 它也比宿主**更清楚缺什么**（`install` 写一条命令表达不完这份知识）；
	 * - 失败时不再"派单被拦、用户啥也听不到"，而是落 `env_failed`，
	 *   用户问进度能听到。
	 *
	 * 宿主现在只做两件事：派单时把**环境准备任务书**拼进正文（含回报命令，
	 * 见 delegation.js），以及在 health 里如实报告"哪些专家声明了环境"
	 * （`describeEnvDeclarations`，见下面的 health 段）。
	 */

	/**
	 * V2.5：任务库（SQLite 持久化，需求 1）。
	 *
	 * ## 为什么建在这里、失败怎么办
	 *
	 * 任务库是**增强**：它让"任务跑到哪一步了"能跨重启追溯（需求 2），
	 * 但语音助手的核心链路（听懂 → 派单 → 汇报）不依赖它。所以建库失败
	 * （磁盘满、`node:sqlite` 不可用、文件被占）**绝不能**让整个插件挂掉 ——
	 * 那会把"记录能力缺失"升级成"助手完全不能用"。
	 *
	 * 兜底为 `null`：`delegation` 与 `routes` 都已按"tasks 为 null 时行为
	 * 与 V2.4 完全一致"来接（见 delegation.js 的 `tasks` 选项注释）。
	 *
	 * ## 为什么不用 `.catch()` 吞掉
	 *
	 * 库建不起来必须**在日志里说清楚**（含文件路径），否则用户只会发现
	 * "问进度助手说不知道"，而根因（比如目录只读）无从查起。
	 */
	let taskStore = null;
	try {
		taskStore = createTaskStore({ logger: ctx.logger });
		ctx.logger?.info?.(`voice-assistant: 任务库已打开（${taskStore.file}）`);
	} catch (error) {
		ctx.logger?.warn?.(
			`voice-assistant: 任务库打开失败，任务不做持久化（其余功能不受影响）—— ${String(error?.message ?? error)}`,
		);
		taskStore = null;
	}
	ctx.effect(
		() => () => {
			try {
				taskStore?.close?.();
			} catch {
				// 已关闭。
			}
		},
		"voice-assistant: 任务库生命周期",
	);

	/**
	 * 专家技能目录（需求①）：一次性扫盘，把"专家会做什么"查清楚。
	 *
	 * 扫盘失败（技能目录读不到）不让插件挂掉：`loadSkillCatalog` 内部对每个
	 * 根目录都容错，最坏情况是空目录 —— 那样专家没有技能，但仍能建起来、
	 * 仍能对话。缺失情况在 health 里由各 worker 的 `skills.missing` 暴露。
	 */
	const skillCatalog = loadSkillCatalog();
	ctx.logger?.info?.(
		`voice-assistant: 技能目录已加载（${skillCatalog.skills.size} 个技能；内置 ${skillCatalog.builtinDir}，用户 ${skillCatalog.userDir}）`,
	);
	for (const source of skillCatalog.sources) {
		if (source.from === "user-shadowed") {
			// 与内置技能同名 → 被内置的盖住。必须说出来，否则用户改了同名文件
			// 却发现"没生效"，会以为是缓存问题。
			ctx.logger?.warn?.(
				`voice-assistant: 用户技能「${source.name}」与内置技能同名，已被内置版本覆盖（内置优先）`,
			);
		}
	}

	/** 专家来源合并的问题（写坏的 JSON 等）：必须在启动日志里可见。 */
	for (const problem of normalized.routing.problems ?? []) {
		ctx.logger?.warn?.(`voice-assistant: 专家来源有问题（已跳过）—— ${problem}`);
	}

	/**
	 * 互动中枢（需求④）：旁听会话事件，把权限审核与模型提问按时间入队；
	 * 结果汇报也并进**同一条流**（见下面 delegation 的 `onReport`）。
	 */
	const interactions = createInteractionHub(ctx, normalized);
	ctx.effect(() => () => interactions.dispose(), "voice-assistant: 互动中枢生命周期");

	/**
	 * 委托中枢（V1.3）：router 提交任务 → worker 后台执行 → 要点汇总入队 →
	 * 客户端按完成先后播报。构造时还没有 worker agent（异步建），由建好的
	 * 结果回调里 `addWorker()` 注册；事件监听在根 ctx 上，插件卸载时释放。
	 *
	 * `onReport` 是需求④的接线：每次汇报额外交给互动中枢排队，这样
	 * "审批 / 提问 / 汇报"三类在客户端是**同一条按时间的流**。
	 */
	/**
	 * V1.8：专家会话注册表（数据层）与管理中枢（运行层）。
	 * sessionManager 在委托中枢之后构造，但委托中枢的记忆回调通过闭包延迟引用它
	 * （派单发生在启动完成之后，届时变量已就绪）。
	 */
	let sessionManager = null;
	const sessionStore = createExpertSessionStore(expertDirFromConfig(normalized));
	for (const problem of sessionStore.reload()) {
		ctx.logger?.warn?.(`voice-assistant: 会话注册表问题（已按空表处理）—— ${problem}`);
	}
	const delegation = createDelegationHub(ctx, normalized, {
		onReport: (entry) => interactions.pushReport(entry),
		// 记忆分层：派单时取该专家跨会话摘要；完成时回写要点。
		getDigest: (workerId) => (sessionManager ? sessionManager.digestText(workerId) : ""),
		onDigest: (workerId, entry) => {
			if (sessionManager) sessionManager.appendDigest(workerId, entry);
		},
		/**
		 * V2.5 任务持久化：给了它之后每次派单都落库并全程推进状态
		 * （`env_checking`/`env_ok` → `running` → `run_done`/`run_failed`）。
		 * 库建不起来时传 `null`，行为退回 V2.4 的纯内存。
		 */
		tasks: taskStore,
		/**
		 * 需求变更：环境准备任务书里要**带上专家回报状态的命令**。
		 * 专家跑在沙箱里、不知道宿主的端口与文件路径，所以这两条路径由
		 * 宿主给出（都是进程内的确定事实）：
		 * - `nodePath`：当前 Node 可执行文件（`process.execPath`）；
		 * - `cliPath`：`lib/task-status-cli.mjs` 的绝对路径。
		 */
		nodePath: process.execPath,
		cliPath: taskStatusCliPath(),
	});
	ctx.effect(() => () => delegation.dispose(), "voice-assistant: 委托中枢生命周期");

	/** worker id → 展示名（委托汇报要用真人可读的「阿码」而不是 `coder`）。 */
	const workerLabel = (id) => normalized.routing.workers.find((worker) => worker.id === id)?.label ?? id;

	/** 常驻 agent 的运行态（get/create 之间为 pending）。 */
	let agentRef = null;
	/** 常驻 agent 的最近一次失败原因（排障用，health 可见）。 */
	let agentError = "";
	/** 全局记忆是否已注册（health 可见）。 */
	let memoryActive = false;
	/**
	 * 任务进度段是否已注册（V2.5 需求 2，health 可见）。
	 *
	 * 与 `memoryActive` 分开记：这两段可以由不同原因失效（前者是配置没开，
	 * 后者常见的是任务库没建起来）。合成一个布尔值后，用户看到"记忆没生效"
	 * 就无从判断该去改配置还是去修磁盘权限。
	 */
	let taskMemoryActive = false;
	/** 任务进度段没生效的原因（health 可见；生效时为空串）。 */
	let taskMemoryReason = "";
	/** 常驻会话的标注是否已写入（health 可见）。 */
	let labeled = false;
	/**
	 * 归档自愈的结果（health 可见）。
	 *
	 * 常驻会话一旦躺在 `workspaceRegistry.archivedSessionIds` 里，本 profile 的
	 * `ArchivedSessionGate` 会让**每一轮** `agent/pre-step` 被 reject，于是
	 * `turn/end` 恒为 `{"kind":"blocked"}`、永远不发起模型请求。而提交本身是
	 * 成功的（`prompt()` 返回 `{ok:true}`），所以界面上**看不出任何异常**。
	 * 详见 lib/identity.js 的 `ensureSessionNotArchived`。
	 */
	let archivedFix = null;
	/**
	 * Worker 专家 agent 的建立结果（health 与路由层共用；`routing.enabled`
	 * 为假时恒为空数组 = 两层架构关闭）。
	 */
	let workersStatus = [];
	/** Worker 层整体失败原因（catch 必须留可见结论，否则真实错误被日志吞掉）。 */
	let workersError = "";
	/**
	 * V1.7：agentLoop scope 的引用。管理接口热更新时要建新专家的常驻 agent，
	 * 必须复用启动时的同一 scope —— 在 `ctx.inject(["agentLoop"], scope => …)`
	 * 回调里赋值（见下方），getScope 供 expert-manager 取用。
	 */
	let agentLoopScope = null;
	/** V1.7：专家管理中枢（apply 稍后构造，API 路由注册前就绪）。 */
	let expertManager = null;
	/**
	 * 根 agent 的 preset 挂载结果（坑十三：不挂 preset 的 agent 没有文件/命令
	 * 工具；health 可见，`{mounted,id?|reason?}`）。
	 */
	let presetStatus = null;
	/** 根 agent 只读任务库查询工具（`query_tasks`）挂载结果（health 可见）。 */
	let taskDbToolStatus = null;
	/** 根 agent 新开专家会话工具（`open_expert_session`）挂载结果（health 可见）。 */
	let expertSessionToolStatus = null;
	/** 根 agent 专家任务投递工具（`delegate_task`）挂载结果（health 可见）。 */
	let expertDelegateToolStatus = null;

	/**
	 * 宿主自省：客户端据此判断"这条能力到底可用不可用"，而不是先请求再失败。
	 * 每次调用都重新读一遍，因为 agent 的状态是活的（idle/running）。
	 */
	const state = () => {
		const llm = ctx.get("llm");
		const defaultModel = ctx.get("agentDefaultModel");
		const selection = typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : undefined;
		const polishModel =
			normalized.polish.provider !== "" && normalized.polish.model !== ""
				? `${normalized.polish.provider}/${normalized.polish.model}`
				: selection
					? `${selection.provider}/${selection.model}`
					: "";
		return {
			version: PLUGIN_VERSION,
			agent: agentInfo(agentRef?.agent ?? null),
			agentError,
			/** preset 挂载结果（`{mounted,id}` 或 `{mounted:false,reason}`）。 */
			preset: presetStatus,
			/** 常驻助手只读任务库查询工具挂载结果（`{registered,name,reason}`）。 */
			taskDbTool: taskDbToolStatus,
			/** 常驻助手新开专家会话工具挂载结果（`{registered,name,reason}`）。 */
			expertSessionTool: expertSessionToolStatus,
			/** 常驻助手专家任务投递工具挂载结果（`{registered,name,reason}`）。 */
			expertDelegateTool: expertDelegateToolStatus,
			memoryActive,
			labeled,
			/** 归档自愈：`{checked,archived,lifted,reason}` 或 null（未跑）。 */
			archivedFix,
			/** 两层架构：路由开关 + worker 专家清单及各自就绪状态。 */
			routing: {
				enabled: normalized.routing.enabled,
				error: workersError,
				// 专家来源合并的问题（写坏的 JSON 等）—— 用户自己添加专家后
				// 最需要看到的就是这个：写坏了要能立刻发现，而不是"没生效"。
				problems: (normalized.routing.problems ?? []).slice(),
				// 只下发可 JSON 化的字段 —— worker 结果里带 agent 实例引用
				// （V1.3 委托用），直接塞进 health 会序列化失败或泄漏内部对象。
				workers: workersStatus.map((row) => ({
					id: row.id,
					ok: row.ok,
					source: row.source,
					model: row.model,
					error: row.error,
					archivedFix: row.archivedFix,
					workspaceAttach: row.workspaceAttach ?? null,
					preset: row.preset,
					/** 技能声明与可用性（需求①：专家掌握哪些流程）。 */
					skills: row.skills ?? null,
				})),
			},
			/** 技能目录概览（需求①：专家能力从哪来、用户目录在哪）。 */
			skills: {
				total: skillCatalog.skills.size,
				names: [...skillCatalog.skills.keys()],
				builtinDir: skillCatalog.builtinDir,
				userDir: skillCatalog.userDir,
				sources: skillCatalog.sources.map((source) => ({ ...source })),
			},
			/** 需求④：互动流自省（旁听几个会话、最近几条）。 */
			interactions: interactions.state(),
			/** V1.3 委托中枢自省（worker 数、在途任务、汇报游标）。 */
			delegation: delegation.state(),
			/** V1.8 专家会话注册表（每专家的会话列表 + 活跃会话 + 摘要条数）。 */
			sessions: sessionStore ? summarizeSessions(sessionStore.list()) : {},
			/** V2.1 内置识别：静态自省（模型是否校验通过走 /asr/status，避免 health 里哈希几百 MB）。 */
			asrLocal: localAsr.state(),
			/** 本机 WAV TTS 自省（供信号级回音消除参考通路）。 */
			ttsLocal: localTts.status(),
			/**
			 * V2.5（需求变更）环境自省：**哪些专家声明了环境、各自要准备什么**。
			 *
			 * 不再报"缓存命中了没有""跑过几次" —— 那些概念随宿主闸一起删掉了
			 * （见 env-check.js）。现在真正有价值的排障信息是声明内容：用户
			 * 说"某专家的环境老是装不上"时，第一件事就是确认它声明了什么。
			 *
			 * `mode: "expert"` 是显式标记，让人一眼看出环境检测**归专家**
			 * （而不是从"没有某个字段"去推断）。
			 */
			envCheck: describeEnvDeclarations(normalized.routing.workers),
			/**
			 * V2.5 任务库自省：库文件、总条数、未了结条数。
			 *
			 * `null` 表示**没建起来**（磁盘/权限问题）—— 与"建起来了但库里空"
			 * 是两回事，health 必须能分辨：前者要修环境，后者只是还没派过活。
			 */
			tasks: taskStore === null ? null : taskStore.state(),
			capabilities: {
				polishAvailable: typeof llm?.stream === "function" && polishModel !== "",
				polishModel,
				localAsrEnabled: normalized.asr.local.enabled,
				asrHttpReady: normalized.asr.http.baseURL !== "",
				ttsHttpReady: normalized.tts.http.baseURL !== "",
				ttsLocalReady: localTts.available === true,
				agentAvailable: agentRef !== null,
				memoryActive,
				/** V2.5 需求 2：任务进度段是否进了助手上下文（`false` 时看 reason）。 */
				taskMemory: { active: taskMemoryActive, reason: taskMemoryReason },
				/** 只读任务库查询工具是否已挂到常驻助手（按需查库组织回答）。 */
				taskDbTool: taskDbToolStatus,
				/** 新开专家会话工具是否已挂到常驻助手。 */
				expertSessionTool: expertSessionToolStatus,
				/** 专家任务投递工具是否已挂到常驻助手。 */
				expertDelegateTool: expertDelegateToolStatus,
			},
			sleep: { idleTimeoutMs: normalized.sleep.idleTimeoutMs, keepWakeWord: normalized.sleep.keepWakeWord },
			wake: { word: normalized.wake.word, aliases: normalized.wake.aliases },
		};
	};

	// V1.7：专家管理中枢。组装在 apply 顶层、API 注册前，确保 routes 拿到的是
	// 同一个实例。`effectiveConfig`（补过默认专家目录的原始配置）用于重扫目录；
	// normalized 的 routing.workers 数组会被原地更新，routes.js / clientConfig
	// 持有的引用因此自动看到最新清单。
	expertManager = createExpertManager({
		originalConfig: effectiveConfig,
		normalized,
		delegation,
		skillCatalog,
		getScope: () => agentLoopScope,
		ctx,
		dir: expertDirFromConfig(normalized),
		onWorkerBuilt: (row) => {
			// V1.8：同一专家多会话以 id::sessionId 为键，避免互相覆盖。
			const key = (item) => `${item.id}::${item.sessionId ?? ""}`;
			workersStatus = [...workersStatus.filter((item) => key(item) !== key(row)), row];
		},
		onWorkerRemoved: (id) => {
			workersStatus = workersStatus.filter((item) => item.id !== id);
		},
		// V2.2：目录 JSON 是唯一真相源。删专家时清会话；手工增删 JSON 时
		// watcher 自动重扫并同步运行时（agent/delegation/health）。
		sessionStore,
		logger: ctx.logger,
	});
	// 目录监听生命周期跟随插件卸载。
	ctx.effect(() => () => expertManager?.stopWatching?.(), "voice-assistant: 专家目录监听生命周期");
	// V2.2：启动监听。手工往目录丢/删/改 JSON 也会实时同步花名册与 agent 运行时。
	expertManager.startWatching();

	// V1.8：会话管理中枢（开/切/关会话 + 记忆摘要），HTTP 与语音命令共用。
	sessionManager = createSessionManager({
		store: sessionStore,
		normalized,
		delegation,
		skillCatalog,
		getScope: () => agentLoopScope,
		ctx,
		workerOf: (id) => normalized.routing.workers.find((w) => w.id === id) ?? null,
		onSlotBuilt: (row) => {
			const key = (item) => `${item.id}::${item.sessionId ?? ""}`;
			workersStatus = [...workersStatus.filter((item) => key(item) !== key(row)), row];
		},
		onSlotRemoved: ({ id, sessionId }) => {
			workersStatus = workersStatus.filter((item) => !(item.id === id && item.sessionId === sessionId));
		},
		logger: ctx.logger,
	});

	ctx.logger?.info?.(
		`voice-assistant: 宿主半已就绪（唤醒词「${normalized.wake.word}」，休眠 ${Math.round(normalized.sleep.idleTimeoutMs / 1000)}s，API ${API_PREFIX}，专家 ${normalized.routing.workers.length} 位）`,
	);

	// 0) 全局记忆：注册在**根作用域**的 prompt 段，对 DSH 全部会话生效。
	//
	//    「隐藏常驻会话」在 DSH 里没有安全实现（归档会让助手哑掉、subagent 标记
	//    会让会话连不上，详见 lib/identity.js 的对照表），所以需求 ① 的落点是
	//    两件不损坏功能的事：**给常驻会话一个可辨识的标题**（下面）+ **把记忆
	//    做成全局的**（这里）。后者正交于会话可见性，是真正"一直存在、记得住"的部分。
	//
	//    这里必须用 `ctx`（根上下文）而不是某个子 scope：`systemPrompt.section()`
	//    按**调用时服务所在的 ctx**决定作用域，根 ctx 注册才是全局。
	{
		const memory = registerGlobalMemory(ctx, normalized);
		memoryActive = memory.active;
		if (memory.active) {
			ctx.logger?.info?.(
				`voice-assistant: 全局记忆已注册（order ${memory.order}，${normalized.memory.text.length} 字），对全部会话生效`,
			);
		} else if (normalized.memory.global) {
			ctx.logger?.warn?.(
				"voice-assistant: memory.global 已开启但未生效 —— 要么 memory.text 为空，要么 systemPrompt 服务不可用",
			);
		}
	}

	// 0.1) 任务进度段（V2.5 需求 2）：让助手**自己知道**每件活在哪个状态上。
	//
	//      为什么不复用 `/tasks` 接口：根助手的 preset 是 `none`（V2.4.5 刻意
	//      收窄），它没有文件/命令工具，也就没有发 HTTP 的能力。用户问
	//      「我那个活跑到哪了」，助手要答得上来，进度就必须**已经在它的上下文里**。
	//
	//      注册在同一个根 ctx（理由同上一段）。段文本是**函数**形式，每次组装
	//      系统提示时现读库 —— 任务状态每分钟都可能变，静态文本必然过期。
	{
		const taskMemory = registerTaskMemory(ctx, normalized, { taskStore });
		taskMemoryActive = taskMemory.active;
		taskMemoryReason = taskMemory.reason ?? "";
		if (taskMemory.active) {
			ctx.logger?.info?.("voice-assistant: 任务进度段已注册（每次组装现读任务库）");
		} else if (taskMemory.reason === "store-unavailable") {
			// 库没建起来时**不报警**：这跟"磁盘只读"是同一个原因，上面已经
			// 用一条 warn 说清楚了路径与错误。重复报只会让日志更难读。
		} else if (taskMemory.reason !== "disabled") {
			ctx.logger?.warn?.(`voice-assistant: 任务进度段未注册 —— ${taskMemory.reason}`);
		}
	}

	// 0) 常驻 agent：DSH 启动即存在，不依赖任何 UI 会话。
	//    软注入 `agentLoop`（而不是更早出现的 `agents` 注册表）：dsh-agent-loop
	//    挂起该服务时创建工厂必然已注册，避开 "no agent factory registered" 的
	//    启动时序窗。服务缺席（精简 profile）时插件照常加载，客户端发现
	//    agentAvailable=false 并退回「专用会话」模式。
	if (normalized.agent.enabled) {
		ctx.inject(["agentLoop"], (scope) => {
			// V1.7：保存 scope 供管理接口热更新时建新专家 agent。
			agentLoopScope = scope;
			let settled = false;

			// 0.5) Worker 专家 agent（两层架构的第二层）。与根 agent 并行建立：
			//      互不依赖（各自独立 session），且单个 worker 失败不连坐。
			//      路由关闭时清单纯占位（general 指向根 agent，无需建）。
			if (normalized.routing.enabled) {
				// V1.8：先给每位专家在注册表里确保一个默认会话（沿用其定义里的
				// sessionId，兼容旧会话记忆），再按注册表展开多会话建 agent。
				for (const worker of normalized.routing.workers) {
					if (worker.id === "general") continue;
					const ensured = sessionStore.ensureDefault(worker);
					if (ensured.changed) {
						scope.logger?.info?.(`voice-assistant: 专家「${worker.label}」默认会话已登记（${ensured.session.sessionId}）`);
					}
				}

				ensureWorkerAgents(ctx, scope, normalized, normalized.routing.workers, (row) => {
				// 逐项上报：worker 层若卡在某一个 agent 上，health 里仍能看见
				// 已经完成的前几位，不会只剩一个空数组让人无从下手。
				// V1.8：键改成 id::sessionId。
				const key = (item) => `${item.id}::${item.sessionId ?? ""}`;
				workersStatus = [...workersStatus.filter((item) => key(item) !== key(row)), row];
				}, skillCatalog, (worker) => {
					if (worker.id === "general") return [];
					const view = sessionStore.listFor(worker.id);
					return view.sessions.map((s) => ({
						sessionId: s.sessionId,
						label: s.label,
						// V2.4：只有注册表里那个活跃会话才算 active（挂起/完结的
						// 会话照样建 agent 保持热实例，但不接任务）。
						active: s.sessionId === view.activeSessionId,
					}));
				})
					.then((results) => {
						workersStatus = results;
						// V1.8：把每个会话 slot 注册进委托中枢（带 sessionId + active）。
						for (const row of results) {
							if (row.agent !== undefined && row.agent !== null) {
								delegation.addWorker({
									id: row.id,
									label: workerLabel(row.id),
									sessionId: row.sessionId ?? "",
									active: row.active !== false,
									agent: row.agent,
								});
							}
						}
						const ready = results.filter((row) => row.ok === true).length;
						const total = results.filter((row) => row.id !== "general").length;
						scope.logger?.info?.(
							`voice-assistant: worker 专家层就绪（${ready}/${total} 可用${total === ready ? "" : "，未就绪的路由会跳过"}），委托中枢已登记 ${delegation.workers.size} 个会话 slot`,
						);
					})
					.catch((error) => {
						workersStatus = [];
						workersError = String(error?.message ?? error);
						scope.logger?.warn?.(
							`voice-assistant: worker 专家层建立失败（路由将全部落 general）—— ${workersError}`,
						);
					});
			}

			// V2.4.5：根 agent 用**独立的 rootPreset**（默认 none），专家仍用
			// normalized.agent.preset（standard）。助手只理解/分发/跟进/汇总，
			// 不给自己挂文件/命令工具；仅通过 `attachTools` 挂载三个受控作用域工具：
			// 1) `query_tasks`（只读查询 SQLite 任务数据库）；
			// 2) `open_expert_session`（查看或为指定专家新开活跃会话）；
			// 3) `delegate_task`（把任务正式投递到专家活跃会话或新开活跃会话并落库）。
			const rootConfig = { ...normalized, agent: { ...normalized.agent, preset: normalized.agent.rootPreset } };
			ensurePersistentAgent(scope, rootConfig, {
				attachTools: (agentCtx) => ({
					taskDb: registerTaskQueryTool(agentCtx, taskStore, {
						getWorkers: () => normalized.routing.workers,
					}),
					expertSession: registerExpertSessionTool(agentCtx, sessionManager, {
						getWorkers: () => normalized.routing.workers,
					}),
					expertDelegate: registerExpertDelegateTool(agentCtx, {
						delegation,
						sessionManager,
						getWorkers: () => normalized.routing.workers,
					}),
				}),
			})
				.then((result) => {
					settled = true;
					if (result === null) {
						agentError = "agents-registry-unavailable";
						scope.logger?.warn?.("voice-assistant: agents 注册表不可用，常驻 agent 未建立");
						return;
					}
				agentRef = result;
				presetStatus = result.preset;
				taskDbToolStatus = result.tools?.taskDb ?? null;
				expertSessionToolStatus = result.tools?.expertSession ?? null;
				expertDelegateToolStatus = result.tools?.expertDelegate ?? null;
				if (taskDbToolStatus?.registered === true) {
					scope.logger?.info?.(`voice-assistant: 常驻助手已挂只读任务库查询工具 ${taskDbToolStatus.name}`);
				} else if (taskDbToolStatus !== null) {
					scope.logger?.warn?.(
						`voice-assistant: 只读任务库查询工具未挂载（${taskDbToolStatus.reason || "unknown"}）`,
					);
				}
				if (expertSessionToolStatus?.registered === true) {
					scope.logger?.info?.(`voice-assistant: 常驻助手已挂专家会话工具 ${expertSessionToolStatus.name}`);
				} else if (expertSessionToolStatus !== null) {
					scope.logger?.warn?.(
						`voice-assistant: 专家会话工具未挂载（${expertSessionToolStatus.reason || "unknown"}）`,
					);
				}
				if (expertDelegateToolStatus?.registered === true) {
					scope.logger?.info?.(`voice-assistant: 常驻助手已挂专家任务投递工具 ${expertDelegateToolStatus.name}`);
				} else if (expertDelegateToolStatus !== null) {
					scope.logger?.warn?.(
						`voice-assistant: 专家任务投递工具未挂载（${expertDelegateToolStatus.reason || "unknown"}）`,
					);
				}
				if (result.preset?.mounted === true) {
					scope.logger?.info?.(`voice-assistant: 常驻 agent 已挂 preset「${result.preset.id}」（文件/命令工具可用）`);
				} else if (normalized.agent.rootPreset !== "none") {
					// 可见降级（与模型路由同一纪律）：能力缺失必须能从 health 看出来。
					// 默认 none 是**刻意的职责边界**，不是故障，别刷警告。
					scope.logger?.warn?.(
						`voice-assistant: rootPreset「${normalized.agent.rootPreset}」未挂上（${result.preset?.reason ?? "unknown"}）—— 助手将没有文件/命令工具`,
					);
				} else {
					scope.logger?.info?.("voice-assistant: 常驻 agent 未挂工具 preset（按需理解/分发，动手的活交给专家）");
				}
				scope.effect(() => () => result.dispose(), "voice-assistant: 常驻 agent 生命周期");
					// 给常驻会话打上可辨识的标题。DSH 没有安全的"隐藏会话"机制
					// （见 lib/identity.js 的对照表：归档会让助手哑掉、subagent 标记
					// 会让会话连不上），所以改为让它在侧边栏**一眼可辨**。
					// 放在这里而不是 create 时：resume 路径（重启后恢复）同样要标注，
					// 而且旧会话可能是在没有本功能时建的。
					// 异步且**不 await**：等标题服务上线可能要几百毫秒，没必要
					// 卡住后面的装配；写不上也不影响语音链路。
					labelAgentSession(scope, result.agent, normalized.session.label)
						.then((done) => {
							labeled = done;
							if (done) {
								scope.logger?.info?.(`voice-assistant: 常驻会话已标注为「${normalized.session.label}」`);
							}
						})
						.catch(() => {});

					// 归档自愈：常驻会话绝不能躺在归档集合里 —— 那样每一轮
					// `agent/pre-step` 都会被 `ArchivedSessionGate` reject，turn
					// 一开就结束（`reason:{"kind":"blocked"}`），而提交本身是成功的
					// （`prompt()` 返回 `{ok:true}`），界面上完全看不出问题。
					// 详见 lib/identity.js 的 `ensureSessionNotArchived`。
					//
					// ⚠️ 取 `workspaceRegistry` 必须走**独立的 `ctx.inject(…)`**，
					// 不能在只 inject 了 `agentLoop` 的 scope 上取，也不能在根 ctx
					// 上 `ctx.get(…)` —— Cordis 对**未声明 inject 的服务**访问是
					// 同步抛 `cannot get property "workspaceRegistry" without inject`，
					// 不是返回 undefined。被空 catch 吞掉后的现象是"自愈写了却
					// 完全没跑"（health 的 `archivedFix` 恒为 null）。真机踩过。
					//
					// 用独立 inject 还带来一个正确性好处：`dsh-workspace` 缺席的
					// 精简 profile 里，这段回调压根不会执行，不会误报"服务不可用"。
					ctx.inject(["workspaceRegistry"], (archiveScope) => {
						ensureSessionNotArchived(archiveScope, result.agent.id)
							.then((outcome) => {
								archivedFix = outcome;
								if (outcome.lifted) {
									scope.logger?.warn?.(
										`voice-assistant: 检测到常驻会话在归档集合里（这会让助手彻底哑掉：每轮 turn 都是 blocked）—— 已自动解除归档（session ${result.agent.id}）`,
									);
								} else if (outcome.checked && outcome.archived) {
									// 查出归档、但摘不掉（服务缺方法或写入失败）：
									// 这是会让助手"提交成功却永不出声"的状态，必须显式告警。
									scope.logger?.warn?.(
										`voice-assistant: 常驻会话被归档且未能解除（${outcome.reason}）—— 语音指令会提交成功但永远没有回答`,
									);
								}
							})
							.catch((error) => {
								// 绝不静默：这一次踩过 —— 异常被空 catch 吞掉后，
								// health 的 `archivedFix` 恒为 null，从外部完全看不出
								// 自愈压根没跑。把它落成一条可见的结论。
								archivedFix = { checked: false, archived: false, lifted: false, reason: `threw: ${String(error?.message ?? error)}` };
								scope.logger?.warn?.(`voice-assistant: 归档自愈执行异常 —— ${String(error?.message ?? error)}`);
							});
					});
					
					// 模型路由没落上是"turn 一开就报 no provider/model"的根因，
					// 必须在启动日志里显式暴露（否则只能靠 health 的 model 字段反查）。
					const route = result.selection === null ? "未解析到" : `${result.selection.provider}/${result.selection.model}`;
					scope.logger?.info?.(
						`voice-assistant: 常驻 agent 已就绪（${result.source}，session ${result.agent.id}，模型 ${route}${result.modelApplied ? "（已写入）" : "（!! 未写入，首个 turn 会失败）"}）`,
					);
					if (result.modelApplied !== true) {
						// 不阻断装配（用户可能稍后在界面上选模型），但把原因写进 health，
						// 免得排障时只看到一轮空 turn。
						agentError = result.selection === null ? "agent-model-unresolved" : "agent-model-not-applied";
						scope.logger?.warn?.(
							`voice-assistant: 常驻 agent 未拿到模型路由（${agentError}）—— 语音指令会立即失败退出。请确认 agentDefaultModel 已就绪，或在 voice-assistant.agent 里显式写 provider/model。`,
						);
					}
				})
				.catch((error) => {
					settled = true;
					agentError = String(error?.message ?? error);
					// stderr 直写：DSH 的插件 logger 不进 stdout，排障时 health 只能看到
					// 一行 message，这里把堆栈也落下来。
					process.stderr.write(
						`[voice-assistant] 常驻 agent 创建失败: ${error?.stack ?? String(error)}\n`,
					);
					scope.logger?.warn?.(
						`voice-assistant: 常驻 agent 创建失败 —— ${String(error?.message ?? error)}`,
					);
				});
			// 作用域卸载时若 ensure 仍在途，标记作废（结果丢弃即可，
			// registry.create 的 owner fiber 就是本作用域，会随卸载回滚）。
			scope.effect(
				() => () => {
					if (!settled) agentRef = null;
				},
				"voice-assistant: 常驻 agent 在途保护",
			);
		});
	}

	// 软解析 webServer：无 Web 载体时整段宿主职责不装。
	ctx.inject(["webServer"], (scope) => {
		// 1) 首帧配置下发。
		scope.effect(
			() =>
				scope.on("webserver/index-inject", (table) => {
					table.push({
						kind: "global",
						name: CLIENT_CONFIG_GLOBAL,
						value: clientConfig(normalized, state().capabilities),
					});
				}),
			"voice-assistant: 客户端配置下发",
		);

		// 2) 本机 API。注册失败（前缀冲突）只告警：语音球仍能工作，
		//    只是润色退化为规则清理、上游 ASR/TTS 不可用。
		try {
			const dispose = installApiRoutes(scope, normalized, state, delegation, interactions, expertManager, sessionManager, localAsr, taskStore, localTts);
			scope.effect(() => dispose, "voice-assistant: 本机 API");
		} catch (error) {
			scope.logger?.warn?.(`voice-assistant: API 路由注册失败，将退化为纯浏览器语音链路 —— ${error?.message ?? error}`);
		}

		// 2.5) 卡通形象素材（V1.6）。纯装饰路由：失败只影响图片显示，
		//      不连坐 API / 语音链路，所以单独 try、单独告警。
		try {
			const disposeAvatars = installAvatarRoutes(scope, API_PREFIX);
			scope.effect(() => disposeAvatars, "voice-assistant: 卡通形象素材");
		} catch (error) {
			scope.logger?.warn?.(`voice-assistant: 卡通素材路由注册失败，UI 将退回字母头像 —— ${error?.message ?? error}`);
		}
	});
}

export { normalizeConfig, clientConfig, API_PREFIX };
