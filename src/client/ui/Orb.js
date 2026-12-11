/**
 * 语音球浮层：注册到官方 `shell.overlay` 槽。
 *
 * ## 为什么是 `shell.overlay`
 *
 * 这个槽是官方明确留给"悬浮在整个应用之上"的席位（list 槽、可叠加、
 * 默认 click-through）。相比之下 `root` 是单槽 —— 注册进去会把整个
 * 应用框架顶掉。语音球必须与任何界面共存，只有 overlay 是正确选择。
 *
 * ## 交互约定
 *
 * - **单击**：启用 / 唤醒 / 打断播报（按当前状态决定，见 `controller.wake`）。
 * - **长按 600ms**：打开设置面板。避免单击语义过载，同时不引入新按钮。
 * - **右键**：同长按（桌面端习惯）。
 *
 * ## 为什么状态从 store 读而不是 React state
 *
 * 状态由非 React 的音频回调写（识别器 onend、播报 onend），
 * 放进 React state 会立刻遇到闭包陈旧。这里用 `useSyncExternalStore`
 * 直接订阅控制器快照，任何来源的变更都能立刻反映到界面。
 */
import * as React from "react";

import { SILENCE_SUBMIT_MS, STATES } from "../core/constants.js";
import { getController } from "../core/instance.js";
import { h, useStore } from "./dom.js";
import { positionStyle } from "./drag.js";
import { useDrag } from "./useDrag.js";
import { engineOptions } from "../core/asr-preference.js";
import { FOLLOW_CONFIG, formatSeconds, stopDurationOptions } from "../core/silence-preference.js";

/** 长按判定时长（毫秒）。 */
const LONG_PRESS_MS = 600;

/** 球形图标路径（声波）。 */
const GLYPH = "M12 3v18M8 7v10M16 7v10M4 10v4M20 10v4";

/** 状态标签：把互动类型翻成用户一眼能懂的名字（需求④）。 */
const LAST_KIND_LABEL = {
	approval: "最近互动（权限审核）",
	question: "最近互动（模型提问）",
	report: "最近互动（任务汇报）",
};

/** 状态的简短操作提示。 */
const HINTS = {
	[STATES.OFF]: "单击启用语音",
	[STATES.STANDBY]: "说「小凤」唤醒，或单击",
	// 播报结束也落在「正在听」，所以这句要能覆盖两种来路：刚唤醒、刚听完回答。
	[STATES.ACTIVE]: "正在听，接着说就行；说完单击提交",
	[STATES.THINKING]: "思考中，单击可打断",
	[STATES.SPEAKING]: "播报中，单击可打断",
	[STATES.SLEEPING]: "休眠中，单击唤醒",
};

/**
 * 语音球组件。
 */
export function VoiceOrb() {
	const controller = getController();
	if (controller === null) return null;

	const subscribe = React.useCallback((callback) => controller.subscribe(callback), [controller]);
	const getSnapshot = React.useCallback(() => controller.getSnapshot(), [controller]);
	const snapshot = useStore(subscribe, getSnapshot);

	const [panelOpen, setPanelOpen] = React.useState(false);
	const longPressTimer = React.useRef(null);
	const longPressed = React.useRef(false);

	const config = controller.config;
	const status = snapshot.status;

	/** 清除长按计时（useCallback 稳定化，供 useDrag 回调引用）。 */
	const clearLongPress = React.useCallback(() => {
		if (longPressTimer.current !== null) {
			clearTimeout(longPressTimer.current);
			longPressTimer.current = null;
		}
	}, []);

	// V1.6：拟人化音球形象 + 拖拽。拖拽一开始就取消长按判定，
	// 避免"拖一下顺手弹出设置面板"这种恼人的误触。
	const orbUrl = config?.ui?.avatars?.orb ?? "";
	const drag = useDrag({
		storageKey: "orb",
		getSize: () => ({ w: 88, h: 88 }),
		onDragStart: clearLongPress,
	});
	const dragStyle = drag.position !== null ? positionStyle(drag.position) : undefined;

	/** 指针按下：同时交给拖拽 hook 和长按计时。 */
	const onPointerDown = (event) => {
		drag.bind.onPointerDown(event);
		longPressed.current = false;
		clearLongPress();
		longPressTimer.current = setTimeout(() => {
			longPressed.current = true;
			setPanelOpen(true);
		}, LONG_PRESS_MS);
	};

	/** 指针抬起：先让拖拽 hook 收尾；判定为拖拽就不再当作单击。 */
	const onPointerUp = (event) => {
		drag.bind.onPointerUp(event);
		clearLongPress();
		if (drag.wasDrag()) {
			longPressed.current = false;
			return;
		}
		if (longPressed.current) {
			longPressed.current = false;
			return;
		}
		if (status === STATES.OFF) controller.start();
		else if (status === STATES.SLEEPING || status === STATES.STANDBY) controller.wake();
		else if (status === STATES.ACTIVE) {
			// 正在听：单击 = 「我说完了，现在提交」。
			//
			// 这是需求「静音满阈值才算说完」的逃生口 —— 干等是默认行为，
			// 但人总有想立刻要答案的时候。没攒下内容时退化为"重开这一轮"，
			// 给个提示而不是静默无反应。
			if (!controller.submitTurn()) controller.notice("还没听到内容，请直接说。", "info");
		} else controller.interrupt();
	};

	React.useEffect(() => clearLongPress, []);

	// 待提交时每秒刷一次，好让"还有 N 秒提交"真的在走。
	// 状态快照只在 patch 时变化，光靠订阅看不出时间的流逝。
	const [, tickSecond] = React.useState(0);
	const pending = snapshot.pending ?? "";
	// V2.4.8：工单的"还剩 N 秒"也要每秒走 —— 与"待提交倒计时"同一条理由
	// （快照只在 patch 时变，看不出时间在流逝）。按 id 取依赖：同一张工单
	// 的 `deadline` 会因宽限而变，id 不变时下面那个 effect 不该重建。
	const orderId = snapshot.pendingWorkOrder?.id ?? "";
	React.useEffect(() => {
		if (status !== STATES.ACTIVE || pending === "") return undefined;
		const timer = setInterval(() => tickSecond((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, [status, pending]);
	React.useEffect(() => {
		if (orderId === "") return undefined;
		const timer = setInterval(() => tickSecond((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, [orderId]);

	const bubble = (() => {
		if (snapshot.notice !== "") return { text: snapshot.notice, kind: snapshot.noticeKind, tag: "" };
		// V2.4.8：工单优先于其它一切 —— 它是一条**正在等回话**的问句，
		// 用户必须看到"它听到了什么、准备派给谁"才核对得出来。
		//
		// 为什么排在 `partial`（播报中字幕）之后而不是之前：播报内容是
		// `speaker.speak()` 的实时片段，念的正是同一句工单；让字幕先占位，
		// 工单行在念完后接管 —— 否则会在朗读中途反复切换、看着像闪屏。
		//
		// 为什么**不**放进 `notice`：`notice` 有 4.2 秒 TTL，而工单要活
		// 20 秒（`confirm.timeoutMs`），用提示位显示会让它提前消失。
		const order = snapshot.pendingWorkOrder ?? null;
		if (order !== null && snapshot.partial === "") {
			const left = orderCountdown(order);
			return { text: `${order.speech}${left}`, kind: "info", tag: "待确认" };
		}
		if (snapshot.partial !== "" && status === STATES.SPEAKING) {
			return { text: snapshot.partial, kind: "info", tag: "播报" };
		}
		// 正在听且有内容：显示"已攒下的整轮 + 正在说的这半句"，让用户看到
		// 全部会被提交的内容。倒计时是必需的 —— 需求是"静音满阈值才提交"，
		// 不显示等待进度的话界面看起来就像卡住了。
		if (status === STATES.ACTIVE && (pending !== "" || snapshot.partial !== "")) {
			const live = snapshot.partial === "" ? "" : pending === "" ? snapshot.partial : `${pending}${snapshot.partial}`;
			return { text: `${live}${countdownSuffix(snapshot)}`, kind: "info", tag: pending === "" ? "听到" : "待提交" };
		}
		return null;
	})();

	return h(
		"div",
		{
			className: "xfv-root",
			"data-status": status,
			"data-position": config.ui.position,
			"data-xfv": "root",
		},
		panelOpen ? renderPanel(controller, snapshot, () => setPanelOpen(false)) : null,
		bubble !== null && config.ui.showTranscript
			? h(
					"div",
					{ className: "xfv-bubble", "data-kind": bubble.kind },
					bubble.tag !== "" ? h("span", { className: "xfv-tag" }, `${bubble.tag}｜`) : null,
					bubble.text,
				)
			: null,
		h(
			"button",
			{
				type: "button",
				className: "xfv-orb",
				style: dragStyle,
				title: `${HINTS[status] ?? ""}（拖动可移动，长按设置）`,
				"aria-label": `语音助手，当前${snapshot.label}。${HINTS[status] ?? ""}`,
				onPointerDown,
				onPointerMove: drag.bind.onPointerMove,
				onPointerUp,
				onPointerCancel: drag.bind.onPointerUp,
				onPointerLeave: clearLongPress,
				onContextMenu: (event) => {
					event.preventDefault();
					setPanelOpen(true);
				},
				onKeyDown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						onPointerUp({ pointerId: -1 });
					}
				},
			},
			h("span", { className: "xfv-halo" }),
			orbUrl !== ""
				? h("img", {
						className: "xfv-orb-face",
						src: orbUrl,
						alt: "",
						draggable: false,
						"aria-hidden": "true",
					})
				: h(
						"svg",
						{
							className: "xfv-glyph",
							viewBox: "0 0 24 24",
							fill: "none",
							strokeWidth: 1.9,
							strokeLinecap: "round",
							"aria-hidden": "true",
						},
						h("path", { d: GLYPH, stroke: "currentColor" }),
					),
			h("span", { className: "xfv-dot" }),
		),
	);
}

/**
 * 拼出"还有 N 秒自动提交"的后缀（给用户看等待进度）。
 *
 * 用截止时刻现算，而不是让控制器每秒 patch —— 每秒写状态快照会把整棵
 * 订阅树刷 60 次/分钟，纯属浪费。
 *
 * @param snapshot - 当前快照。
 * @returns 形如 `（还有 42 秒自动提交）` 的字符串；算不出来时返回空串。
 */
function countdownSuffix(snapshot) {
	const dueAt = snapshot.pendingDueAt;
	if (typeof dueAt !== "number") return "";
	const left = Math.ceil((dueAt - Date.now()) / 1000);
	if (left <= 0) return "（即将提交）";
	return `（还有 ${left} 秒自动提交）`;
}

/**
 * 拼出"还有 N 秒作废"的后缀（V2.4.8 工单）。
 *
 * 与 `countdownSuffix` 同一手法（用截止时刻现算，不由控制器每秒 patch），
 * 但**必须分开一个函数**：工单的档位语义完全不同 —— 那边是"到点就提交"，
 * 这边是"到点就作废"。合成一个函数就得传语义参数，反而更容易漂移。
 *
 * 剩 0 秒时显示「即将作废」而不是负秒：计时器可能因为主线程忙而晚几十毫秒
 * 兑现，显示负数会让用户以为卡住了。
 *
 * @param order - 工单投影（`{ deadline }`）。
 * @returns 形如 `（还有 12 秒确认）` 的字符串；算不出来时返回空串。
 */
function orderCountdown(order) {
	const deadline = order?.deadline;
	if (typeof deadline !== "number") return "";
	const left = Math.ceil((deadline - Date.now()) / 1000);
	if (left <= 0) return "（即将作废）";
	return `（还有 ${left} 秒确认）`;
}

/**
 * 会话切换区（需求 ②）。
 *
 * ## 为什么必须是独立组件，而不是 renderPanel 里的一个函数（真机踩坑）
 *
 * 这段最早写成 `renderSessions(controller, snapshot)` 由 `renderPanel` 直接
 * 调用。它里面有 `useState` / `useEffect` —— 而 `renderPanel` 只在
 * `panelOpen === true` 时才被调用，于是：
 *
 * ```
 * 面板开着 → 组件这次渲染多出 3 个 hook
 * 面板关着 → 又少 3 个
 * ```
 *
 * React 要求同一组件的 hook **调用顺序与数量在每次渲染间完全一致**，
 * 这就直接抛 `Minified React error #310`（"Rendered more hooks than during
 * the previous render"），整个 `shell.overlay` 槽条目崩掉、语音球消失。
 *
 * 根因是把带 hook 的逻辑写成了**条件调用的普通函数**：hook 是记在"当前
 * 渲染中的组件"账上的，普通函数不会自开一个 hook 账本。提成真正的组件
 * （`h(SessionsSection, …)`）之后，它的 hook 归自己的 fiber 管，
 * 条件渲染它就完全合法 —— 这也是 React 里条件渲染的正确写法：**条件放在
 * 组件外层，hooks 放在组件内部**。
 *
 * 注意：本文件里的 `renderPanel` / `renderSessions` 这类 `renderXxx` 命名
 * 是"返回元素树的普通函数"，**绝不能在里面调 hook**。要用 hook 就提组件。
 *
 * ## 为什么列表要等用户展开才拉
 *
 * `ctx.sessions.refresh()` 是一次宿主往返。面板一打开就拉，会让"看一眼
 * 状态"这种轻量操作也付网络代价；而本地投影（`listSessions()`）不发请求，
 * 但可能落后于宿主的真实状态。折中是：**展开时拉一次**，之后用投影，
 * 列表里给一个显式的"刷新"。
 *
 * @param props - `{ controller, snapshot }`。
 */
function SessionsSection(props) {
	const { controller, snapshot } = props;
	const [open, setOpen] = React.useState(false);
	const [rows, setRows] = React.useState([]);
	const [busy, setBusy] = React.useState(false);

	const reload = React.useCallback(
		async (withRefresh) => {
			setBusy(true);
			try {
				if (withRefresh) await controller.refreshSessions();
				setRows(controller.listSessions());
			} finally {
				setBusy(false);
			}
		},
		[controller],
	);

	// 展开时才拉一次宿主列表（见上面的取舍）。
	React.useEffect(() => {
		if (!open) return undefined;
		reload(true);
		return undefined;
	}, [open, reload]);

	const target = snapshot.sessionTarget ?? { mode: "", label: "尚未建立", id: null };
	const currentId = target.id;

	/** 切换后的统一收尾：重拉列表并折叠选择器。 */
	const act = async (operation) => {
		setBusy(true);
		try {
			await operation();
			setRows(controller.listSessions());
			setOpen(false);
		} finally {
			setBusy(false);
		}
	};

	return h(
		"div",
		{ className: "xfv-sessions" },
		h(
			"div",
			{ className: "xfv-sessions-head" },
			h("span", { className: "k" }, "语音去向"),
			h("span", { className: "v", "data-mode": target.mode }, target.label),
		),
		h(
			"div",
			{ className: "xfv-actions" },
			h(
				"button",
				{ type: "button", className: "xfv-btn", onClick: () => setOpen((value) => !value), disabled: busy },
				open ? "收起会话列表" : "切换会话…",
			),
			h(
				"button",
				{
					type: "button",
					className: "xfv-btn",
					disabled: busy,
					onClick: () => act(() => controller.newSession({})),
				},
				"新建会话",
			),
			target.mode !== "persistent"
				? h(
						"button",
						{
							type: "button",
							className: "xfv-btn",
							disabled: busy,
							onClick: () => act(() => controller.backToAssistant()),
						},
						"回到常驻助手",
					)
				: null,
		),
		open
			? h(
					"div",
					{ className: "xfv-session-list" },
					rows.length === 0
						? h("div", { className: "xfv-hint" }, busy ? "正在读取会话…" : "没有可切换的会话。")
						: rows.map((row) =>
								h(
									"button",
									{
										type: "button",
										className: "xfv-session-item",
										key: row.id,
										"data-current": row.id === currentId ? "true" : "false",
										disabled: busy,
										onClick: () => act(() => controller.switchSession(row.id)),
									},
									h("span", { className: "t" }, row.title),
									h(
										"span",
										{ className: "m" },
										[
											row.running ? "运行中" : "",
											row.id === currentId ? "当前" : "",
											row.cwd === "" ? "" : shortPath(row.cwd),
										]
											.filter((part) => part !== "")
											.join(" · "),
									),
								),
							),
					h(
						"div",
						{ className: "xfv-actions" },
						h(
							"button",
							{ type: "button", className: "xfv-btn", onClick: () => reload(true), disabled: busy },
							"刷新列表",
						),
					),
				)
			: null,
	);
}

/**
 * V2.4 需求④：专家会话状态区（逐个改 活跃/挂起/完结）。
 *
 * ## 为什么和上面的 `SessionsSection` 是两个组件
 *
 * `SessionsSection` 管的是**小凤自己的语音去向**（DSH 会话投影：切换到哪个
 * 会话去说话）。这里是**每位专家名下的会话状态机** —— 两套"会话"概念在
 * 数据源、操作、后果上都不同，硬合一个组件只会让两边都难懂。
 *
 * ## 为什么是独立组件（老坑）
 *
 * 同 `SessionsSection`：里面有 `useState` / `useEffect`，而 `renderPanel`
 * 是"条件调用的普通函数"。hook 必须挂在真正的组件 fiber 上，否则面板开合
 * 会让 hook 数量变化 → React error #310 → 整个浮层槽崩掉、语音球消失。
 *
 * ## 交互约定（需求④原文：状态改变必须由用户确认）
 *
 * 每个会话一行，右侧三颗按钮「活跃 / 挂起 / 完结」，**点击即确认**。
 * 不额外弹确认框：按钮本身就是显式动作，再弹一层是把用户的确认问两遍。
 * 当前状态那颗按钮高亮（`data-on`），所以"点哪个会变成什么"没有歧义。
 *
 * @param props - `{ controller, snapshot }`。
 */
function ExpertSessionsSection(props) {
	const { controller, snapshot } = props;
	const [open, setOpen] = React.useState(false);
	const [busy, setBusy] = React.useState(false);
	const [rows, setRows] = React.useState(null);

	const load = React.useCallback(async () => {
		setBusy(true);
		try {
			setRows(await controller.refreshExpertSessions());
		} finally {
			setBusy(false);
		}
	}, [controller]);

	// 展开时拉一次（与会话列表同一取舍：展开才付网络代价）。
	React.useEffect(() => {
		if (!open) return undefined;
		load();
		return undefined;
	}, [open, load]);

	const view = rows ?? snapshot.expertSessions ?? {};
	const experts = (controller.config.routing?.workers ?? []).filter((w) => w.id !== "general");
	const anySession = Object.keys(view).length > 0;

	/** 点状态按钮：交给 controller（它负责调宿主 + 刷新 + 播报）。 */
	const pick = async (workerId, sessionId, status) => {
		setBusy(true);
		try {
			await controller.setExpertSessionStatus(workerId, sessionId, status);
			setRows(await controller.refreshExpertSessions());
		} finally {
			setBusy(false);
		}
	};

	return h(
		"div",
		{ className: "xfv-sessions" },
		h(
			"div",
			{ className: "xfv-sessions-head" },
			h("span", { className: "k" }, "专家会话"),
			h(
				"span",
				{ className: "v" },
				open ? "改状态后立即生效" : "每位专家同时只有一个活跃会话",
			),
		),
		h(
			"div",
			{ className: "xfv-actions" },
			h(
				"button",
				{ type: "button", className: "xfv-btn", onClick: () => setOpen((value) => !value), disabled: busy },
				open ? "收起专家会话" : "管理专家会话…",
			),
			open
				? h("button", { type: "button", className: "xfv-btn", onClick: load, disabled: busy }, "刷新")
				: null,
		),
		open
			? h(
					"div",
					{ className: "xfv-expert-sessions" },
					!anySession
						? h("div", { className: "xfv-hint" }, busy ? "正在读取…" : "还没有专家会话。")
						: experts.map((worker) => {
								const entry = view[worker.id];
								const sessions = entry?.sessions ?? [];
								if (sessions.length === 0) return null;
								return h(
									"div",
									{
										className: "xfv-expert-sessions-group",
										key: worker.id,
										// 探针锚点 + 样式钩子：按专家定位一组会话行。
										"data-xfv": "session-group",
										"data-worker": worker.id,
									},
									h(
										"div",
										{ className: "name" },
										h("span", null, worker.label ?? worker.id),
										h(
											"span",
											null,
											entry?.activeSessionId
												? `活跃 ${sessions.findIndex((s) => s.sessionId === entry.activeSessionId) + 1}`
												: "无活跃会话",
										),
									),
									sessions.map((session) =>
										h(
											"div",
											{
												className: "xfv-session-row",
												key: session.sessionId,
												"data-status": session.status ?? (session.active ? "active" : "suspended"),
												// 探针锚点：真浏览器验证要能定位"哪个专家的哪一行"。
												"data-xfv": "session-row",
												"data-session-id": session.sessionId,
											},
											h(
												"span",
												{ className: "label", title: session.label ?? "" },
												session.label ?? "未命名",
											),
											h(
												"span",
												{ className: "st" },
												{ active: "活跃", suspended: "挂起", finished: "完结" }[
													session.status ?? (session.active ? "active" : "suspended")
												] ?? "—",
											),
											h(
												"span",
												{ className: "picks" },
												...[
													{ status: "active", text: "活跃" },
													{ status: "suspended", text: "挂起" },
													{ status: "finished", text: "完结" },
												].map((option) =>
													h(
														"button",
														{
															type: "button",
															key: option.status,
															// 当前状态高亮；已是活跃再点活跃无意义但无害（幂等）。
															"data-on": (session.status ?? (session.active ? "active" : "suspended")) === option.status ? "true" : "false",
															// 探针锚点：`[data-xfv="session-pick"][data-status-pick="suspended"]`
															"data-xfv": "session-pick",
															"data-status-pick": option.status,
															disabled: busy,
															onClick: () => pick(worker.id, session.sessionId, option.status),
														},
														option.text,
													),
												),
											),
										),
									),
								);
							}),
				)
			: null,
	);
}

/**
 * 把工作目录压短（面板窄，完整路径会撑破布局）。
 * @param cwd - 完整路径。
 * @returns 缩略路径。
 */
function shortPath(cwd) {
	const normalized = String(cwd).replace(/[\\/]+$/, "");
	const parts = normalized.split(/[\\/]/).filter((part) => part !== "");
	if (parts.length <= 2) return normalized;
	return `…/${parts.slice(-2).join("/")}`;
}

/**
 * 「唤醒自检」行（V2.4.4）。
 *
 * 为什么要有：待机时识别结果**完全不显示**，所以"唤不醒"在界面上永远只有
 * 一个表现：没反应。但它至少对应三种原因 —— 音频没录到、被 VAD 字节下限
 * 丢掉、识别成别的字。点一下按钮录 3 秒，把**模型实际听到的原文**显示出来，
 * 三种原因立刻分得清，用户也不必再来回描述"喊了没用"。
 *
 * 用 `useState` 管忙碌态是安全的：这是独立组件，hook 顺序固定
 * （不能在 `renderPanel` 里直接调用带 hook 的组件，见 KeepWakeSection 注释）。
 */
function SelfCheckRow(props) {
	const { controller, snapshot } = props;
	void snapshot.selfCheckAt; // 读它，确保自检结束后本行会重渲染
	const [busy, setBusy] = React.useState(false);
	const result = controller.selfCheck ?? null;

	const onClick = React.useCallback(async () => {
		setBusy(true);
		try {
			await controller.selfCheckWake(3000);
		} finally {
			setBusy(false);
		}
	}, [controller]);

	let hint = "点一下，说「小凤」";
	if (busy) hint = "正在录 3 秒…";
	else if (result) {
		if (result.ok === false) hint = `失败：${result.error}`;
		else if (result.hit) hint = `✓ 听到「${result.text}」`;
		else hint = `听到「${result.text === "" ? "（空）" : result.text}」，未命中`;
	}

	return h(
		"div",
		{ className: "xfv-asr-row", title: "录 3 秒做一次识别，显示模型实际听到的原文" },
		h("span", { className: "xfv-asr-label" }, "唤醒自检"),
		h(
			"button",
			{
				type: "button",
				className: "xfv-mini-btn",
				"data-xfv": "self-check",
				disabled: busy,
				onClick,
			},
			busy ? "录制中…" : "开始自检",
		),
		h("span", { className: "xfv-asr-hint" }, hint),
	);
}

/**
 * 识别方式 / 语言 / 自检（设置面板的 ASR 段）。
 *
 * `onChange` 直接调 `controller.selectAsr()` —— 它一次性完成"改偏好 +
 * 落 localStorage + 换引擎 + 广播"，界面上的「识别」行会立刻跟着变。
 * 不另存 React state：真相在 controller 的偏好里，state 只会漂移。
 *
 * @param props - `{ controller, snapshot }`。
 */
function AsrSection(props) {
	const { controller, snapshot } = props;
	const preference = controller.asrPreference ?? { engine: "auto", language: "auto", manual: false };
	const options = engineOptions({
		ears: controller.earsAvailable === true,
		sensevoice: controller.speechAvailable === true,
		http: controller.config.asr?.httpReady === true,
	});
	// 探测完成会 patch 一个 speechProbeAt，读它强制本组件随探测结果刷新。
	void snapshot.speechProbeAt;

	const currentEngine = preference.manual ? preference.engine : "auto";
	const onEngine = React.useCallback(
		(event) => {
			controller.selectAsr(event.target.value);
		},
		[controller],
	);
	const onLanguage = React.useCallback(
		(event) => {
			controller.selectAsr("sensevoice", event.target.value);
		},
		[controller],
	);

	return h(
		"div",
		{ className: "xfv-asr-section" },
		h(
			"label",
			{ className: "xfv-asr-row" },
			h("span", { className: "xfv-asr-label" }, "识别方式"),
			h(
				"select",
				{ className: "xfv-select", value: currentEngine, onChange: onEngine },
				...options.map((option) =>
					h(
						"option",
						{ key: option.value, value: option.value, disabled: option.available === false },
						`${option.label}${option.available === false ? "（未检测到）" : ""}`,
					),
				),
			),
		),
		currentEngine === "sensevoice"
			? h(
					"label",
					{ className: "xfv-asr-row" },
					h("span", { className: "xfv-asr-label" }, "识别语言"),
					h(
						"select",
						{ className: "xfv-select", value: preference.language, onChange: onLanguage },
						...(controller.speechLanguages ?? ["auto", "zh", "en", "yue", "ja", "ko"]).map((lang) =>
							h("option", { key: lang, value: lang }, lang),
						),
					),
				)
			: null,
		h(SelfCheckRow, { controller, snapshot }),
	);
}

/**
 * 「休眠常听唤醒词」开关（V2.4.2）。
 *
 * 不持有 React state：真相在 `controller.config.sleep.keepWakeWord`，
 * `setKeepWakeWord()` 会 patch 一个字段触发重渲染；多存一份 state 只会漂移。
 * 与 AsrSection 一样用 `h(Section, …)` 挂载，不能在 renderPanel 里直接调用。
 *
 * @param props - `{ controller, snapshot }`。
 */
function KeepWakeSection(props) {
	const { controller, snapshot } = props;
	void snapshot.keepWakeWordAt; // 读它，确保开关变更后面板会重渲染
	const on = controller.keepWakeWord !== false;
	return h(
		"label",
		{ className: "xfv-asr-row", title: "关闭后休眠会释放麦克风，需点语音球或快捷键唤醒" },
		h("span", { className: "xfv-asr-label" }, "休眠常听唤醒词"),
		h("input", {
			type: "checkbox",
			className: "xfv-check",
			checked: on,
			"data-xfv": "keep-wake-toggle",
			onChange: (event) => controller.setKeepWakeWord(event.target.checked),
		}),
		h("span", { className: "xfv-asr-hint" }, on ? "喊「小凤」随时唤醒（本地识别）" : "休眠时释放麦克风"),
	);
}

/**
 * 「停止时长」选择器（静音多久算这一轮说完）。
 *
 * 与 AsrSection / KeepWakeSection 一样是独立组件：里面有 `useCallback`，
 * 必须在 renderPanel 里以 `h(StopDurationSection, …)` 挂载，不能在条件分支里直接调用。
 * 不持有 React state —— 真相在 controller 的偏好里，只读快照的 `stopDurationAt`
 * 触发重渲染，多存一份 state 只会漂移。
 *
 * @param props - `{ controller, snapshot }`。
 */
function StopDurationSection(props) {
	const { controller, snapshot } = props;
	void snapshot.stopDurationAt;
	const selected = controller.stopSilencePreference === null
		? String(FOLLOW_CONFIG)
		: String(controller.stopSilencePreference);
	const onChange = React.useCallback(
		(event) => controller.setStopSilence(event.target.value),
		[controller],
	);
	return h(
		"label",
		{
			className: "xfv-asr-row",
			title: "静音多久算这轮说完；改设置不会立刻提交已攒内容，等不及请单击语音球",
		},
		h("span", { className: "xfv-asr-label" }, "停止时长"),
		h(
			"select",
			{ className: "xfv-select", value: selected, onChange, "data-xfv": "stop-duration" },
			...stopDurationOptions(controller.baseSilenceMs).map((option) =>
				h("option", { key: option.value, value: option.value }, option.label),
			),
		),
	);
}

/**
 * 渲染设置/状态面板。
 * @param controller - 语音控制器。
 * @param snapshot - 当前快照。
 * @param onClose - 关闭回调。
 */
function renderPanel(controller, snapshot, onClose) {
	const engineLabel = {
		webspeech: "浏览器识别",
		"webspeech-fallback": "浏览器识别（已降级）",
		http: "上游转写",
		"http-fallback": "上游转写（已降级）",
		ears: "内置本地 Whisper",
		sensevoice: "内置本地 SenseVoice",
		none: "无可用引擎",
	}[snapshot.engine] ?? snapshot.engine;

	const polishLabel =
		snapshot.polishVia === "llm"
			? "模型润色"
			: snapshot.polishVia === "rules"
				? "规则清理"
				: snapshot.polishVia === "raw"
					? "原样发送"
					: controller.config.polish.enabled
						? "就绪"
						: "已关闭";

	return h(
		"div",
		{ className: "xfv-panel", role: "dialog", "aria-label": "语音助手设置" },
		h(
			"div",
			{ className: "xfv-panel-head" },
			h("span", { className: "xfv-title" }, "小凤 · 语音助手"),
			h("button", { type: "button", className: "xfv-close", onClick: onClose, "aria-label": "关闭" }, "×"),
		),
		row("状态", snapshot.label),
		row("唤醒词", `${controller.config.wake.word}${controller.config.wake.aliases.length > 0 ? `（含 ${controller.config.wake.aliases.length} 个同音）` : ""}`),
		row("识别", engineLabel),
		// 识别方式选择：用户可自主切换引擎 / SenseVoice 语言，即时生效并持久化。
		// 以组件形式挂载（不是函数调用），否则 hook 数量随面板开合变化会打崩浮层。
		h(AsrSection, { controller, snapshot }),
		row("润色", polishLabel),
		// 两层架构：路由开关 + 最近一次派给了哪位 worker 专家。
		row(
			"专家路由",
			controller.config.routing?.enabled === true
				? snapshot.routedWorker === ""
					? `开启（${(controller.config.routing.workers ?? []).length} 位专家；最近一条未分派/派给小凤）`
					: `开启 → ${snapshot.routedWorker}`
				: "已关闭",
		),
		row("休眠", `${Math.round(controller.config.sleep.idleTimeoutMs / 1000)} 秒无语音（播报完也按这个计时）`),
		// V2.6：播报期间开麦、可打断并记住话头。有断点时把"说继续能接上"
		// 写在面板上，用户不必猜这个机制是否生效。
		row(
			"插话续说",
			controller.config.turn?.barge === false
				? "已关闭（播报时关麦）"
				: controller.threadMemory?.has(controller.threadScope())
					? "开启（有断点，说「继续」接上）"
					: "开启（打断后说「继续」接上）",
		),
		// V2.4.8：工单确认闸。派单是有副作用的动作，所以识别出结果后先把
		// 「任务 + 目标」念回成一张工单，等用户**语音**确认才真派。
		// 当前有工单在等确认时，把它连倒计时一起显示在这里 —— 设置面板与
		// 语音球的 HUD 都看得到（用户可能开着设置面板在核对）。
		row(
			"派单确认",
			controller.config.confirm?.enabled === false
				? "已关闭（识别后直接派单）"
				: snapshot.pendingWorkOrder
					? `待确认：${snapshot.pendingWorkOrder.task}${orderCountdown(snapshot.pendingWorkOrder)}`
					: `开启（念回工单，语音确认后才派；${Math.round((controller.config.confirm?.timeoutMs ?? 20000) / 1000)} 秒未确认即作废）`,
		),
		// V2.4.2：休眠常听唤醒词的开关。默认开（内置识别是本地推理，音频
		// 只走 127.0.0.1，不上传云端），关掉后休眠真正释放麦克风。
		// 用独立组件挂载而不是直接调函数：与 AsrSection 同理，避免面板开合
		// 时 hook 数量变化打崩浮层。
		h(KeepWakeSection, { controller, snapshot }),
		// V1.3 委托汇报：派单期间显示"处理中"，完成后这里留最近一条要点。
		// 只看"专家路由"会以为派完单就没下文了 —— 用户需要一条可见的回执。
		row(
			"后台任务",
			(snapshot.pendingDelegations ?? 0) > 0
				? `${snapshot.pendingDelegations} 项处理中（完成后我会汇报要点）`
				: "无在途任务",
		),
		// 需求④：三类互动（审批 / 提问 / 汇报）走**同一条按时间的流**，
		// 这条留的是最近一条的原话。标签随类型变 —— 都写"最近汇报"会让
		// 用户以为念的是任务结果，实际可能是"某工具需要你去界面允许"。
		row(LAST_KIND_LABEL[String(snapshot.lastInteractionKind ?? "")] ?? "最近互动", snapshot.lastReport === "" ? "暂无" : snapshot.lastReport),
		// 互动流的总闸 + 两类旁听的开关（与宿主侧配置同口径，只读展示）。
		// 为什么把"不做语音代答"写死在这里：用户会对着屏幕喊"允许"，
		// 提前说清比事后解释便宜。
		row(
			"互动流",
			controller.config.interactions?.enabled === false
				? "已关闭（不播报审批 / 提问 / 汇报）"
				: `已开启（审批 ${controller.config.interactions?.announceApprovals === false ? "关" : "开"}，提问 ${controller.config.interactions?.announceQuestions === false ? "关" : "开"}；只播报，不代答）`,
		),
		row("完成判据", `静音 ${formatSeconds(controller.stopSilenceMs ?? SILENCE_SUBMIT_MS)} 秒提交（单击语音球可立即提交）`),
		// 同一旋钮的用户层入口：切档即时生效、刷新保留，「跟随配置」退回宿主值。
		h(StopDurationSection, { controller, snapshot }),
		row("回声抑制", controller.config.turn?.echoGuard === false ? "已关闭" : "已开启"),
		// 常驻会话在侧边栏的标注名。为什么不是"隐藏"：DSH 没有安全的隐藏
		// 机制（归档会让助手哑掉、subagent 标记会让会话连不上），所以需求 ①
		// 的落点是"可见但一眼可辨"。把标注名显示在这里，用户对得上侧边栏里
		// 那一条到底是哪来的。
		row(
			"常驻会话标注",
			controller.config.session?.label === ""
				? "未设置（用自动标题）"
				: `${controller.config.session?.label ?? "小凤 · 常驻助手"}（侧边栏可见）`,
		),
		// 全局记忆：注册在根作用域的 prompt 段，对 DSH 全部会话生效。
		row(
			"全局记忆",
			controller.config.memory?.active === true
				? "已生效（对全部会话）"
				: controller.config.memory?.global === true
					? "已开启但未生效（正文为空或服务不可用）"
					: "未开启",
		),
		// 提问应答：**只做「模型提问」，不碰「工具审批」**。
		//   * 关闭 → 连旁听都不做（不念问题）
		//   * 已接入 → 显示当前是否正等作答
		//
		// 为什么把"工具审批不做"写进界面：用户会以为"语音助手能审批"，
		// 结果发现喊"允许"没用。提前说清楚比事后解释便宜。
		//
		// **范围说明必须任何时候都在**：早先只在"空闲"分支带这句，于是
		// 一进入待答态就消失了 —— 而那正是用户最可能对着屏幕喊"允许"的
		// 时刻（真机冒烟就是这么抓出来的）。所以拆成"状态 + 恒定范围"。
		row(
			"语音应答",
			`${questionSummary(controller)}（只答模型提问，工具审批请在界面操作）`,
		),
		// 会话切换区。**以组件形式渲染**（`h(SessionsSection, …)`）而不是
		// 调用 `renderSessions(...)` —— 后者会在 renderPanel 的调用栈里
		// 执行它的 useState，React 会直接抛 error #310 把浮层槽打崩。
		// 详见 SessionsSection 的注释。
		h(SessionsSection, { controller, snapshot }),
		// V2.4 需求④：专家会话状态机。与上面那个"语音去向"是两套会话概念，
		// 故独立成区（见 ExpertSessionsSection 的注释）。
		h(ExpertSessionsSection, { controller, snapshot }),
		row("语音会话", snapshot.sessionId === null ? "尚未创建" : String(snapshot.sessionId).slice(0, 8)),
		snapshot.error !== "" ? row("最近错误", snapshot.error) : null,
		h(
			"div",
			{ className: "xfv-actions" },
			h(
				"button",
				{
					type: "button",
					className: "xfv-btn",
					"data-primary": "true",
					onClick: () => (snapshot.status === STATES.OFF ? controller.start() : controller.wake()),
				},
				snapshot.status === STATES.OFF ? "启用语音" : "唤醒",
			),
			h(
				"button",
				{
					type: "button",
					className: "xfv-btn",
					onClick: () => controller.say("你好，我是小凤。语音链路正常。"),
				},
				"试听",
			),
			h(
				"button",
				{
					type: "button",
					className: "xfv-btn",
					onClick: () => controller.sleep(),
					disabled: snapshot.status === STATES.SLEEPING || snapshot.status === STATES.OFF,
				},
				"休眠",
			),
			h(
				"button",
				{
					type: "button",
					className: "xfv-btn",
					onClick: () => controller.stop(),
					disabled: snapshot.status === STATES.OFF,
				},
				"停用",
			),
		),
		snapshot.history.length > 0
			? h(
					"div",
					{ className: "xfv-history" },
					snapshot.history.map((item, index) =>
						h(
							"div",
							{ className: "xfv-history-item", key: `${item.time}-${index}` },
							h("b", null, item.role === "user" ? "你说：" : "小凤："),
							item.text.length > 60 ? `${item.text.slice(0, 60)}…` : item.text,
						),
					),
				)
			: null,
		h(
			"div",
			{ className: "xfv-hint" },
			"快捷键 ",
			h("span", { className: "xfv-kbd" }, "Alt"),
			" + ",
			h("span", { className: "xfv-kbd" }, "Shift"),
			" + ",
			h("span", { className: "xfv-kbd" }, "V"),
			" 唤醒 / 休眠。长按语音球打开此面板。",
		),
	);
}

/**
 * 一行键值。
 * @param key - 左侧说明。
 * @param value - 右侧值。
 */
function row(key, value) {
	return h("div", { className: "xfv-row" }, h("span", { className: "k" }, key), h("span", { className: "v" }, value));
}

/**
 * 面板里"语音应答"那一行的状态短语（不含范围说明）。
 *
 * 三种状态必须分得清，而且措辞要**如实**：
 *   - 有 `continued` 问题 → 能语音答，说"可以直接说答案"；
 *   - 有 `open` 问题 → 界面还能答，语音插不进去（DSH 的 `answer()`
 *     只收 `continued`），说"我念给您听"；
 *   - 没问题 → 报"已接入"或"未接入"。
 *
 * ⚠️ 措辞不要说"未接入（该会话无提问投影）"这种**把实现细节当结论**的话：
 * 投影为空在本机默认配置（legacy）下是**正常**的，而播报走的是事件流，
 * 与投影无关。说成"没接入"会让用户以为功能坏了。
 *
 * @param controller - 语音控制器。
 * @returns 状态短语。
 */
function questionSummary(controller) {
	const current = controller.getSnapshot().question;
	if (current !== null && current !== undefined) {
		return current.state === "continued" ? "正等您作答，可以直接说答案" : "问题在界面上，我念给您听";
	}
	// 桥是否绑过会话（播报不依赖它，但能反映"会话就绪了没有"）。
	const bound = controller.questions?.sessionId !== null && controller.questions?.sessionId !== undefined;
	return bound ? "已接入，暂无待答问题" : "等会话就绪后开始旁听";
}
