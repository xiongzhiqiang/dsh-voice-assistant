/**
 * 常驻语音助手的**只读任务数据库查询工具**（`query_tasks`）。
 *
 * ## 为什么给根助手一个只读工具，而不是把全部任务硬拦截/塞进提示词
 *
 * 1. 客户端/路由硬拦截「带“任务”二字的话」会误伤正常对话，也会机械罗列全部任务；
 * 2. 根助手保持 `rootPreset: "none"`（不能写文件、不能跑 shell、不能改代码），
 *    但通过本模块在根助手的 `agentCtx` 作用域内挂载唯一一个**只读 SQLite 查询工具**
 *    `query_tasks`，让助手在真正需要回答任务相关问题时按需查询（统计、按专家/状态筛选、
 *    查单条详情与时间线、按关键词检索历史），再结合上下文组织精炼的口语回复。
 * 3. 只读保证：本模块只调用 `taskStore` 的读方法（`summarize` / `listTasks` / `searchTasks` /
 *    `findByShort` / `getTask` / `timeline` / `state`），不暴露任何写操作或任意 SQL 入口。
 */
import { TASK_STATUS, TASK_STATUS_LABEL, isKnownStatus } from "./task-status.js";

/** 工具注册名（在根语音助手 agent 作用域内唯一）。 */
export const TASK_DB_TOOL_NAME = "query_tasks";

const ACTIVE_STATUSES = [
	TASK_STATUS.ENV_CHECKING,
	TASK_STATUS.ENV_OK,
	TASK_STATUS.ENV_FAILED,
	TASK_STATUS.RUNNING,
	TASK_STATUS.RUN_FAILED,
	TASK_STATUS.RUN_DONE,
	TASK_STATUS.ANNOUNCED,
];

const FAILED_STATUSES = [TASK_STATUS.ENV_FAILED, TASK_STATUS.RUN_FAILED];

/** 截断长文本，避免把整份长报告直接塞爆模型上下文。 */
function clip(text, max) {
	const value = String(text ?? "").trim();
	if (value.length <= max) return value;
	return `${value.slice(0, max - 1)}…`;
}

/** 格式化毫秒时间戳为可读本地时间串。 */
function formatTime(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	try {
		return new Date(ms).toLocaleString("zh-CN", { hour12: false });
	} catch {
		return new Date(ms).toISOString();
	}
}

/** 将一条任务压缩成适合模型阅读与口语汇总的结构化视图。 */
function compactTask(task, detailed = false) {
	const out = {
		short: Number(task.short ?? 0),
		code: Number(task.short ?? 0) > 0 ? `任务${task.short}` : task.id,
		id: task.id,
		workerId: task.workerId,
		workerLabel: task.label || task.workerId,
		status: task.status,
		statusLabel: task.statusLabel || TASK_STATUS_LABEL[task.status] || task.status,
		task: clip(task.task, detailed ? 600 : 140),
		summary: clip(task.summary, detailed ? 800 : 180),
		reason: clip(task.reason, detailed ? 400 : 140),
		detail: clip(task.detail, detailed ? 400 : 120),
		updatedAt: formatTime(task.updatedAt),
	};
	if (detailed) {
		out.result = clip(task.result, 1800);
		out.createdAt = formatTime(task.createdAt);
		out.finishedAt = formatTime(task.finishedAt);
		out.confirmedAt = formatTime(task.confirmedAt);
	}
	return out;
}

/**
 * 解析用户/模型传入的 `worker` 筛选词：
 * 既支持精确 `workerId`（如 `pathology`），也支持中文关键词（如 `病理`、`小理`、`基因`）。
 */
function resolveWorkerFilter(rawWorker, workers = []) {
	const needle = String(rawWorker ?? "").trim();
	if (needle === "") return { workerId: "", fuzzy: "" };
	const lower = needle.toLowerCase();
	if (Array.isArray(workers) && workers.length > 0) {
		const exact = workers.find((w) => String(w?.id ?? "").toLowerCase() === lower);
		if (exact) return { workerId: exact.id, fuzzy: "" };
		const byLabel = workers.filter((w) => {
			if (!w || w.id === "general") return false;
			const id = String(w.id ?? "").toLowerCase();
			const label = String(w.label ?? "").toLowerCase();
			const desc = String(w.description ?? "").toLowerCase();
			return label.includes(lower) || id.includes(lower) || (lower.length >= 2 && desc.includes(lower));
		});
		if (byLabel.length === 1) return { workerId: byLabel[0].id, fuzzy: "" };
	}
	// 纯 ASCII 标识符当作 workerId 精确筛；中文或未唯一命中则做内存模糊过滤。
	if (/^[a-z0-9_-]+$/i.test(needle)) return { workerId: needle, fuzzy: "" };
	return { workerId: "", fuzzy: lower };
}

/** 把状态别称（`active` / `failed` / `all` / 具体状态码）转为 `taskStore` 查询条件。 */
function buildStatusOptions(rawStatus, rawIncludeConfirmed) {
	const status = String(rawStatus ?? "").trim();
	const opts = {};
	if (status === "all") {
		opts.includeConfirmed = true;
	} else if (status === "active") {
		opts.statuses = ACTIVE_STATUSES;
	} else if (status === "failed") {
		opts.statuses = FAILED_STATUSES;
	} else if (status !== "" && isKnownStatus(status)) {
		opts.status = status;
		if (status === TASK_STATUS.USER_CONFIRMED) opts.includeConfirmed = true;
	}
	if (typeof rawIncludeConfirmed === "boolean") {
		opts.includeConfirmed = rawIncludeConfirmed;
	}
	return opts;
}

/** 规范化条数上限（1–30，默认 10）。 */
function normalizeLimit(raw, fallback = 10) {
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(1, Math.min(30, Math.floor(n)));
}

/** 构造统计各状态中文标签映射，便于模型直接口语播报。 */
function labelCounts(counts = {}) {
	const out = {};
	for (const [k, v] of Object.entries(counts)) {
		out[TASK_STATUS_LABEL[k] ?? k] = Number(v);
	}
	return out;
}

/**
 * 构造只读 `query_tasks` 工具定义（纯对象，完全兼容 DSH `tools.register()`）。
 *
 * @param taskStore - `createTaskStore()` 返回的任务库实例。
 * @param options - `{ getWorkers?: () => Array<{id,label,description?}> }`。
 * @returns DSH 工具定义对象。
 */
export function createTaskQueryTool(taskStore, options = {}) {
	const getWorkers = typeof options.getWorkers === "function" ? options.getWorkers : () => [];

	return {
		name: TASK_DB_TOOL_NAME,
		description: [
			"只读查询任务工单 SQLite 数据库（仅在用户询问任务进度、列表、历史记录、某位专家的任务情况、任务结果或失败原因时按需调用）。",
			"不要一听到「任务」这个词就机械罗列所有任务；请先判断用户真正想知道什么，选用最合适的筛选参数查询，再用简洁口语只回答用户关心的内容。",
			"action 说明：summary=按状态统计数量与概览；list=按状态/专家筛选任务；detail=按任务编号(short)或 taskId 查单条完整详情与状态流转时间线；search=按关键词检索任务正文/摘要/结果/原因（默认含已完成历史）。",
		].join("\n"),
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				action: {
					type: "string",
					enum: ["summary", "list", "detail", "search"],
					description: "查询方式：summary=统计概览，list=条件筛选列表，detail=查单条详情与时间线，search=关键词检索。默认 list。",
				},
				short: {
					type: "integer",
					description: "任务短编号（例如「任务7」填 7），用于 detail 查询。",
				},
				taskId: {
					type: "string",
					description: "任务唯一 ID（例如 t-...），用于 detail 查询。",
				},
				status: {
					type: "string",
					enum: [
						"active",
						"failed",
						"all",
						TASK_STATUS.ENV_CHECKING,
						TASK_STATUS.ENV_OK,
						TASK_STATUS.ENV_FAILED,
						TASK_STATUS.RUNNING,
						TASK_STATUS.RUN_FAILED,
						TASK_STATUS.RUN_DONE,
						TASK_STATUS.ANNOUNCED,
						TASK_STATUS.USER_CONFIRMED,
					],
					description: "按状态筛选：active=未了结任务，failed=环境/运行出错，all=含已确认历史，或具体状态码。",
				},
				worker: {
					type: "string",
					description: "按专家筛选：专家 ID（如 pathology、genetic）或中文名（如 病理、小理、基因）。",
				},
				keyword: {
					type: "string",
					description: "检索关键词，匹配任务正文、专家名、摘要、结果或失败原因。",
				},
				includeConfirmed: {
					type: "boolean",
					description: "是否包含用户已确认完成的历史任务（summary/list 默认 false，search 与 status=all 默认 true）。",
				},
				limit: {
					type: "integer",
					description: "返回条数上限（1 到 30，默认 10）。",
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
		isConcurrencySafe: () => true,
		presentCall: (args) => ({
			card: "generic",
			title: "查询任务数据库",
			kind: "read",
			rawInput: args ?? {},
		}),
		async execute(rawArgs) {
			const args = rawArgs !== null && typeof rawArgs === "object" ? rawArgs : {};
			if (taskStore === null || taskStore === undefined) {
				return { ok: false, error: "task-store-unavailable", message: "任务数据库当前不可用。" };
			}
			const action = ["summary", "list", "detail", "search"].includes(args.action)
				? args.action
				: args.short !== undefined || (typeof args.taskId === "string" && args.taskId.trim() !== "")
					? "detail"
					: typeof args.keyword === "string" && args.keyword.trim() !== ""
						? "search"
						: "list";
			const limit = normalizeLimit(args.limit, 10);

			if (action === "detail") {
				let task = null;
				if (Number.isInteger(args.short) && args.short > 0 && typeof taskStore.findByShort === "function") {
					task = taskStore.findByShort(args.short);
				} else if (typeof args.taskId === "string" && args.taskId.trim() !== "" && typeof taskStore.getTask === "function") {
					task = taskStore.getTask(args.taskId.trim());
				}
				if (task === null) {
					return { ok: true, action: "detail", found: false, task: null, timeline: [] };
				}
				const events = typeof taskStore.timeline === "function" ? taskStore.timeline(task.id) : [];
				return {
					ok: true,
					action: "detail",
					found: true,
					task: compactTask(task, true),
					timeline: events.slice(-20).map((e) => ({
						from: e.from ? (TASK_STATUS_LABEL[e.from] ?? e.from) : "",
						to: TASK_STATUS_LABEL[e.to] ?? e.to,
						detail: clip(e.detail, 160),
						at: formatTime(e.at),
					})),
				};
			}

			const statusOpts = buildStatusOptions(args.status, args.includeConfirmed);
			const workerFilter = resolveWorkerFilter(args.worker, getWorkers());
			const queryOpts = {
				...statusOpts,
				...(workerFilter.workerId !== "" ? { workerId: workerFilter.workerId } : {}),
				limit: workerFilter.fuzzy !== "" ? Math.min(200, limit * 5) : limit,
			};

			if (action === "summary") {
				const openSummary = taskStore.summarize({ ...queryOpts, includeConfirmed: statusOpts.includeConfirmed === true });
				const dbState = typeof taskStore.state === "function" ? taskStore.state() : { total: openSummary.total, open: openSummary.total };
				let items = openSummary.items ?? [];
				if (workerFilter.fuzzy !== "") {
					items = items.filter((t) =>
						`${t.workerId} ${t.label}`.toLowerCase().includes(workerFilter.fuzzy),
					);
				}
				return {
					ok: true,
					action: "summary",
					dbTotal: dbState.total,
					dbOpen: dbState.open,
					matchedTotal: workerFilter.fuzzy !== "" ? items.length : openSummary.total,
					countsByStatus: labelCounts(openSummary.counts),
					items: items.slice(0, limit).map((t) => compactTask(t, false)),
				};
			}

			const keyword = String(args.keyword ?? "").trim();
			let rows;
			if (action === "search" || keyword !== "") {
				const searchOpts = {
					...queryOpts,
					keyword,
					includeConfirmed:
						typeof args.includeConfirmed === "boolean"
							? args.includeConfirmed
							: statusOpts.includeConfirmed ?? true,
				};
				rows =
					typeof taskStore.searchTasks === "function"
						? taskStore.searchTasks(searchOpts)
						: taskStore.listTasks(searchOpts);
			} else {
				rows = taskStore.listTasks(queryOpts);
			}
			if (workerFilter.fuzzy !== "") {
				rows = rows.filter((t) => `${t.workerId} ${t.label}`.toLowerCase().includes(workerFilter.fuzzy));
			}
			const sliced = rows.slice(0, limit);
			const dbState = typeof taskStore.state === "function" ? taskStore.state() : null;
			return {
				ok: true,
				action,
				dbTotal: dbState?.total ?? rows.length,
				dbOpen: dbState?.open ?? rows.length,
				returned: sliced.length,
				items: sliced.map((t) => compactTask(t, false)),
			};
		},
	};
}

/**
 * 把只读 `query_tasks` 工具注册到常驻语音助手的 `agentCtx` 作用域（必须在 `setup(agentCtx)` 内调用）。
 *
 * 与 `lib/skills.js` 的 `registerExpertSkills` 保持同一容错纪律：
 * Cordis 对未声明服务可能同步抛错，任何失败均降级可见（写入返回值供 health 展示），绝不阻断 agent 启动。
 *
 * @param agentCtx - agent 的作用域上下文（`setup` 第一个参数）。
 * @param taskStore - 任务库实例（为 null 时跳过）。
 * @param options - `{ getWorkers?: () => Array<object> }`。
 * @returns `{ registered: boolean, name: string, reason: string }`。
 */
export function registerTaskQueryTool(agentCtx, taskStore, options = {}) {
	if (taskStore === null || taskStore === undefined) {
		return { registered: false, name: TASK_DB_TOOL_NAME, reason: "task-store-unavailable" };
	}
	let registry;
	try {
		registry = agentCtx?.get?.("tools") ?? agentCtx?.tools;
	} catch (error) {
		return { registered: false, name: TASK_DB_TOOL_NAME, reason: `get-threw: ${String(error?.message ?? error)}` };
	}
	if (registry === undefined || registry === null || typeof registry.register !== "function") {
		return { registered: false, name: TASK_DB_TOOL_NAME, reason: "tools-service-missing" };
	}
	try {
		const definition = createTaskQueryTool(taskStore, options);
		registry.register(definition);
		return { registered: true, name: TASK_DB_TOOL_NAME, reason: "" };
	} catch (error) {
		return {
			registered: false,
			name: TASK_DB_TOOL_NAME,
			reason: `register-failed: ${String(error?.message ?? error)}`,
		};
	}
}
