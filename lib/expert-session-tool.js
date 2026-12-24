/**
 * 常驻语音助手的**专家会话管理工具**（`open_expert_session`）。
 *
 * ## 为什么给根助手这个作用域工具
 *
 * 根助手保持 `rootPreset: "none"`（不能写文件、不能跑 shell、不能改代码），
 * 但作为语音总调度，它需要两项明确授权的能力：
 *   1. `query_tasks`：只读查询任务工单数据库；
 *   2. `open_expert_session`：查看专家会话状态，或为指定专家新开一个**活跃会话**。
 *
 * 当用户用自然语言说「给病理专家新开一个会话」「帮小因开个专门做 EGFR 分析的新会话」
 * 或向某位专家投递任务发现它还没有活跃会话时，助手可直接调用本工具（经
 * `sessionManager.create()` 写注册表 + 建带完整技能/preset 的常驻 agent + 注册委托槽位），
 * 与 HTTP `/sessions` 接口及派单路径共享同一状态机。
 */
import { SESSION_STATUS_LABEL } from "./expert-sessions.js";

/** 工具注册名（在根语音助手 agent 作用域内唯一）。 */
export const EXPERT_SESSION_TOOL_NAME = "open_expert_session";

/**
 * 解析 `worker` 参数（支持精确 id、中文名、或角色关键词）。
 * @returns `{ worker, ambiguous? }`
 */
function resolveWorker(rawWorker, workers = []) {
	const needle = String(rawWorker ?? "").trim();
	const candidates = Array.isArray(workers)
		? workers.filter((w) => w && typeof w.id === "string" && w.id !== "" && w.id !== "general")
		: [];
	if (needle === "") return { worker: null, ambiguous: [] };
	const lower = needle.toLowerCase();
	const exact = candidates.find((w) => w.id.toLowerCase() === lower);
	if (exact) return { worker: exact, ambiguous: [] };
	const matched = candidates.filter((w) => {
		const id = w.id.toLowerCase();
		const label = String(w.label ?? "").toLowerCase();
		const desc = String(w.description ?? "").toLowerCase();
		return label.includes(lower) || id.includes(lower) || (lower.length >= 2 && desc.includes(lower));
	});
	if (matched.length === 1) return { worker: matched[0], ambiguous: [] };
	return { worker: null, ambiguous: matched };
}

/**
 * 构造 `open_expert_session` 工具定义（纯对象，兼容 DSH `tools.register()`）。
 *
 * @param sessionManager - `createSessionManager()` 实例。
 * @param options - `{ getWorkers?: () => Array<{id,label,description?}> }`。
 * @returns DSH 工具定义对象。
 */
export function createExpertSessionTool(sessionManager, options = {}) {
	const getWorkers = typeof options.getWorkers === "function" ? options.getWorkers : () => [];

	return {
		name: EXPERT_SESSION_TOOL_NAME,
		description: [
			"为指定专家新开一个活跃会话，或查看各专家当前的会话与活跃状态。",
			"当用户要求给某位专家新开会话、或检查某位专家是否有活跃会话时调用。",
			"action 说明：open=为指定专家新建并激活一个活跃会话（原活跃会话自动降为挂起，不丢失历史）；list=查看所有专家或指定专家的会话列表及是否有活跃会话。",
		].join("\n"),
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				action: {
					type: "string",
					enum: ["open", "list"],
					description: "操作类型：open=新开一个活跃会话（默认），list=查看专家会话列表。",
				},
				worker: {
					type: "string",
					description: "目标专家：可填专家 ID（如 pathology、genetic、spatial、report-writer）或中文名（如 病理、小理、基因、小因）。action=open 时必填。",
				},
				label: {
					type: "string",
					description: "新会话名称（可选，最多 60 字；省略时使用默认「待命」，首个任务会自动命名）。",
				},
			},
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: true,
			},
			render(_args, value) {
				return [
					{
						type: "text",
						text: JSON.stringify(value, null, 2),
					},
				];
			},
		},
		isConcurrencySafe: () => false,
		presentCall: (args) => ({
			card: "generic",
			title: args?.action === "list" ? "查看专家会话" : "新开专家活跃会话",
			kind: args?.action === "list" ? "read" : "other",
			rawInput: args ?? {},
		}),
		async execute(rawArgs) {
			const args = rawArgs !== null && typeof rawArgs === "object" ? rawArgs : {};
			if (sessionManager === null || sessionManager === undefined) {
				return { ok: false, error: "session-manager-unavailable", message: "专家会话管理服务当前不可用。" };
			}
			const workers = getWorkers();
			const action = args.action === "list" ? "list" : "open";

			if (action === "list") {
				const rawWorker = String(args.worker ?? "").trim();
				let targetWorkers = workers.filter((w) => w && w.id !== "general");
				if (rawWorker !== "") {
					const resolved = resolveWorker(rawWorker, workers);
					if (resolved.worker !== null) targetWorkers = [resolved.worker];
					else if (resolved.ambiguous.length > 0) targetWorkers = resolved.ambiguous;
				}
				const all = typeof sessionManager.list === "function" ? sessionManager.list() : {};
				const rows = targetWorkers.map((w) => {
					const view = all[w.id] ?? { sessions: [], activeSessionId: "" };
					return {
						workerId: w.id,
						workerLabel: w.label ?? w.id,
						hasActiveSession: typeof view.activeSessionId === "string" && view.activeSessionId !== "",
						activeSessionId: view.activeSessionId ?? "",
						sessions: (view.sessions ?? []).map((s) => ({
							sessionId: s.sessionId,
							label: s.label,
							status: s.status,
							statusLabel: SESSION_STATUS_LABEL[s.status] ?? s.status,
							active: s.active === true,
						})),
					};
				});
				return { ok: true, action: "list", workers: rows };
			}

			const rawWorker = String(args.worker ?? "").trim();
			if (rawWorker === "") {
				const available = workers.filter((w) => w && w.id !== "general").map((w) => `${w.id}(${w.label ?? w.id})`);
				return {
					ok: false,
					action: "open",
					error: "worker-required",
					message: `请指定要新开会话的专家（可选：${available.join("、")}）。`,
				};
			}
			const { worker, ambiguous } = resolveWorker(rawWorker, workers);
			if (worker === null) {
				const available = (ambiguous.length > 0 ? ambiguous : workers.filter((w) => w && w.id !== "general")).map(
					(w) => `${w.id}(${w.label ?? w.id})`,
				);
				return {
					ok: false,
					action: "open",
					error: ambiguous.length > 1 ? "worker-ambiguous" : "worker-not-found",
					message:
						ambiguous.length > 1
							? `匹配到多位专家（${available.join("、")}），请指明具体是哪一位。`
							: `未找到专家「${rawWorker}」（当前专家：${available.join("、")}）。`,
				};
			}

			const label = typeof args.label === "string" ? args.label.trim().slice(0, 60) : "";
			const created = await sessionManager.create(worker.id, label);
			if (created?.ok !== true) {
				return {
					ok: false,
					action: "open",
					workerId: worker.id,
					workerLabel: worker.label ?? worker.id,
					error: created?.error ?? "session-create-failed",
					message: `为${worker.label ?? worker.id}新开会话失败（${created?.error ?? "unknown"}）。`,
				};
			}
			return {
				ok: true,
				action: "open",
				workerId: worker.id,
				workerLabel: worker.label ?? worker.id,
				sessionId: created.session?.sessionId ?? "",
				label: created.session?.label ?? label,
				status: created.session?.status ?? "active",
				agentReady: created.agentReady === true,
				workspaceAttached: created.workspaceAttached === true,
				suspendedPrevious: Array.isArray(created.suspended) ? created.suspended : [],
				speech: created.speech ?? `已为${worker.label ?? worker.id}新开活跃会话。`,
			};
		},
	};
}

/**
 * 把 `open_expert_session` 工具注册到常驻语音助手的 `agentCtx` 作用域（必须在 `setup(agentCtx)` 内调用）。
 *
 * @param agentCtx - agent 的作用域上下文（`setup` 第一个参数）。
 * @param sessionManager - `createSessionManager()` 实例。
 * @param options - `{ getWorkers?: () => Array<object> }`。
 * @returns `{ registered: boolean, name: string, reason: string }`。
 */
export function registerExpertSessionTool(agentCtx, sessionManager, options = {}) {
	if (sessionManager === null || sessionManager === undefined) {
		return { registered: false, name: EXPERT_SESSION_TOOL_NAME, reason: "session-manager-unavailable" };
	}
	let registry;
	try {
		registry = agentCtx?.get?.("tools") ?? agentCtx?.tools;
	} catch (error) {
		return { registered: false, name: EXPERT_SESSION_TOOL_NAME, reason: `get-threw: ${String(error?.message ?? error)}` };
	}
	if (registry === undefined || registry === null || typeof registry.register !== "function") {
		return { registered: false, name: EXPERT_SESSION_TOOL_NAME, reason: "tools-service-missing" };
	}
	try {
		const definition = createExpertSessionTool(sessionManager, options);
		registry.register(definition);
		return { registered: true, name: EXPERT_SESSION_TOOL_NAME, reason: "" };
	} catch (error) {
		return {
			registered: false,
			name: EXPERT_SESSION_TOOL_NAME,
			reason: `register-failed: ${String(error?.message ?? error)}`,
		};
	}
}
