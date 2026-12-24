/**
 * 本机 HTTP API（宿主半）。
 *
 * ## 为什么用普通 HTTP 路由而不是 DSH 的 remote/typert 通道
 *
 * typert 是给**会话域**（session / workspace）用的强类型远程面，注册一个新
 * 命名空间要动 schema 与 gateway；而语音流是**无会话状态**的旁路数据：
 * 一段音频进、一段文本出。用 `webServer.register` 开一个前缀路由最简单，
 * 也不占 DSH 的远程协议版本。
 *
 * ## 路径前缀为什么带插件名
 *
 * `/plugins/dsh-voice-assistant/api` 与官方 `/plugins/<pkg>/client.js` 的
 * bundle 路由同源不同段，天然不冲突；带上插件名也让 `netstat` 抓包、
 * 反代规则、日志排查都能一眼定位来源。
 *
 * ## 一致性约束
 *
 * 所有 handler **独占响应生命周期**（自己写状态码、头、end），异常统一由
 * `route()` 兜底成 JSON 错误 —— 漏 `end` 会让浏览器请求永久挂起，
 * 表现为"点了没反应"，极难排查。
 */
import { clientConfig } from "./config.js";
import { API_PREFIX } from "./api-prefix.js";
import { projectActivities } from "./activities.js";
import { polishWithModel, quickClean, resolveRoute } from "./polish.js";
import { polishAndRouteUtterance, routeUtterance } from "./router.js";
import { formatReportSpeech, parseReportAfter } from "./report.js";
import { parseInteractionAfter } from "./interactions.js";
import { synthesize, transcribe } from "./upstream.js";
import {
	TASK_STATUS,
	classifyTaskReply,
	isFailed,
	parseTaskRef,
	renderAcceptedSpeech,
	renderAppendPrompt,
	renderAppendSpeech,
	renderConfirmPrompt,
	renderProgressSpeech,
	renderShortCode,
	renderTaskMissingSpeech,
	renderTaskOneSpeech,
	renderReopenSpeech,
	renderRetrySpeech,
	renderUnclearSpeech,
} from "./task-status.js";

/** API 前缀（客户端据此拼请求）。单一来源在 `api-prefix.js`，此处转发保持对外 API 不变。 */
export { API_PREFIX } from "./api-prefix.js";

/** 各端点请求体上限。 */
const LIMITS = {
	polish: 64 * 1024,
	asr: 8 * 1024 * 1024,
	tts: 16 * 1024,
	delegate: 64 * 1024,
	experts: 16 * 1024,
	sessions: 16 * 1024,
};

/** 允许的方法（全部是「读一次或做一次动作」，没有 PUT/DELETE 语义）。 */
const POST = new Set(["POST"]);

/**
 * 取当前**在途任务**的短码列表（用户点名却找不到时，告诉他现在有哪些）。
 *
 * ## 为什么"找不到"必须附带现有编号
 *
 * 用户说"任务 7 怎么样了"而库里没有 7 号时，光回一句"没找到"会把他留在
 * 死路上 —— 他不知道该改说几号。列出在途编号，他立刻能重新指认。
 * 这是"判不了就要给出下一步"那条纪律在语音场景的落实。
 *
 * 上限 6 个：念给耳朵听的清单不能长，多了用户记不住也听不完。
 *
 * @param store - 任务库。
 * @returns 短码数组（升序）。
 */
function listOpenShorts(store) {
	try {
		const rows = typeof store.listTasks === "function" ? store.listTasks({ limit: 6 }) : [];
		return rows
			.map((task) => Number(task?.short ?? 0))
			.filter((n) => Number.isSafeInteger(n) && n > 0)
			.sort((a, b) => a - b);
	} catch {
		// 读库失败就退回"没找到"的裸话术 —— 这是排障辅助，不该反过来
		// 让主流程失败。
		return [];
	}
}

/**
 * 回一个 JSON 响应。
 * @param res - HTTP 响应。
 * @param status - 状态码。
 * @param payload - 任意可序列化值。
 */
function sendJson(res, status, payload) {
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(body.length),
		"cache-control": "no-store",
	});
	res.end(body);
}

/**
 * 回一个纯文本响应。
 * @param res - HTTP 响应。
 * @param status - 状态码。
 * @param message - 文本。
 * @param headers - 附加头。
 */
function sendText(res, status, message, headers = {}) {
	const body = Buffer.from(message, "utf8");
	res.writeHead(status, {
		"content-type": "text/plain; charset=utf-8",
		"content-length": String(body.length),
		"cache-control": "no-store",
		...headers,
	});
	res.end(body);
}

/**
 * 读请求体，超限即中止。
 *
 * 必须设上限：这个端点暴露在本机 DSH 上，没有上限时一段 500MB 的
 * 请求体足以把宿主进程的内存打满。
 *
 * @param req - HTTP 请求。
 * @param limit - 字节上限。
 * @returns 请求体 Buffer。
 * @throws 超限时抛 `body-too-large`。
 */
function readBody(req, limit) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		let settled = false;
		const fail = (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		};
		req.on("data", (chunk) => {
			if (settled) return;
			total += chunk.length;
			if (total > limit) {
				fail(new Error("body-too-large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (settled) return;
			settled = true;
			resolve(Buffer.concat(chunks));
		});
		req.on("error", fail);
	});
}

/** 安全解码 URL 路径段：遇到畸形百分号编码抛出 `invalid-uri`（映射 400 而非 500）。 */
function safeDecode(segment) {
	try {
		return decodeURIComponent(segment);
	} catch {
		throw new Error("invalid-uri");
	}
}

/**
 * 解析 JSON 请求体。
 * @param req - HTTP 请求。
 * @param limit - 字节上限。
 * @returns 解析后的对象（空体返回 `{}`）。
 */
async function readJson(req, limit) {
	const buffer = await readBody(req, limit);
	if (buffer.length === 0) return {};
	try {
		return JSON.parse(buffer.toString("utf8"));
	} catch {
		throw new Error("invalid-json");
	}
}

/**
 * 从 `req.url` 里取出口径一致的子路径（去掉前缀与查询串）。
 * @param url - `req.url`。
 * @returns 形如 `/polish` 的子路径；不在前缀内返回 `null`。
 */
function subPath(url) {
	const path = String(url ?? "").split("?")[0];
	if (!path.startsWith(API_PREFIX)) return null;
	const rest = path.slice(API_PREFIX.length);
	return rest === "" ? "/" : rest;
}

/**
 * 安装 API 路由。
 *
 * @param ctx - 宿主 Cordis 上下文。
 * @param config - 归一化配置。
 * @param state - 运行期状态（由 index.js 持有，用于 health 自省）。
 * @param delegation - 委托中枢（V1.3，`{ submit, queue, state }`；可选）。
 * @param interactions - 互动中枢（需求④，`{ queue, state }`；可选）。
 * @param expertManager - 专家管理中枢（V1.7，`{ list, add, remove }`；可选）。
 * @param sessionManager - 会话管理中枢（V1.8，`{ list, create, setActive, close }`；可选）。
 * @param localAsr - 自包含识别服务（V2.1，`{ status, transcribe, state }`；可选）。
 * @param taskStore - 任务库（V2.5，`{ summarize, listTasks, getTask, timeline, findByShort, appendInstruction, setStatus, settleStatus }`；可选）。
 * @returns 卸载函数。
 * @throws `webServer` 缺失或路由重复注册时抛出（由调用方决定降级策略）。
 */
export function installApiRoutes(
	ctx,
	config,
	state,
	delegation = null,
	interactions = null,
	expertManager = null,
	sessionManager = null,
	localAsr = null,
	taskStore = null,
	localTts = null,
) {
	const webServer = ctx.get("webServer");
	if (webServer === undefined || webServer === null) {
		throw new Error("webServer 服务不可用（语音助手需要它暴露本机 API）");
	}

	/**
	 * 投递任务前确定专家的接收会话：
	 * - 未指定 sessionId → 走 `sessionManager.ensureReceiving()`，专家没有活跃会话时自动新开一个活跃会话；
	 * - 已指定 sessionId 但该槽位不存在/已关闭 → 先尝试 `ensureSlot()` 补建，仍不可用则回落 `ensureReceiving()`
	 *   自动新开一个活跃会话，避免历史会话已关导致追加/重跑投递失败。
	 */
	async function resolveDeliverySession(workerId, task, requestedSessionId = "") {
		const wanted = typeof requestedSessionId === "string" ? requestedSessionId.trim() : "";
		if (sessionManager === null || sessionManager === undefined) {
			return { ok: true, sessionId: wanted !== "" ? wanted : undefined, openedSession: false };
		}
		if (wanted !== "") {
			if (delegation?.hasSlot?.(workerId, wanted) === true) {
				return { ok: true, sessionId: wanted, openedSession: false };
			}
			if (typeof sessionManager.ensureSlot === "function") {
				const restored = await sessionManager.ensureSlot(workerId, wanted).catch(() => false);
				if (restored === true) {
					return { ok: true, sessionId: wanted, openedSession: false };
				}
			}
		}
		if (typeof sessionManager.ensureReceiving === "function") {
			const picked = await sessionManager.ensureReceiving(workerId, task);
			if (picked?.ok === true && typeof picked.sessionId === "string" && picked.sessionId !== "") {
				return { ok: true, sessionId: picked.sessionId, openedSession: picked.created === true };
			}
			if (picked !== null && picked !== undefined && picked.ok !== true) {
				return { ok: false, error: picked.error ?? "no-receiving-session", openedSession: false };
			}
		}
		return { ok: true, sessionId: wanted !== "" ? wanted : undefined, openedSession: false };
	}

	/**
	 * 路由分派。
	 * @param request - HTTP 请求。
	 * @param response - HTTP 响应。
	 */
	async function route(request, response) {
		const path = subPath(request.url);
		const method = String(request.method ?? "GET").toUpperCase();

		try {
			if (path === "/health") {
				sendJson(response, 200, {
					ok: true,
					plugin: "dsh-voice-assistant",
					api: API_PREFIX,
					...state(),
				});
				return;
			}

			if (path === "/config") {
				sendJson(response, 200, clientConfig(config, state().capabilities ?? {}));
				return;
			}

			/**
			 * V1.7 专家管理：列出 / 新增 / 删除专家（持久化 + 热生效）。
			 *
			 * 与语音命令共用同一个 expertManager —— HTTP 是"接口"，语音是
			 * "命令"，两者落到同一套校验与状态机，不会各写各的。
			 *   GET    /experts         → 当前清单 + 目录 JSON + 墓碑 + 目录问题
			 *   POST   /experts         → 新增（原子写 <dir>/<id>.json）
			 *   DELETE /experts/<id>    → 删除（直接删 <dir>/<id>.json）
			 *
			 * V2.2：目录 JSON 是唯一真相源，三条路由都最终落到同一份文件；
			 * 手工改目录由 expertManager 的 fs.watch 兜住，同样走热生效。
			 */
			if (path === "/experts" || path.startsWith("/experts/")) {
				if (expertManager === null) {
					sendJson(response, 503, { error: "expert-manager-unavailable" });
					return;
				}
				// GET：列出。
				if (method === "GET" && path === "/experts") {
					sendJson(response, 200, { ok: true, ...expertManager.list() });
					return;
				}
				// POST：新增。
				if (method === "POST" && path === "/experts") {
					const body = await readJson(request, LIMITS.experts);
					const result = await expertManager.add(body);
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				// DELETE：删除（路径最后一段是 id）。
				if (method === "DELETE" && path.startsWith("/experts/")) {
					const id = safeDecode(path.slice("/experts/".length));
					const result = await expertManager.remove(id);
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				sendText(response, 405, "experts: GET list / POST add / DELETE /experts/<id>", {
					allow: "GET, POST, DELETE",
				});
				return;
			}

			/**
			 * V1.8 专家会话管理：把"会话"从专家定义里解耦成可增删改的资源。
			 * 与语音命令共用同一个 sessionManager（同一套状态机）。
			 *   GET    /sessions                    → 全部专家的会话
			 *   GET    /sessions/<id>               → 某专家的会话
			 *   POST   /sessions/<id>               → 开新会话（body: {label?}）
			 *   POST   /sessions/<id>/switch        → 切换活跃（body: {sessionId}）
			 *   POST   /sessions/<id>/status        → V2.4 改状态（body: {sessionId, status}）
			 *   POST   /sessions/<id>/rename        → V2.4 改名（body: {sessionId, label}）
			 *   DELETE /sessions/<id>/<sessionId>   → 关闭会话
			 * 另有 DELETE /sessions/<id>（无 sid）→ 关闭该专家活跃会话。
			 *
			 * V2.4 需求④：`/status` 是**唯一**的状态变更入口，只由用户操作
			 * （面板点击/语音命令）驱动 —— 任务路径只会新建会话，不会改状态。
			 */
			if (path === "/sessions" || path.startsWith("/sessions/")) {
				if (sessionManager === null) {
					sendJson(response, 503, { error: "session-manager-unavailable" });
					return;
				}
				const rest = path === "/sessions" ? "" : path.slice("/sessions/".length);
				const parts = rest === "" ? [] : rest.split("/").map((p) => safeDecode(p));

				if (method === "GET") {
					sendJson(response, 200, { ok: true, sessions: sessionManager.list(parts[0] ?? null) });
					return;
				}
				if (method === "POST" && parts.length === 1) {
					const body = await readJson(request, LIMITS.sessions);
					const result = await sessionManager.create(parts[0], typeof body?.label === "string" ? body.label : "");
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				if (method === "POST" && parts.length === 2 && parts[1] === "switch") {
					const body = await readJson(request, LIMITS.sessions);
					const result = await sessionManager.setActive(parts[0], typeof body?.sessionId === "string" ? body.sessionId : "");
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				// V2.4 需求④：改状态（活跃/挂起/完结）—— 必须由用户确认后才生效。
				if (method === "POST" && parts.length === 2 && parts[1] === "status") {
					const body = await readJson(request, LIMITS.sessions);
					const status = typeof body?.status === "string" ? body.status.trim() : "";
					const result = await sessionManager.setStatus(
						parts[0],
						typeof body?.sessionId === "string" ? body.sessionId : "",
						status,
					);
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				// V2.4 需求③：手动改名（用户在面板里改）。
				if (method === "POST" && parts.length === 2 && parts[1] === "rename") {
					const body = await readJson(request, LIMITS.sessions);
					const result = sessionManager.rename(
						parts[0],
						typeof body?.sessionId === "string" ? body.sessionId : "",
						typeof body?.label === "string" ? body.label : "",
					);
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				if (method === "DELETE" && parts.length >= 1) {
					// 有 sessionId 就关指定会话；没有就关活跃会话。
					const targetSid = parts.length >= 2 ? parts[1] : sessionManager.activeOf(parts[0]);
					const result = sessionManager.close(parts[0], targetSid);
					sendJson(response, result.ok === true ? 200 : 422, result);
					return;
				}
				sendText(response, 405, "sessions: GET list / POST create / POST switch / POST status / POST rename / DELETE close", {
					allow: "GET, POST, DELETE",
				});
				return;
			}

			/**
			 * V1.6 卡通形象用的轻量工作态。
			 *
			 * 刻意不复用 /health：那是几 KB 的大对象，1.5s 轮询太重；
			 * 这里只回专家的忙闲 + 当前任务，几十字节。
			 */
			if (path === "/activities") {
				const delegationState = typeof delegation?.state === "function" ? delegation.state() : {};
				// 合并「委托在途任务」与「底层仍在运行的专家 agent」：
				// 防止长分析任务或直接会话交互期间桌宠提前下线。
				const activeJobs = Array.isArray(delegationState.activeJobs) ? delegationState.activeJobs : [];
				const busyAgents = Array.isArray(delegationState.busyAgents) ? delegationState.busyAgents : [];
				const merged = activeJobs.concat(busyAgents);
				sendJson(response, 200,
					projectActivities(config.routing.workers, merged, Date.now()),
				);
				return;
			}

			if (path === "/polish") {
				if (!POST.has(method)) {
					sendText(response, 405, "polish requires POST", { allow: "POST" });
					return;
				}
				const body = await readJson(request, LIMITS.polish);
				const raw = typeof body?.text === "string" ? body.text.trim() : "";
				if (raw === "") {
					sendJson(response, 400, { error: "empty-text" });
					return;
				}

				const started = Date.now();
				if (!config.polish.enabled) {
					sendJson(response, 200, { text: raw, via: "off", ms: Date.now() - started });
					return;
				}

				const routeInfo = resolveRoute(ctx, config);
				try {
					// V2.6：续话断点只从白名单字段进来，并在这里夹取长度；
					// 不认识调用方塞进来的其它字段，避免把任意 JSON 灌进系统提示。
					const context = typeof body?.context === "string" ? body.context.slice(0, 1000) : "";
					const polished = await polishWithModel(ctx, config, raw, routeInfo, context);
					sendJson(response, 200, { text: polished, via: "llm", ms: Date.now() - started });
				} catch (error) {
					// 模型路径失败一律降级，但把原因带回去，界面能显示"这次是规则清理"。
					const reason = String(error?.message ?? error);
					ctx.logger?.warn?.(`voice-assistant: 润色降级为规则清理 —— ${reason}`);
					if (!config.polish.fallback) {
						sendJson(response, 200, { text: raw, via: "raw", reason, ms: Date.now() - started });
						return;
					}
					sendJson(response, 200, { text: quickClean(raw), via: "rules", reason, ms: Date.now() - started });
				}
				return;
			}

			if (path === "/polish-and-route") {
				if (!POST.has(method)) {
					sendText(response, 405, "polish-and-route requires POST", { allow: "POST" });
					return;
				}
				const body = await readJson(request, LIMITS.polish);
				const raw = typeof body?.text === "string" ? body.text.trim() : "";
				if (raw === "") {
					sendJson(response, 400, { error: "empty-text" });
					return;
				}
				const started = Date.now();
				try {
					const context = typeof body?.context === "string" ? body.context.slice(0, 1000) : "";
					const routeInfo = resolveRoute(ctx, config);
					if (!config.routing.enabled) {
						const polished = config.polish.enabled
							? await polishWithModel(ctx, config, raw, routeInfo, context).catch(() => (config.polish.fallback ? quickClean(raw) : raw))
							: raw;
						sendJson(response, 200, {
							worker: "general",
							polished,
							task: polished,
							via: "off",
							polishVia: config.polish.enabled ? "llm" : "off",
							routeVia: "off",
							ms: Date.now() - started,
						});
						return;
					}
					const outcome = await polishAndRouteUtterance(ctx, config, raw, config.routing.workers, routeInfo, context);
					sendJson(response, 200, { ...outcome, ms: Date.now() - started });
				} catch (error) {
					const fallbackText = config.polish.fallback ? quickClean(raw) : raw;
					sendJson(response, 200, {
						worker: "general",
						polished: fallbackText,
						task: fallbackText,
						via: "fallback",
						polishVia: config.polish.fallback ? "rules" : "raw",
						routeVia: "fallback",
						ms: Date.now() - started,
					});
				}
				return;
			}

			if (path === "/route") {
				if (!POST.has(method)) {
					sendText(response, 405, "route requires POST", { allow: "POST" });
					return;
				}
				const body = await readJson(request, LIMITS.polish);
				const raw = typeof body?.text === "string" ? body.text.trim() : "";
				if (raw === "") {
					sendJson(response, 400, { error: "empty-text" });
					return;
				}
				if (!config.routing.enabled) {
					// 路由关闭不是错误：返回兜底结果，客户端照旧走根 agent。
					sendJson(response, 200, { worker: "general", task: raw, via: "off" });
					return;
				}
				const started = Date.now();
				try {
					const routeInfo = resolveRoute(ctx, config);
					const outcome = await routeUtterance(ctx, config, raw, config.routing.workers, routeInfo);
					sendJson(response, 200, { ...outcome, ms: Date.now() - started });
				} catch (error) {
					// 路由层自己有降级链，到这里的是意外异常 —— 仍回兜底结果，
					// 绝不让"选错了人"升级成"话没发出去"。
					const reason = String(error?.message ?? error);
					ctx.logger?.warn?.(`voice-assistant: 意图路由异常，已降级 general —— ${reason}`);
					sendJson(response, 200, { worker: "general", task: raw, via: "fallback", reason, ms: Date.now() - started });
				}
				return;
			}

			/**
			 * V1.3 委托：router 把任务交给 worker 后台执行，当场返回。
			 *
			 * 与旧版「切会话旁听」的根本区别：这里**不碰客户端会话**，只把
			 * 任务投进 worker 的 inbox；worker 完成后由委托中枢汇总要点入队，
			 * 客户端经 /reports 按完成先后取回播报。
			 *
			 * V2.4 需求④：省略 `sessionId` 时不再"无脑打给活跃会话"，而是先问
			 * sessionManager「这单该谁接」—— 没有活跃会话就**新开一个**（并用
			 * 任务名命名，需求③）。显式传 `sessionId` 的调用（探针/冒烟）不变。
			 */
			if (path === "/delegate") {
				if (!POST.has(method)) {
					sendText(response, 405, "delegate requires POST", { allow: "POST" });
					return;
				}
				if (delegation === null || typeof delegation.submit !== "function" || !config.routing.enabled) {
					sendJson(response, 503, { ok: false, error: "delegation-unavailable" });
					return;
				}
				const body = await readJson(request, LIMITS.delegate);
				const workerId = typeof body?.worker === "string" ? body.worker.trim() : "";
				const task = typeof body?.task === "string" ? body.task.trim() : "";
				if (workerId === "" || task === "") {
					sendJson(response, 400, { ok: false, error: "worker-and-task-required" });
					return;
				}
				// V1.8：可选 sessionId（指定投到专家的哪个会话；省略或槽位失效时走自动新开活跃会话）。
				let sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : undefined;
				let openedSession = false;
				try {
					const resolved = await resolveDeliverySession(workerId, task, sessionId ?? "");
					if (resolved.ok !== true) {
						ctx.logger?.warn?.(
							`voice-assistant: 为 ${workerId} 确定接收会话失败（${resolved.error ?? "unknown"}）`,
						);
						sendJson(response, 422, {
							ok: false,
							workerId,
							error: resolved.error ?? "no-receiving-session",
							detail: "该专家当前没有可用的接收会话（活跃会话的 agent 未就绪）",
						});
						return;
					}
					sessionId = resolved.sessionId;
					openedSession = resolved.openedSession === true;
				} catch (error) {
					ctx.logger?.warn?.(`voice-assistant: 确定接收会话异常（回退默认）—— ${String(error?.message ?? error)}`);
				}
				/**
				 * 需求变更：**环境闸整个去掉了**。
				 *
				 * 旧版在这里用 `envChecker.probe()` 代跑专家声明的检测命令，
				 * 不过就 `422 env-failed` 拦下派单。用户裁定「环境检测/安装是
				 * 专家在干活之前做的准备工作，由专家来填写和更新这个状态」，
				 * 于是这段被删掉 —— 不是"挪个地方"，而是**归属变了**：
				 *
				 * - 专家接手后**自己**决定什么时候准备（它可能先看一眼数据规模）；
				 * - 它比宿主更清楚缺什么、该怎么装（`install` 一条命令表达不完）；
				 * - 失败落 `env_failed`，用户问进度能听到，而不是"派单被拦、
				 *   用户啥也听不到"。
				 *
				 * 宿主现在的环境职责只剩一件：把**环境准备任务书**（含回报命令）
				 * 拼进任务正文 —— 那件事在 `delegation.js` 的 `runJob` 里做，
				 * 因为任务书需要任务 id 与短码，而它们在这里才会生成。
				 */
				try {
					const result = delegation.submit(workerId, task, sessionId);
					sendJson(response, result.ok === true ? 200 : 422, { ...result, openedSession });
				} catch (error) {
					ctx.logger?.warn?.(`voice-assistant: 委托提交异常 —— ${String(error?.message ?? error)}`);
					sendJson(response, 500, { ok: false, error: "delegate-threw", detail: String(error?.message ?? error) });
				}
				return;
			}

			/** V1.3 汇报：客户端按 after 游标取完成要点（按完成时间升序）。 */
			if (path === "/reports") {
				if (delegation === null || delegation.queue === undefined) {
					sendJson(response, 503, { error: "delegation-unavailable" });
					return;
				}
				const after = parseReportAfter(request.url);
				const { reports, cursor } = delegation.queue.after(after);
				// 顺手附上播报文案：口径统一在宿主，客户端只管念。
				sendJson(response, 200, {
					reports: reports.map((report) => ({ ...report, speech: formatReportSpeech(report) })),
					cursor,
				});
				return;
			}

			/**
			 * 需求④：统一互动流 —— 按 `at`（发生时间）升序取回
			 * 权限审核 / 模型提问 / 结果汇报三类。
			 *
			 * 与 `/reports` 分开而不是替换它：`/reports` 是"委托结果"这一
			 * 语义的端点（仍被既有客户端与冒烟脚本使用），`/interactions`
			 * 是"需要用户知道的事"这条更宽的流。两者数据有重叠（汇报），
			 * 但**契约不同**，合并会让两边的调用方都变脆。
			 */
			if (path === "/interactions") {
				if (interactions === null || interactions.queue === undefined) {
					sendJson(response, 503, { error: "interactions-unavailable" });
					return;
				}
				const after = parseInteractionAfter(request.url);
				const { interactions: entries, cursor } = interactions.queue.after(after);
				sendJson(response, 200, { interactions: entries, cursor });
				return;
			}

			/**
			 * V2.5 任务台账（需求 1/2）：
			 *   GET /tasks            → 进度汇总（未了结的任务）+ 可直接念的 `speech`
			 *   GET /tasks/<id>       → 单条任务 + 完整状态流水
			 *
			 * ## 为什么汇总里直接给 `speech`
			 *
			 * 与 `/reports` 同一条纪律：**播报文案的口径统一在宿主**，
			 * 客户端只管念。否则面板、语音、探针三处各拼一套话术，必然漂移。
			 * 措辞来自 `task-status.js` 的 `renderProgressSpeech()`（纯函数、单测覆盖）。
			 *
			 * ## 为什么要 `/tasks/<id>`
			 *
			 * 汇总只给"现在卡在哪儿"，而用户追问某一个任务时（"那个跑完了吗"）
			 * 需要看到**它是怎么一步步走到今天的** —— 那正是流水表存在的意义
			 * （需求 1 的"时序"规范要落到可查的接口上才算数）。
			 *
			 * 查询参数：`worker=<id>` 只看某专家、`status=<状态>` 只看某状态、
			 * `all=1` 连已确认完成的也列（默认不列，见 listTasks 的注释）、
			 * `limit=<n>` 上限。
			 */
			/**
			 * 排除掉所有**带动作后缀**的路径：它们各有自己的 handler。
			 *
			 * 用"排除后缀"而不是"只匹配纯 id"是刻意的：`/tasks/<id>` 里的 id
			 * 可能含任意字符（`decodeURIComponent` 之后），逐个校验字符集会
			 * 与 id 生成规则耦死。列后缀更直白，且新增端点时**必须**在这里
			 * 挂一行 —— 漏挂的症状是"新端点返回 405"，立刻能被发现
			 *（不会静默失效）。
			 */
			const TASK_ACTION_SUFFIXES = ["/reply", "/announce", "/status", "/append"];
			if (
				(path === "/tasks" || path.startsWith("/tasks/")) &&
				path !== "/tasks/ref" &&
				!TASK_ACTION_SUFFIXES.some((suffix) => path.endsWith(suffix))
			) {
				if (taskStore === null) {
					sendJson(response, 503, { ok: false, error: "task-store-unavailable" });
					return;
				}
				if (method !== "GET") {
					sendText(response, 405, "tasks: GET list / GET /tasks/<id>", { allow: "GET" });
					return;
				}
				// 单条：连带流水。
				if (path.startsWith("/tasks/")) {
					const id = safeDecode(path.slice("/tasks/".length));
					const task = typeof taskStore.getTask === "function" ? taskStore.getTask(id) : null;
					if (task === null) {
						sendJson(response, 404, { ok: false, error: "task-not-found", id });
						return;
					}
					sendJson(response, 200, {
						ok: true,
						task,
						timeline: typeof taskStore.timeline === "function" ? taskStore.timeline(id) : [],
					});
					return;
				}
				// 列表/汇总。
				const query = new URLSearchParams(String(request.url ?? "").split("?")[1] ?? "");
				const workerId = query.get("worker") ?? "";
				const status = query.get("status") ?? "";
				const limitRaw = Number(query.get("limit"));
				const options = {
					workerId,
					status,
					limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
					includeConfirmed: query.get("all") === "1",
				};
				const summary = typeof taskStore.summarize === "function"
					? taskStore.summarize(options)
					: { total: 0, counts: {}, items: [] };
				sendJson(response, 200, {
					ok: true,
					...summary,
					// 念给用户听的整句（需求 2：便于告诉用户进度）。
					speech: renderProgressSpeech(summary),
				});
				return;
			}

			/**
			 * 需求变更：`POST /tasks/ref` —— 用户**点名一个任务**。
			 *
			 * ## 为什么这条判据必须在宿主
			 *
			 * 用户裁定的规则是「任务边界由用户指定」：只有用户明确说出编号，
			 * 才认为他在指向某个既有任务。判定这件事要靠词表与编号解析
			 * （`parseTaskRef`），而**词表只能有一份** —— 客户端一份、宿主一份
			 * 必然漂移（工单闸与结果确认都踩过这条）。
			 *
			 * 客户端把**用户原话**发上来，宿主判定并回一句可直接念的话术。
			 *
			 * ## 为什么 `none` 也要回 200
			 *
			 * "这句不是点名任务"是一条**正常结论**，不是错误。回 4xx 会让调用方
			 * 把它当异常处理（进 catch、可能重试），而正确处置是"当普通指令继续
			 * 往下走"。所以用 `kind` 表达结论、状态码留给真正的故障。
			 *
			 * body：`{ text }`。返回 `{ ok, kind, short, rest, matched, task?, speech? }`。
			 */
			if (path === "/tasks/ref") {
				if (taskStore === null) {
					sendJson(response, 503, { ok: false, error: "task-store-unavailable" });
					return;
				}
				if (!POST.has(method)) {
					sendText(response, 405, "tasks/ref requires POST", { allow: "POST" });
					return;
				}
				const body = await readJson(request, LIMITS.delegate);
				const text = typeof body?.text === "string" ? body.text : "";
				const ref = parseTaskRef(text);

				// 不是点名单个任务（无明确编号）→ 直接放行给正常对话链路：
				// 绝不因听到「任务」二字就硬拦截并罗列全部任务；由常驻助手结合语境
				// 按需调用只读 `query_tasks` 工具查询数据库并组织回答。
				if (ref.kind === "none") {
					sendJson(response, 200, { ok: true, kind: "none", short: null, rest: "", matched: "" });
					return;
				}

				const task = typeof taskStore.findByShort === "function" ? taskStore.findByShort(ref.short) : null;

				// 查询：直接给一句可念的进度话术（客户端只管念）。
				if (ref.kind === "query") {
					if (task === null) {
						// 用户明确说了编号而库里没有 —— **不能装聋**。可能是号被
						// 清理了，也可能是他记错了，两种都要说清"我没找到"，
						// 而不是把它当成一句普通指令（用户会发现"我说了任务7，
						// 它却答了别的"）。
						const open = listOpenShorts(taskStore);
						sendJson(response, 200, {
							ok: true,
							kind: "query",
							short: ref.short,
							matched: ref.matched,
							found: false,
							task: null,
							speech: renderTaskMissingSpeech({ short: ref.short, open }),
						});
						return;
					}
					sendJson(response, 200, {
						ok: true,
						kind: "query",
						short: ref.short,
						matched: ref.matched,
						found: true,
						task,
						speech: renderTaskOneSpeech(task),
					});
					return;
				}

				// 追加：宿主**只回核对话术**，不在这里写库。
				//
				// ## 为什么追加也要先确认一次（与工单闸同一条纪律）
				//
				// 追加会**真的重新派单**（专家按新内容再跑一遍），与首次派单
				// 同样是有副作用的动作。而语音识别必然有字错 —— "换成 hg38"
				// 听成别的就会让专家跑错方向。念回一遍让用户核对，代价是多问
				// 一句，收益是不白跑一次。
				//
				// 所以这里**不落任何状态**：等客户端念完核对句、用户点头之后，
				// 才由 `/tasks/<id>/append` 真正写库并重派。判据在宿主、动作在
				// 确认之后 —— 与工单闸的形状一致。
				if (task === null) {
					const open = listOpenShorts(taskStore);
					sendJson(response, 200, {
						ok: true,
						kind: "append",
						short: ref.short,
						matched: ref.matched,
						found: false,
						task: null,
						speech: renderTaskMissingSpeech({ short: ref.short, open }),
					});
					return;
				}
				// 终态的任务不能追加（已经了结并经用户确认）。
				if (task.status === TASK_STATUS.USER_CONFIRMED) {
					sendJson(response, 200, {
						ok: true,
						kind: "append",
						short: ref.short,
						matched: ref.matched,
						found: true,
						task,
						accepted: false,
						speech: `${renderShortCode(ref.short) || "这个任务"}已经完成并经您确认了，重新起一件吧。`,
					});
					return;
				}
				sendJson(response, 200, {
					ok: true,
					kind: "append",
					short: ref.short,
					matched: ref.matched,
					found: true,
					accepted: true,
					task,
					addition: ref.rest,
					// 念回核对：带原任务，让用户能发现"点错编号了"。
					speech: renderAppendPrompt({
						short: ref.short,
						task: task.task,
						addition: ref.rest,
						workerLabel: task.label,
					}),
				});
				return;
			}

			/**
			 * 需求变更：`POST /tasks/<id>/append` —— 确认之后**真正追加**。
			 *
			 * ## 为什么和 `/tasks/ref` 分成两步
			 *
			 * 与工单闸完全同构：`/tasks/ref` 只做判定与念核对句（无副作用），
			 * 这个端点在用户点头之后才落库并重派。合成一步的话，识别错的追加
			 * 会**直接改掉**任务正文并重跑 —— 用户还没来得及看见就走了。
			 *
			 * ## 为什么复用**同一个 task id**
			 *
			 * 用户心里那件事只有一件（V2.3 回滚的教训：助手替用户切任务边界，
			 * 切成怎样用户全不知道）。所以追加是"给同一条记录补要求 + 重跑"，
			 * 台账里始终只有一行；幂等由 id 承载。
			 *
			 * body：`{ text?, addition? }`。`text` 是用户原话（宿主自己再切一次
			 * 正文，避免客户端漏传或传错）；`addition` 是已切好的正文（客户端
			 * 从 `/tasks/ref` 拿到的 `rest`）。
			 */
			if (path.startsWith("/tasks/") && path.endsWith("/append")) {
				if (taskStore === null) {
					sendJson(response, 503, { ok: false, error: "task-store-unavailable" });
					return;
				}
				if (!POST.has(method)) {
					sendText(response, 405, "tasks/<id>/append requires POST", { allow: "POST" });
					return;
				}
				const id = safeDecode(path.slice("/tasks/".length, path.length - "/append".length));
				const task = typeof taskStore.getTask === "function" ? taskStore.getTask(id) : null;
				if (task === null) {
					sendJson(response, 404, { ok: false, error: "task-not-found", id });
					return;
				}
				const body = await readJson(request, LIMITS.delegate);
				// 优先用本体传的正文；没有就从原话里现切一次（同一套判据）。
				let addition = typeof body?.addition === "string" ? body.addition.trim() : "";
				if (addition === "") {
					const parsed = parseTaskRef(typeof body?.text === "string" ? body.text : "");
					if (parsed.kind === "append") addition = parsed.rest;
				}
				if (addition === "") {
					// 正文空 = 不知道该追加什么。**如实拒绝**，绝不派一条空活。
					sendJson(response, 422, { ok: false, error: "empty-addition", id });
					return;
				}
				const appended = typeof taskStore.appendInstruction === "function"
					? taskStore.appendInstruction(id, addition)
					: { ok: false, reason: "append-unavailable" };
				if (appended.ok !== true) {
					sendJson(response, 422, {
						ok: false,
						error: appended.reason ?? "append-failed",
						id,
						speech: "这条追加我没记进去，先别急，再说一遍？",
					});
					return;
				}
				// 追加成功后**真的重派**（同一 id、新正文）。
				//
				// 状态要先回到可重跑的位置：`announced` / `run_done` 这些"已经
				// 收尾"的状态不能直接再跑（迁移表管着）。用 `settleStatus` 走
				// 补路版本 —— 它与收尾那条路是同一个入口，两边口径不会漂移。
				const target = appended.task ?? task;
				let resent = { ok: false, error: "delegation-unavailable" };
				let openedSession = false;
				if (delegation !== null && typeof delegation.submit === "function") {
					try {
						const resolved = await resolveDeliverySession(target.workerId, target.task, target.sessionId ?? "");
						if (resolved.ok === true) {
							openedSession = resolved.openedSession === true;
							resent = delegation.submit(target.workerId, target.task, resolved.sessionId, { taskId: id });
						} else {
							resent = { ok: false, error: resolved.error ?? "no-receiving-session" };
						}
					} catch (error) {
						ctx.logger?.warn?.(`voice-assistant: 追加后重派异常 —— ${String(error?.message ?? error)}`);
						resent = { ok: false, error: "delegate-threw" };
					}
				}
				sendJson(response, resent.ok === true ? 200 : 422, {
					ok: resent.ok === true,
					kind: "append",
					id,
					short: Number(target.short ?? 0),
					openedSession,
					error: resent.error,
					task: typeof taskStore.getTask === "function" ? taskStore.getTask(id) : target,
					speech: resent.ok === true
						? renderAppendSpeech({ short: Number(target.short ?? 0), workerLabel: target.label })
						: "追加记下了，但重跑没派出去。",
				});
				return;
			}

			/**
			 * 需求变更：`POST /tasks/<id>/status` —— **通用状态推进接口**。
			 *
			 * ## 为什么还要这个端点（专家不是走 CLI 吗）
			 *
			 * CLI（`lib/task-status-cli.mjs`）是专家**默认**的回报通道：它直连
			 * SQLite，不依赖端口/网络/凭据，最稳。但这个端点仍要留着，因为：
			 *
			 * - **界面/探针/冒烟脚本**需要有 HTTP 入口来推进状态（它们本来就在
			 *   能访问端口的位置，用 HTTP 更自然）；
			 * - **专家万一在能连本机的环境里**（比如它自己起在宿主同一台机器上、
			 *   又拿不到 CLI 路径），有一个备用通道不至于让它"报了没处报"。
			 *
			 * ## 两个通道**共用同一套判据**
			 *
			 * 这里不做任何自己的合法性判断 —— 交给 `settleStatus`（迁移表 +
			 * 补路）。CLI 那侧同样交给它。这样无论专家走哪条路，行为一致。
			 *
			 * ## 与 CLI 的**权限差异**（刻意的，不是遗漏）
			 *
			 * CLI 拦住了 `run_done` / `run_failed` / `announced` / `user_confirmed`
			 * （专家不该改判自己的产出是否有结果，更不该替用户确认）。这里
			 * **不拦** —— 因为这个端点的使用者是宿主自己/界面/探针，它们本来就
			 * 有权推进全部状态。把 CLI 的权限模型照抄过来，会让界面在"手动改
			 * 状态"时被莫名拒绝。
			 *
			 * body：`{ status, note?, result?, reason? }`。
			 */
			if (path.startsWith("/tasks/") && path.endsWith("/status")) {
				if (taskStore === null) {
					sendJson(response, 503, { ok: false, error: "task-store-unavailable" });
					return;
				}
				if (!POST.has(method)) {
					sendText(response, 405, "tasks/<id>/status requires POST", { allow: "POST" });
					return;
				}
				const id = safeDecode(path.slice("/tasks/".length, path.length - "/status".length));
				const task = typeof taskStore.getTask === "function" ? taskStore.getTask(id) : null;
				if (task === null) {
					sendJson(response, 404, { ok: false, error: "task-not-found", id });
					return;
				}
				const body = await readJson(request, LIMITS.delegate);
				const status = typeof body?.status === "string" ? body.status.trim() : "";
				if (status === "") {
					sendJson(response, 400, { ok: false, error: "status-required" });
					return;
				}
				const patch = {};
				if (typeof body?.note === "string" && body.note.trim() !== "") patch.detail = body.note.trim();
				if (typeof body?.result === "string") patch.result = body.result;
				if (typeof body?.reason === "string") patch.reason = body.reason;
				// 走补路版本：与收尾那条路同源，避免"该自愈的地方不自愈"。
				const settle = typeof taskStore.settleStatus === "function" ? taskStore.settleStatus : taskStore.setStatus;
				const moved = settle(id, status, patch);
				sendJson(response, moved.ok === true ? 200 : 422, {
					ok: moved.ok === true,
					reason: moved.reason,
					changed: moved.changed,
					bridged: moved.bridged ?? [],
					task: typeof taskStore.getTask === "function" ? taskStore.getTask(id) : moved.task,
				});
				return;
			}

			/**
			 * 需求变更：`POST /tasks/<id>/reply` 之外，追加确认也走同一条
			 * "用户表态"通道 —— 见下面的 `/append`。此处结束新增端点。
			 */

			/**
			 * V2.5 结果确认（需求 3）：`POST /tasks/<id>/reply`。
			 *
			 * ## 为什么这个端点必须存在
			 *
			 * 需求 3 的核心是「**专家完成**」与「**用户确认完成**」是两种不同的
			 * 状态。而后半段（用户确认）只能由**客户端**触达 —— 用户是对着
			 * 麦克风说的，那句话在浏览器里。判定「这句算确认还是不满意」的
			 * 词表必须只有一处（`lib/task-status.js` 的 `classifyTaskReply`），
			 * 否则客户端一份、宿主一份，必然漂移。
			 *
			 * 所以客户端把**原话**发上来，宿主判定并推进状态、回一句口播。
			 * 与工单闸同一条纪律：**判据在宿主、措辞在宿主、客户端只管念**。
			 *
			 * 三种去向：
			 * - `accept`  → `user_confirmed`（**唯一终态**）；
			 * - `reopen`  → 回 `running`，并**真的重新派单**（同一 task id，
			 *   不新开记录 —— 用户心里那件事只有一件）；
			 * - `unclear` → **不动状态**，回一句"还等着您确认"。用户可能只是
			 *   嗯了一声、或者那句话根本不是说给助手听的，此时推进状态是
			 *   最坏的选择（把"还没确认"记成"已确认"）。
			 *
			 * body：`{ text, sessionId?, worker?, task? }`。`text` 是用户原话。
			 */
			if (path.startsWith("/tasks/") && path.endsWith("/reply")) {
				if (taskStore === null) {
					sendJson(response, 503, { ok: false, error: "task-store-unavailable" });
					return;
				}
				if (!POST.has(method)) {
					sendText(response, 405, "tasks/<id>/reply requires POST", { allow: "POST" });
					return;
				}
				const id = safeDecode(path.slice("/tasks/".length, path.length - "/reply".length));
				const task = typeof taskStore.getTask === "function" ? taskStore.getTask(id) : null;
				if (task === null) {
					sendJson(response, 404, { ok: false, error: "task-not-found", id });
					return;
				}
				const body = await readJson(request, LIMITS.delegate);
				const text = typeof body?.text === "string" ? body.text : "";
				const verdict = classifyTaskReply(text);

				// `unclear` 不推进状态（见上面的长注释）。
				if (verdict.action === "unclear") {
					sendJson(response, 200, {
						ok: true,
						action: "unclear",
						matched: verdict.matched,
						task,
						speech: renderUnclearSpeech({ label: task.label, task: task.task }),
					});
					return;
				}

				// `accept`：只有 `announced` / `run_done` 才该被确认。
				// 更早的状态说明用户是在"确认"一件还没播报的事 —— 那是误触
				// （或者客户端状态不同步），如实拒绝而不是硬推。
				if (verdict.action === "accept") {
					// `run_done` 允许直接确认：用户可能压根没听到播报就先说了
					// "可以了"，此时强求先走 `announced` 是形式主义。
					const movable =
						task.status === TASK_STATUS.ANNOUNCED || task.status === TASK_STATUS.RUN_DONE;
					const moved = movable
						? taskStore.setStatus(id, TASK_STATUS.USER_CONFIRMED)
						: { ok: false, reason: "not-awaiting-confirm" };
					sendJson(response, moved.ok === true ? 200 : 422, {
						ok: moved.ok === true,
						action: "accept",
						matched: verdict.matched,
						reason: moved.reason,
						task: typeof taskStore.getTask === "function" ? taskStore.getTask(id) : task,
						speech:
							moved.ok === true
								? renderAcceptedSpeech({ label: task.label, task: task.task })
								: "这件事现在还不用确认。",
					});
					return;
				}

				// `reopen`：从 `announced` / `run_done` / 失败态出发都合法
				// （失败态说"重试"也归到这里 —— 用户要的是"再来一遍"）。
				//
				// ## 为什么回执要按**出发状态**分两句
				//
				// 用户的心理模型不同：任务**跑完了**却被打回，是"改一版"
				// （`renderReopenSpeech`）；任务**本来就失败了**再说一句，
				// 是"再试一遍"（`renderRetrySpeech`）。用同一句话去回应两种
				// 情形，其中一半必然别扭 —— 而对一个刚跑失败的任务说
				// "我再让它改一版"，用户会以为第一次其实成功了。
				const fromFailed = isFailed(task.status);
				const back = taskStore.setStatus(id, TASK_STATUS.RUNNING, {
					detail: fromFailed ? "用户要求重试" : "用户要求重做",
				});
				if (back.ok !== true) {
					sendJson(response, 422, {
						ok: false,
						action: "reopen",
						matched: verdict.matched,
						reason: back.reason,
						task: typeof taskStore.getTask === "function" ? taskStore.getTask(id) : task,
						speech: "这件事现在的状态没法重跑。",
					});
					return;
				}
				// 真的重新派单（复用同一条记录；原会话若已关闭或缺失则自动新开活跃会话）。
				let resent = { ok: false, error: "delegation-unavailable" };
				let openedSession = false;
				if (delegation !== null && typeof delegation.submit === "function") {
					try {
						const resolved = await resolveDeliverySession(task.workerId, task.task, task.sessionId ?? "");
						if (resolved.ok === true) {
							openedSession = resolved.openedSession === true;
							resent = delegation.submit(task.workerId, task.task, resolved.sessionId, { taskId: id });
						} else {
							resent = { ok: false, error: resolved.error ?? "no-receiving-session" };
						}
					} catch (error) {
						ctx.logger?.warn?.(`voice-assistant: 重做派单异常 —— ${String(error?.message ?? error)}`);
						resent = { ok: false, error: "delegate-threw" };
					}
				}
				sendJson(response, resent.ok === true ? 200 : 422, {
					ok: resent.ok === true,
					action: "reopen",
					matched: verdict.matched,
					openedSession,
					error: resent.error,
					task: typeof taskStore.getTask === "function" ? taskStore.getTask(id) : task,
					// 回执分两句：跑完被打回 = 改一版；本来就失败 = 再试一遍
					// （见上面 `fromFailed` 的注释 —— 心理模型不同，不能共用一句）。
					speech: resent.ok !== true
						? "重跑没派出去。"
						: fromFailed
							? renderRetrySpeech({ label: task.label })
							: renderReopenSpeech({ label: task.label }),
				});
				return;
			}

			/**
			 * V2.5 结果确认（需求 3）：`POST /tasks/<id>/announce`。
			 *
			 * 「结果播报**完成**」是一个**独立状态**（需求 4 原文），而它只能由
			 * 真正出声之后才能置 —— 宿主不知道浏览器什么时候念完。所以客户端
			 * 念完汇报后回调这里，`run_done` → `announced`，宿主随即回一句
			 * **追问**（`renderConfirmPrompt`）交给客户端念。
			 *
			 * ## 为什么要分成两步而不是在汇报里一起念
			 *
			 * 汇报文案是「阿码回报：写好了…」。确认追问是「结果就是这些，
			 * 可以确认完成吗？」。前者是**事实陈述**、后者是**把球交回用户**。
			 * 合成一句会让用户听完就走（没有明确的行为召唤），而分开之后
			 * 追问这一步也变成可观测的（状态 `announced` 就是它的证据）。
			 *
			 * body：`{ speech? }` —— 客户端实际念出的文案，入库存档便于排障
			 * （"到底念了什么"是语音场景最常问的问题）。
			 */
			if (path.startsWith("/tasks/") && path.endsWith("/announce")) {
				if (taskStore === null) {
					sendJson(response, 503, { ok: false, error: "task-store-unavailable" });
					return;
				}
				if (!POST.has(method)) {
					sendText(response, 405, "tasks/<id>/announce requires POST", { allow: "POST" });
					return;
				}
				const id = safeDecode(path.slice("/tasks/".length, path.length - "/announce".length));
				const task = typeof taskStore.getTask === "function" ? taskStore.getTask(id) : null;
				if (task === null) {
					sendJson(response, 404, { ok: false, error: "task-not-found", id });
					return;
				}
				const body = await readJson(request, LIMITS.delegate);
				const spoken = typeof body?.speech === "string" ? body.speech.slice(0, 400) : "";
				const moved = taskStore.setStatus(id, TASK_STATUS.ANNOUNCED, {
					summary: spoken,
					detail: "结果已播报，等用户确认",
				});
				// 已经播报过（幂等）或状态不允许：**不报错**，只是不必再追问。
				// 客户端重复调用是正常的（轮询/重试），当错误回会让它把
				// 一条汇报重播一遍。
				const first = moved.ok === true && moved.changed === true;
				sendJson(response, 200, {
					ok: true,
					first,
					reason: moved.ok === true ? undefined : moved.reason,
					task: typeof taskStore.getTask === "function" ? taskStore.getTask(id) : task,
					speech: first ? renderConfirmPrompt({ label: task.label, task: task.task }) : "",
				});
				return;
			}

			/**
			 * V2.1 自包含识别：
			 *   GET  /asr/status → 内置 SenseVoice / Whisper 的模型与原生可用性
			 *   POST /asr/local  → { engine:'sensevoice'|'whisper', audioBase64, language }
			 *   POST /asr/warm   → { engine:'sensevoice'|'whisper' } 预热子进程（V2.8）
			 *
			 * 这是本插件自己的推理链，不经过 DSH remote，也不需要装
			 * dsh-ears / voice-input-bundle。客户端据此探测并在 UI 里标注。
			 *
			 * `/asr/warm` 是 V2.8 为「语音接收慢」加的：子进程首次要加载
			 * 几百 MB 模型（fp32 实测约 2.8s），把它提前到"用户启用语音"那一刻，
			 * 用户开口时就不再顶在这段冷启动上。幂等，重复调只报现状。
			 */
			if (path === "/asr/status") {
				if (method !== "GET") {
					sendText(response, 405, "asr/status requires GET", { allow: "GET" });
					return;
				}
				if (localAsr === null) {
					sendJson(response, 503, { error: "local-asr-unavailable" });
					return;
				}
				sendJson(response, 200, { ok: true, ...(await localAsr.status()) });
				return;
			}

			if (path === "/asr/warm") {
				if (!POST.has(method)) {
					sendText(response, 405, "asr/warm requires POST", { allow: "POST" });
					return;
				}
				if (localAsr === null) {
					sendJson(response, 503, { error: "local-asr-unavailable" });
					return;
				}
				if (typeof localAsr.warm !== "function") {
					sendJson(response, 503, { error: "asr-warm-unavailable" });
					return;
				}
				let body = {};
				try {
					body = await readJson(request, LIMITS.sessions);
				} catch (error) {
					if (error?.message === "body-too-large") throw error;
					// 空 body 是合法的：引擎会按配置推断，不该 400。
				}
				const requested = String(body?.engine ?? "");
				const engine = requested === "sensevoice" || requested === "whisper"
					? requested
					// 没指定时按配置里生效的引擎预热（与真实识别走同一个），
					// 避免"预热了 whisper、实际用 sensevoice"这种无效预热。
					: (config.asr.local?.enabled !== false && config.asr.engine !== "ears" ? "sensevoice" : "whisper");
				const result = await localAsr.warm(engine);
				// 预热失败不该让客户端把语音当坏掉 —— 回 200 + ok:false，
				// 由客户端留痕（真识别时会自己 fork，只是慢）。
				sendJson(response, 200, { ok: true, ...result });
				return;
			}

			if (path === "/asr/local") {
				if (!POST.has(method)) {
					sendText(response, 405, "asr/local requires POST", { allow: "POST" });
					return;
				}
				if (localAsr === null) {
					sendJson(response, 503, { error: "local-asr-unavailable" });
					return;
				}
				const contentType = String(request.headers?.["content-type"] ?? "").toLowerCase();
				const isBinary = contentType.includes("audio/wav") || contentType.includes("application/octet-stream");
				let engine = "";
				let language = "auto";
				let audio = null;
				if (isBinary) {
					const query = new URL(request.url, "http://127.0.0.1").searchParams;
					engine = String(query.get("engine") ?? request.headers?.["x-asr-engine"] ?? "");
					language = String(query.get("language") ?? request.headers?.["x-asr-language"] ?? "auto");
					audio = await readBody(request, LIMITS.asr);
				} else {
					const body = await readJson(request, LIMITS.asr);
					engine = String(body?.engine ?? "");
					language = String(body?.language ?? "auto");
					const audioBase64 = String(body?.audioBase64 ?? "");
					if (audioBase64 !== "") audio = Buffer.from(audioBase64, "base64");
				}
				if (engine !== "sensevoice" && engine !== "whisper") {
					sendJson(response, 400, { error: "asr-unsupported-engine" });
					return;
				}
				if (!Buffer.isBuffer(audio) || audio.length === 0) {
					sendJson(response, 400, { error: "empty-audio" });
					return;
				}
				try {
					const result = await localAsr.transcribe(engine, audio, language);
					sendJson(response, 200, { ok: true, ...result });
				} catch (error) {
					ctx.logger?.warn?.(`voice-assistant: 内置 ${engine} 转写失败 —— ${error?.message ?? error}`);
					sendJson(response, 502, { error: "asr-local-failed", detail: String(error?.message ?? error) });
				}
				return;
			}

			if (path === "/asr") {
				if (!POST.has(method)) {
					sendText(response, 405, "asr requires POST", { allow: "POST" });
					return;
				}
				if (config.asr.engine !== "http" || config.asr.http.baseURL === "") {
					sendJson(response, 503, { error: "asr-not-configured" });
					return;
				}
				const audio = await readBody(request, LIMITS.asr);
				if (audio.length === 0) {
					sendJson(response, 400, { error: "empty-audio" });
					return;
				}
				const mimeType = String(request.headers["content-type"] ?? "audio/webm");
				const languageHeader = request.headers["x-voice-language"];
				const language = typeof languageHeader === "string" ? languageHeader : config.language;
				try {
					const text = await transcribe(config.asr.http, audio, mimeType, language);
					sendJson(response, 200, { text, via: "http" });
				} catch (error) {
					ctx.logger?.warn?.(`voice-assistant: 上游转写失败 —— ${error?.message ?? error}`);
					sendJson(response, 502, { error: "asr-upstream-failed", detail: String(error?.message ?? error) });
				}
				return;
			}

			if (path === "/tts/local") {
				if (!POST.has(method)) {
					sendText(response, 405, "tts/local requires POST", { allow: "POST" });
					return;
				}
				if (localTts === null || localTts.available !== true) {
					sendJson(response, 503, { error: "local-tts-unavailable" });
					return;
				}
				const body = await readJson(request, LIMITS.tts);
				const text = typeof body?.text === "string" ? body.text.trim() : "";
				if (text === "") {
					sendJson(response, 400, { error: "empty-text" });
					return;
				}
				try {
					const { bytes, contentType } = await localTts.synthesize(text, {
						rate: body?.rate ?? config.tts.rate,
						voice: typeof body?.voice === "string" ? body.voice : config.tts.voice,
					});
					response.writeHead(200, {
						"content-type": contentType,
						"content-length": String(bytes.length),
						"cache-control": "no-store",
					});
					response.end(bytes);
				} catch (error) {
					ctx.logger?.warn?.(`voice-assistant: 本机 WAV TTS 合成失败 —— ${error?.message ?? error}`);
					sendJson(response, 502, { error: "local-tts-failed", detail: String(error?.message ?? error) });
				}
				return;
			}

			if (path === "/tts") {
				if (!POST.has(method)) {
					sendText(response, 405, "tts requires POST", { allow: "POST" });
					return;
				}
				if (config.tts.engine !== "http" || config.tts.http.baseURL === "") {
					sendJson(response, 503, { error: "tts-not-configured" });
					return;
				}
				const body = await readJson(request, LIMITS.tts);
				const text = typeof body?.text === "string" ? body.text : "";
				try {
					const { bytes, contentType } = await synthesize(config.tts.http, text);
					response.writeHead(200, {
						"content-type": contentType,
						"content-length": String(bytes.length),
						"cache-control": "no-store",
					});
					response.end(Buffer.from(bytes));
				} catch (error) {
					ctx.logger?.warn?.(`voice-assistant: 上游合成失败 —— ${error?.message ?? error}`);
					sendJson(response, 502, { error: "tts-upstream-failed", detail: String(error?.message ?? error) });
				}
				return;
			}

			sendJson(response, 404, { error: "unknown-endpoint", path });
		} catch (error) {
			const message = String(error?.message ?? error);
			const status =
				message === "body-too-large"
					? 413
					: message === "invalid-json" || message === "invalid-uri"
						? 400
						: 500;
			if (!response.headersSent) sendJson(response, status, { error: message });
			else response.end();
		}
	}

	const dispose = webServer.register({ kind: "prefix", path: API_PREFIX, handler: route });
	ctx.logger?.info?.(
		`voice-assistant: API 已注册 ${API_PREFIX} （润色 ${config.polish.enabled ? config.polish.style : "关闭"}，ASR ${config.asr.engine}，TTS ${config.tts.engine}）`,
	);
	return dispose;
}
