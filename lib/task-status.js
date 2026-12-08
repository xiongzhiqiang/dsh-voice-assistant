/**
 * 任务状态机（V2.5，纯逻辑）。
 *
 * ## 这一层解决什么
 *
 * 「这个任务跑到哪一步了」在 V2.4 之前**只活在内存里**：`lib/delegation.js`
 * 的 `jobs` Map 记着在途任务，进程一重启就空了；汇报也只进内存队列。
 * 用户问「我刚才让它干的那个活呢」，助手**无从回答** —— 因为没有一处持久记录。
 *
 * V2.5 把任务状态提升为**一等资源**：落 SQLite（见 `lib/task-store.js`），
 * 而「有哪些状态、允许怎么迁移」这条判据单独放在这里 —— 与
 * `src/client/core/work-order.js` 同一条纪律：**判据写成纯函数**，
 * 可以脱离 DSH、脱离数据库穷举验证。
 *
 * ## 需求原文里的七个状态（一个不多、一个不少）
 *
 * | 值 | 中文标签 | 谁产生 | 允许转到 |
 * |---|---|---|---|
 * | `env_ok` | 环境检测通过 | 宿主：派单前检测通过 | running / run_failed |
 * | `env_failed` | 环境安装出错 | 宿主：检测不过且安装失败 | env_ok / running（重试） |
 * | `running` | 正在运行 | 宿主：任务已投给专家 | run_done / run_failed |
 * | `run_failed` | 运行出错 | 宿主：超时 / 异常 / 无产出 | running（重跑） |
 * | `run_done` | 运行完成 | 宿主：专家回报了结果 | announced |
 * | `announced` | 结果播报完成 | 客户端：念完结果并追问确认 | user_confirmed / running |
 * | `user_confirmed` | 用户确认完成 | 客户端：用户明确点头 | 终态 |
 *
 * ## 「专家完成」与「用户确认完成」为什么必须分开（需求 3 的核心）
 *
 * `run_done` 只是**专家自称干完了** —— 而专家的产出完全可能不是用户要的
 * （跑错目录、理解偏了、只做了一半）。这两者之间**刻意夹着**两道动作：
 * 「把结果播报出来」与「追问用户是否确认」。只有用户明确点头才落到
 * `user_confirmed`。
 *
 * 把两者合成一个"完成"，会永久丢掉**"是谁说的完成"**这个信息 ——
 * 而进度查询、记忆注入、后续要不要重做，全都要用这个区别。
 *
 * ## 迁移判据刻意写窄
 *
 * 只允许**前进**与**明确的回路**（失败重试、用户不满意重做）。
 * 例如 `env_ok → env_failed` 是拒绝的：检测已经通过，就不该再退回"环境装不上"
 * —— 出现这种迁移说明调用方搞错了语义，应当在库层**报错**而不是静默接受
 * （宽松的迁移表会把"状态被写乱"这件事藏起来，而状态一旦写乱，
 * 之后所有进度播报都不可信）。
 */

/** 任务全部状态（值用英文，便于落库、建索引与断言）。 */
export const TASK_STATUS = {
	ENV_OK: "env_ok",
	ENV_FAILED: "env_failed",
	RUNNING: "running",
	RUN_FAILED: "run_failed",
	RUN_DONE: "run_done",
	ANNOUNCED: "announced",
	USER_CONFIRMED: "user_confirmed",
};

/** 全部状态的稳定顺序（按生命周期），用于排序与"最靠后状态"判定。 */
export const TASK_STATUS_ORDER = [
	TASK_STATUS.ENV_OK,
	TASK_STATUS.ENV_FAILED,
	TASK_STATUS.RUNNING,
	TASK_STATUS.RUN_FAILED,
	TASK_STATUS.RUN_DONE,
	TASK_STATUS.ANNOUNCED,
	TASK_STATUS.USER_CONFIRMED,
];

/**
 * 面板/日志用的中文标签。
 *
 * **逐字采用需求原文的措辞**（「环境安装出错」而不是「环境错误」等）——
 * 用户按这套词思考，界面上换个说法就要多解释一轮。
 */
export const TASK_STATUS_LABEL = {
	[TASK_STATUS.ENV_OK]: "环境检测通过",
	[TASK_STATUS.ENV_FAILED]: "环境安装出错",
	[TASK_STATUS.RUNNING]: "正在运行",
	[TASK_STATUS.RUN_FAILED]: "运行出错",
	[TASK_STATUS.RUN_DONE]: "运行完成",
	[TASK_STATUS.ANNOUNCED]: "结果播报完成",
	[TASK_STATUS.USER_CONFIRMED]: "用户确认完成",
};

/**
 * 念给耳朵听的措辞。
 *
 * 与 `TASK_STATUS_LABEL` **刻意分开**：标签是名词短语（面板里一眼扫过），
 * 而播报要能嵌进句子。「小柯那个任务环境安装出错了」勉强能听，
 * 「小柯那个任务环境没装成」才是人话。
 */
export const TASK_STATUS_SPEECH = {
	[TASK_STATUS.ENV_OK]: "正在准备环境",
	[TASK_STATUS.ENV_FAILED]: "环境没装成",
	[TASK_STATUS.RUNNING]: "正在跑",
	[TASK_STATUS.RUN_FAILED]: "跑出错了",
	[TASK_STATUS.RUN_DONE]: "已经跑完",
	[TASK_STATUS.ANNOUNCED]: "结果已经报给您了",
	[TASK_STATUS.USER_CONFIRMED]: "您已经确认完成",
};

/**
 * 合法迁移表。
 *
 * 空数组 = 终态。`env_failed` / `run_failed` 都**不是终态** ——
 * 它们等用户处置（重试或放弃），放弃了才不需要动，但状态本身仍留着供查询。
 */
export const TASK_TRANSITIONS = {
	[TASK_STATUS.ENV_OK]: [TASK_STATUS.RUNNING, TASK_STATUS.RUN_FAILED],
	[TASK_STATUS.ENV_FAILED]: [TASK_STATUS.ENV_OK, TASK_STATUS.RUNNING],
	[TASK_STATUS.RUNNING]: [TASK_STATUS.RUN_DONE, TASK_STATUS.RUN_FAILED],
	[TASK_STATUS.RUN_FAILED]: [TASK_STATUS.RUNNING],
	[TASK_STATUS.RUN_DONE]: [TASK_STATUS.ANNOUNCED],
	[TASK_STATUS.ANNOUNCED]: [TASK_STATUS.USER_CONFIRMED, TASK_STATUS.RUNNING],
	[TASK_STATUS.USER_CONFIRMED]: [],
};

/** 建任务时允许直接落的状态（环境检测先跑，故只可能是这两个之一）。 */
export const TASK_INITIAL_STATUSES = [TASK_STATUS.ENV_OK, TASK_STATUS.ENV_FAILED];

/**
 * 是不是已知状态。
 * @param status - 待判值。
 * @returns 是否在七个状态之内。
 */
export function isKnownStatus(status) {
	return Object.prototype.hasOwnProperty.call(TASK_STATUS_LABEL, status);
}

/**
 * 从某状态出发的合法去向（副本，防调用方改到表）。
 * @param status - 当前状态。
 * @returns 合法状态数组（未知状态返回空数组）。
 */
export function nextStatuses(status) {
	const list = TASK_TRANSITIONS[status];
	return Array.isArray(list) ? [...list] : [];
}

/**
 * 是否允许这条迁移。
 * @param from - 当前状态。
 * @param to - 目标状态。
 * @returns 是否合法（同状态**不算**迁移，见 `transition()`）。
 */
export function canTransition(from, to) {
	return nextStatuses(from).includes(to);
}

/**
 * 终态：没有出口、不会再有变化。
 *
 * 只有 `user_confirmed` —— 这正是需求 3「用户确认完成才是真的完成」的代码化。
 * @param status - 状态。
 * @returns 是否是终态。
 */
export function isTerminal(status) {
	return isKnownStatus(status) && nextStatuses(status).length === 0;
}

/**
 * 是否**占着专家**（同一会话串行，故这个判据决定能不能再派活）。
 *
 * `env_ok` 也算：检测通过到真正跑起来之间那一段，任务已经在队列里了。
 * `announced` **不算** —— 活已经干完，专家空着，只是在等用户点头。
 * @param status - 状态。
 * @returns 是否占用专家。
 */
export function isBusy(status) {
	return status === TASK_STATUS.RUNNING || status === TASK_STATUS.ENV_OK;
}

/**
 * 是否是"出事"的失败态（环境装不上 / 跑出错）。
 * @param status - 状态。
 * @returns 是否失败态。
 */
export function isFailed(status) {
	return status === TASK_STATUS.ENV_FAILED || status === TASK_STATUS.RUN_FAILED;
}

/**
 * 是否在**等用户处置**（失败要决定重不重试，播报完要确认）。
 *
 * 这个判据决定"助手该不该主动提这件事"：等用户处置的事不说会一直悬着，
 * 而在跑的事说了也没用（用户帮不上忙）。
 * @param status - 状态。
 * @returns 是否等用户。
 */
export function awaitsUser(status) {
	return (
		status === TASK_STATUS.ANNOUNCED ||
		status === TASK_STATUS.RUN_DONE ||
		isFailed(status)
	);
}

/**
 * 算出一条迁移的结果（**不抛错**，便于数据库层决定事务要不要回滚）。
 *
 * 与 `canTransition` 的区别：这里额外把"同状态"单独认出来。同状态**不是**
 * 错误 —— 它是幂等写入（重复上报、重放、重启后重跑同一段逻辑），
 * 数据库层据此"成功返回但不记流水"（见 `lib/task-store.js` 的 `setStatus`）。
 *
 * @param from - 当前状态（`null` 表示这是建任务，走 `TASK_INITIAL_STATUSES`）。
 * @param to - 目标状态。
 * @returns `{ ok, to?, idempotent?, reason? }`。
 */
export function transition(from, to) {
	if (!isKnownStatus(to)) return { ok: false, reason: "unknown-status" };
	if (from === null || from === undefined || from === "") {
		if (!TASK_INITIAL_STATUSES.includes(to)) return { ok: false, reason: "illegal-initial-status" };
		return { ok: true, to };
	}
	if (!isKnownStatus(from)) return { ok: false, reason: "unknown-current-status" };
	if (from === to) return { ok: true, to, idempotent: true };
	if (!canTransition(from, to)) return { ok: false, reason: "illegal-transition" };
	return { ok: true, to };
}

/**
 * 结果播报完之后**追问用户是否确认完成**（需求 3）。
 *
 * 为什么必须追问：专家的产出可能不是用户要的，而"播报"只是一次
 * **单向输出**——用户听完不点头，这件事就没真正结束。追问把球交回用户手里。
 *
 * @param options - `{ label, task }`。
 * @returns 一句可直接交给 TTS 的中文。
 */
export function renderConfirmPrompt(options = {}) {
	const who = String(options.label ?? "").trim();
	const task = String(options.task ?? "").trim();
	const prefix = who !== "" ? `${who}报的` : "";
	const subject = task !== "" ? `「${task}」` : "刚才那个任务";
	return `${prefix}${subject}结果就是这些，可以确认完成吗？不满意我再让它改一版。`;
}

/**
 * 用户说"不满意 / 重做"时的口头交代。
 * @param options - `{ label }`。
 * @returns 一句话。
 */
export function renderReopenSpeech(options = {}) {
	const who = String(options.label ?? "").trim();
	return who !== "" ? `好，我再让${who}改一版。` : "好，我再让它改一版。";
}

/**
 * 用户确认完成时的口头收尾（落到 `user_confirmed`，任务真正结束）。
 * @param options - `{ label, task }`。
 * @returns 一句话。
 */
export function renderAcceptedSpeech(options = {}) {
	const who = String(options.label ?? "").trim();
	const task = String(options.task ?? "").trim();
	const subject = task !== "" ? `「${task.length > 16 ? `${task.slice(0, 15)}…` : task}」` : "这个任务";
	return who !== "" ? `好，${who}那边的${subject}就算完成了。` : `好，${subject}就算完成了。`;
}

/**
 * 用户没明确表态时的口头交代（`unclear`）。
 *
 * ## 为什么说"我等着"而不是"请再说一遍"
 *
 * 用户可能只是发了个"嗯"、或者那句话根本不是对这个任务说的（在跟别人
 * 讲话、在看视频）。催他再说一遍会显得助手在纠缠；而**什么都不说**又
 * 会让确认这件事无声无息地悬着。所以给一句"这件事还等着您点头"，
 * 把选择权交回去，且**不推进任何状态**。
 *
 * @param options - `{ label, task }`。
 * @returns 一句话。
 */
export function renderUnclearSpeech(options = {}) {
	const who = String(options.label ?? "").trim();
	return who !== "" ? `${who}那个任务的结果还等着您点头确认。` : "刚才那个任务的结果还等着您确认。";
}

/** 环境/运行失败后用户说"重试"时的交代。 */
export function renderRetrySpeech(options = {}) {
	const who = String(options.label ?? "").trim();
	return who !== "" ? `好，我让${who}重新跑一遍。` : "好，我让它重新跑一遍。";
}

/** 谁在干这件事（播报里称呼专家）。 */
function whoOf(item) {
	const label = String(item?.label ?? "").trim();
	if (label !== "") return label;
	const id = String(item?.workerId ?? "").trim();
	return id !== "" ? id : "专家";
}

/** 任务短名（播报里指代这件事，太长就截断）。 */
function taskOf(item) {
	const task = String(item?.task ?? "").trim();
	if (task === "") return "";
	if (task.length <= 18) return task;
	return `${task.slice(0, 17)}…`;
}

/**
 * 用户对「结果播报」的回应归类（需求 3 的另一半）。
 *
 * ## 为什么**不能**复用 `work-order.js` 的 `classifyOrderReply`
 *
 * 两者的语义不同，混用会出危险的错判：
 *
 * | 用户说 | 在工单闸里 | 在结果确认里 |
 * |---|---|---|
 * | 「取消」 | 取消派单 ✅ | **说不通** —— 活已经干完了 |
 * | 「不用了」 | 不派 ✅ | 可能是「不用改了」（= 满意）也可能是「这活不要了」 |
 * | 「可以」 | 同意派单 ✅ | 结果可以 ✅（同一个意思，但不该靠巧合）|
 *
 * 工单闸的取向是"**别派错单**"，结果确认的取向是"**别把用户的否定当成点头**"。
 * 判断依据不同，就必须各有一份词表 —— 复用会让两边的取值互相牵制，
 * 改一处坏另一处。
 *
 * ## 最常见的三个回答
 *
 * | 用户会说 | 归类 |
 * |---|---|
 * | 确认完成 / 可以了 / 就这样 / 满意 | `accept` → `user_confirmed` |
 * | 不行 / 重做 / 不满意 / 再改一版 | `reopen` → 回 `running` 重跑 |
 * | 嗯 / 哦 / 你说什么 | `unclear` → 不动，保持 `announced` 继续等 |
 *
 * `unclear` **不再往前推进**（与工单闸的"当作新指令"不同）：任务已经干完，
 * 没有"派错"的风险了，含糊时**什么都不做**是最安全的 —— 状态留在
 * `announced`，用户想清楚了随时再说一句，或者干脆不理。
 *
 * ## 判据纪律与工单闸完全一致
 *
 * 归一化只做无歧义清理；**整串**比较；冗余成分只在**成分边界**跳过；
 * **`不`/`没` 绝不进跳过表**（进去就等于把「不满意」判成「满意」）。
 */
export const TASK_ACCEPT_WORDS = [
	"确认", "确认完成", "完成", "完成了", "可以", "可以了", "好的", "好", "行",
	"行了", "好了", "对", "对的", "没错", "是的", "是", "接受", "满意", "挺满意",
	"没问题", "就这样", "就这样吧", "ok", "yes", "done", "good",
];

export const TASK_REOPEN_WORDS = [
	"不行", "不好", "不满意", "不满", "重做", "重来", "重新做", "重新来", "再改",
	"再改一版", "改一版", "改改", "退回", "重跑", "重新跑", "有问题", "有错",
	"错了", "不对", "不是", "不要", "不用了", "算了", "不用", "再试", "重试",
	"no", "redo", "again",
];

/**
 * 归一化（与 `work-order.js` 同一条纪律：只做无歧义清理）。
 * @param text - 用户原文。
 * @returns 归一化后的串。
 */
function normalizeTaskReply(text) {
	if (typeof text !== "string") return "";
	return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 可在成分边界跳过的语气助词（**不含** `不`/`没`，见常量注释）。
 */
const TASK_FILLER_WORDS = ["一下", "呀", "啊", "吧", "啦", "哦", "噢", "嗯", "哪", "么", "着", "了", "我", "那", "就"];
const TASK_FILLER_SORTED = [...TASK_FILLER_WORDS].sort((a, b) => b.length - a.length);

/**
 * 把整串**恰好**拆成已知词（带记忆的 DFS，长词优先；与工单闸同实现）。
 * @param text - 归一化后的串。
 * @returns 成分数组或 `null`。
 */
function decomposeTaskReply(text) {
	if (text === "") return null;
	const dict = new Map();
	// 重做词**不被覆盖**：同串时以「不满意」为准（与工单闸同一条安全取向）。
	for (const word of TASK_REOPEN_WORDS) dict.set(normalizeTaskReply(word), { word, action: "reopen" });
	for (const word of TASK_ACCEPT_WORDS) {
		const key = normalizeTaskReply(word);
		if (key !== "" && !dict.has(key)) dict.set(key, { word, action: "accept" });
	}
	const memo = new Map();
	const walk = (start) => {
		if (start === text.length) return [];
		if (memo.has(start)) return memo.get(start);
		const candidates = [...dict.keys()].filter((key) => text.startsWith(key, start)).sort((a, b) => b.length - a.length);
		for (const key of candidates) {
			const rest = walk(start + key.length);
			if (rest !== null) {
				const result = [dict.get(key), ...rest];
				memo.set(start, result);
				return result;
			}
		}
		for (const filler of TASK_FILLER_SORTED) {
			if (!text.startsWith(filler, start)) continue;
			const rest = walk(start + filler.length);
			if (rest !== null) {
				memo.set(start, rest);
				return rest;
			}
		}
		memo.set(start, null);
		return null;
	};
	return walk(0);
}

/**
 * 判断用户这一句是不是在回应「结果播报」。
 *
 * @param text - 用户说的原文。
 * @returns `{ action, matched }`，`action` ∈ `"accept" | "reopen" | "unclear"`。
 */
export function classifyTaskReply(text) {
	const normalized = normalizeTaskReply(text);
	if (normalized === "") return { action: "unclear", matched: "" };
	const parts = decomposeTaskReply(normalized);
	if (parts === null || parts.length === 0) return { action: "unclear", matched: "" };
	if (parts.some((part) => part.action === "reopen")) {
		return { action: "reopen", matched: parts.map((p) => p.word).join("+") };
	}
	return { action: "accept", matched: parts.map((p) => p.word).join("+") };
}

/**
 * 把进度汇总念成一段话（需求 2：便于告诉用户进度）。
 *
 * ## 顺序为什么是「等您处置 → 正在跑」
 *
 * 用户问"进度"时最需要知道的是**哪件事卡在他身上**（失败了要不要重试、
 * 结果要不要确认），而不是"还有几个在跑"（那件事他帮不上忙，知道了也只能等）。
 * 所以先说需要他的，再说在跑的 —— 与他问"有什么要处理"时的顺序一致。
 *
 * @param summary - `task-store.js` 的 `summarize()` 结果。
 * @param options - `{ maxDetail }` 细说几条，默认 3。
 * @returns 一句可直接交给 TTS 的中文。
 */
export function renderProgressSpeech(summary, options = {}) {
	const items = Array.isArray(summary?.items) ? summary.items : [];
	if (items.length === 0) return "现在没有在跑的任务。";
	const maxDetail = Number.isFinite(options.maxDetail) ? Math.max(1, options.maxDetail) : 3;

	const waiting = items.filter((item) => awaitsUser(item.status));
	const busy = items.filter((item) => isBusy(item.status));

	const lines = [];
	const detail = [];
	if (waiting.length > 0) {
		lines.push(`有 ${waiting.length} 件等您定`);
		for (const item of waiting.slice(0, maxDetail)) {
			detail.push(`${whoOf(item)}那边${TASK_STATUS_SPEECH[item.status]}`);
		}
	}
	if (busy.length > 0) {
		lines.push(`${busy.length} 件还在跑`);
		for (const item of busy.slice(0, Math.max(0, maxDetail - detail.length))) {
			const task = taskOf(item);
			detail.push(`${whoOf(item)}${task !== "" ? `在${TASK_STATUS_SPEECH[item.status]}` : TASK_STATUS_SPEECH[item.status]}${task !== "" ? `「${task}」` : ""}`);
		}
	}
	const shown = Math.min(items.length, Math.max(maxDetail, detail.length));
	const rest = items.length - shown;
	const head = `现在共 ${items.length} 个任务：${lines.join("，")}。`;
	const body = detail.length > 0 ? `其中${detail.join("；")}。` : "";
	const tail = rest > 0 ? `另外还有 ${rest} 个。` : "";
	return `${head}${body}${tail}`;
}

/**
 * 生成一段**注入助手上下文**的任务记忆（需求 2：状态是记忆的一部分）。
 *
 * ## 为什么不直接把整个任务表塞进提示词
 *
 * token 是要花钱的，而"三个月前那个失败的任务"对当前这轮对话毫无价值。
 * 所以只注入**还没了结**的任务，且每个只给一行（谁 / 什么 / 到哪一步）；
 * 已确认完成的只在计数里出现一次。
 *
 * 返回空串表示"没什么要记的"，调用方应跳过注册 —— 往系统提示里塞空段
 * 是纯浪费（本项目 `memory.global` 那条纪律）。
 *
 * @param summary - `summarize()` 的结果。
 * @param options - `{ maxItems }` 最多列几条，默认 6。
 * @returns 供注入的文本（可能为空串）。
 */
export function renderTaskMemory(summary, options = {}) {
	const items = Array.isArray(summary?.items) ? summary.items : [];
	if (items.length === 0) return "";
	const maxItems = Number.isFinite(options.maxItems) ? Math.max(1, options.maxItems) : 6;
	const shown = items.slice(0, maxItems);
	const lines = shown.map((item) => {
		const task = taskOf(item) || "（未命名任务）";
		return `- ${whoOf(item)}：${task} —— ${TASK_STATUS_LABEL[item.status] ?? item.status}`;
	});
	const rest = items.length - shown.length;
	if (rest > 0) lines.push(`- 另有 ${rest} 个任务在进行中`);
	return ["【当前任务进度（供回答用户时参考，不必主动念出来）】", ...lines].join("\n");
}
