/**
 * 常驻语音助手的**专家任务投递工具**（`delegate_task`）。
 *
 * ## 为什么根助手需要直接投递任务的工具
 *
 * 实机暴露过一个真实断层：当用户对「壹号」说
 * 「给基因分析专家新开一个活跃会话，然后让他用测试输入文件跑一个测试分析」或
 * 「把这两个任务再重新投一遍」时，请求落进根助手；壹号虽然调用 `open_expert_session`
 * 建好了活跃会话，但手里没有向该会话投递任务的接口，导致会话是空的、任务库里没有记录。
 *
 * 本模块在根助手的 `agentCtx` 作用域内注册受控工具 `delegate_task`（不开放文件/命令权限，
 * 保持 `rootPreset: "none"`），复用与 HTTP `POST /delegate` 完全一致的
 * `sessionManager` + `delegation.submit()` 链路：
 *   1. 按专家 ID 或中文名解析目标专家（拒绝 `general` 与未知/歧义目标）；
 *   2. `openNewSession=true` 时一步完成「新开活跃会话 + 投递任务」；否则优先投递到
 *      指定的 `sessionId`（槽位缺失时补建）或当前活跃会话，若专家没有活跃会话则自动新开一个；
 *   3. 经 `delegation.submit()` 正式落 SQLite 任务库、分配短码（任务 N）、写入专家会话
 *      并驱动后台执行与结果汇报。
 */
import { titleFromTask } from "./expert-sessions.js";

/** 工具注册名（在根语音助手 agent 作用域内唯一）。 */
export const EXPERT_DELEGATE_TOOL_NAME = "delegate_task";

/**
 * 解析目标专家（支持精确 ID、中文展示名、角色关键词；排除 `general`）。
 * @returns `{ worker, ambiguous }`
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
 * 构造 `delegate_task` 工具定义（纯对象，完全兼容 DSH `tools.register()`）。
 *
 * @param deps - `{ delegation, sessionManager, getWorkers }`。
 * @returns DSH 工具定义对象。
 */
export function createExpertDelegateTool(deps = {}) {
	const delegation = deps.delegation ?? null;
	const sessionManager = deps.sessionManager ?? null;
	const getWorkers = typeof deps.getWorkers === "function" ? deps.getWorkers : () => [];

	return {
		name: EXPERT_DELEGATE_TOOL_NAME,
		description: [
			"把具体任务正式投递到指定专家的活跃会话中执行，并自动落 SQLite 任务库生成任务编号（任务 N）。",
			"若该专家当前没有活跃会话，会自动为其新开一个活跃会话并投递；也可传 openNewSession=true 强制先新开活跃会话再立即投递。",
			"严禁在未调用本工具或本工具未返回 ok=true 时口头声称「任务已发过去 / 已投递」。",
		].join("\n"),
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["worker", "task"],
			properties: {
				worker: {
					type: "string",
					description: "目标专家：可填专家 ID（如 pathology、genetic、spatial、report-writer）或中文名（如 病理、小理、基因、小因）。",
				},
				task: {
					type: "string",
					description: "要交给专家执行的明确任务描述（保留关键文件名、参数与目标）。",
				},
				sessionId: {
					type: "string",
					description: "可选目标会话 ID；省略时自动投递到该专家当前活跃会话（无活跃会话则自动新开）。",
				},
				openNewSession: {
					type: "boolean",
					description: "设为 true 时先为该专家新开一个活跃会话，再立即把任务投递进这个新会话（原活跃会话自动挂起）。默认 false。",
				},
				label: {
					type: "string",
					description: "当 openNewSession=true 时的新会话名称（可选；省略时自动从 task 提炼）。",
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
			title: "向专家投递任务",
			kind: "other",
			rawInput: args ?? {},
		}),
		async execute(rawArgs) {
			const args = rawArgs !== null && typeof rawArgs === "object" ? rawArgs : {};
			if (delegation === null || typeof delegation.submit !== "function") {
				return { ok: false, error: "delegation-unavailable", message: "专家任务委托服务当前不可用。" };
			}
			const workers = getWorkers();
			const rawWorker = String(args.worker ?? "").trim();
			const task = String(args.task ?? "").trim();
			if (rawWorker === "" || task === "") {
				return { ok: false, error: "worker-and-task-required", message: "投递任务必须提供目标专家和具体任务内容。" };
			}
			const { worker, ambiguous } = resolveWorker(rawWorker, workers);
			if (worker === null) {
				const available = (ambiguous.length > 0 ? ambiguous : workers.filter((w) => w && w.id !== "general")).map(
					(w) => `${w.id}(${w.label ?? w.id})`,
				);
				return {
					ok: false,
					error: ambiguous.length > 1 ? "worker-ambiguous" : "worker-not-found",
					message:
						ambiguous.length > 1
							? `匹配到多位专家（${available.join("、")}），请明确指定哪一位。`
							: `未找到专家「${rawWorker}」（当前专家：${available.join("、")}）。`,
				};
			}

			let targetSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
			let openedSession = false;

			if (args.openNewSession === true) {
				if (sessionManager === null || typeof sessionManager.create !== "function") {
					return { ok: false, workerId: worker.id, error: "session-manager-unavailable", message: "会话管理服务不可用，无法新开专家会话。" };
				}
				const sessionLabel = typeof args.label === "string" && args.label.trim() !== ""
					? args.label.trim().slice(0, 60)
					: titleFromTask(task);
				const created = await sessionManager.create(worker.id, sessionLabel);
				if (created?.ok !== true || !created.session?.sessionId) {
					return {
						ok: false,
						workerId: worker.id,
						workerLabel: worker.label ?? worker.id,
						error: created?.error ?? "session-create-failed",
						message: `为${worker.label ?? worker.id}新开会话失败（${created?.error ?? "unknown"}）。`,
					};
				}
				targetSessionId = created.session.sessionId;
				openedSession = true;
			} else if (sessionManager !== null) {
				// 指定了 sessionId → 先校验/补建槽位；未指定或槽位失效 → 走 ensureReceiving（无活跃会话自动新开）。
				let resolved = false;
				if (targetSessionId !== "") {
					if (delegation.hasSlot?.(worker.id, targetSessionId) === true) {
						resolved = true;
					} else if (typeof sessionManager.ensureSlot === "function") {
						resolved = (await sessionManager.ensureSlot(worker.id, targetSessionId).catch(() => false)) === true;
					}
				}
				if (!resolved && typeof sessionManager.ensureReceiving === "function") {
					const picked = await sessionManager.ensureReceiving(worker.id, task);
					if (picked?.ok !== true || !picked.sessionId) {
						return {
							ok: false,
							workerId: worker.id,
							workerLabel: worker.label ?? worker.id,
							error: picked?.error ?? "no-receiving-session",
							message: `未能为${worker.label ?? worker.id}准备接收会话（${picked?.error ?? "unknown"}）。`,
						};
					}
					targetSessionId = picked.sessionId;
					openedSession = picked.created === true;
				}
			}

			const submitted = delegation.submit(worker.id, task, targetSessionId || undefined);
			if (submitted?.ok !== true) {
				return {
					ok: false,
					workerId: worker.id,
					workerLabel: worker.label ?? worker.id,
					sessionId: targetSessionId,
					openedSession,
					error: submitted?.error ?? "delegate-failed",
					message: `向${worker.label ?? worker.id}投递任务失败（${submitted?.error ?? "unknown"}）。`,
				};
			}

			const short = Number(submitted.short ?? 0);
			const taskCode = short > 0 ? `任务${short}` : submitted.jobId;
			return {
				ok: true,
				jobId: submitted.jobId,
				short,
				taskCode,
				workerId: worker.id,
				workerLabel: submitted.label ?? worker.label ?? worker.id,
				sessionId: submitted.sessionId ?? targetSessionId,
				openedSession,
				speech: openedSession
					? `已为${worker.label ?? worker.id}新开活跃会话并投递${taskCode}，完成后我会向您汇报。`
					: `已将${taskCode}投递给${worker.label ?? worker.id}处理，完成后我会向您汇报。`,
			};
		},
	};
}

/**
 * 把 `delegate_task` 工具注册到常驻语音助手的 `agentCtx` 作用域（必须在 `setup(agentCtx)` 内调用）。
 *
 * @param agentCtx - agent 的作用域上下文（`setup` 第一个参数）。
 * @param deps - `{ delegation, sessionManager, getWorkers }`。
 * @returns `{ registered: boolean, name: string, reason: string }`。
 */
export function registerExpertDelegateTool(agentCtx, deps = {}) {
	if (deps?.delegation === null || deps?.delegation === undefined) {
		return { registered: false, name: EXPERT_DELEGATE_TOOL_NAME, reason: "delegation-unavailable" };
	}
	let registry;
	try {
		registry = agentCtx?.get?.("tools") ?? agentCtx?.tools;
	} catch (error) {
		return { registered: false, name: EXPERT_DELEGATE_TOOL_NAME, reason: `get-threw: ${String(error?.message ?? error)}` };
	}
	if (registry === undefined || registry === null || typeof registry.register !== "function") {
		return { registered: false, name: EXPERT_DELEGATE_TOOL_NAME, reason: "tools-service-missing" };
	}
	try {
		const definition = createExpertDelegateTool(deps);
		registry.register(definition);
		return { registered: true, name: EXPERT_DELEGATE_TOOL_NAME, reason: "" };
	} catch (error) {
		return {
			registered: false,
			name: EXPERT_DELEGATE_TOOL_NAME,
			reason: `register-failed: ${String(error?.message ?? error)}`,
		};
	}
}
