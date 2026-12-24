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
 * ## 状态清单（需求 4 的七个 + 一个「正在检测」）
 *
 * | 值 | 中文标签 | 谁产生 | 允许转到 |
 * |---|---|---|---|
 * | `env_checking` | 环境检测中 | 宿主：派单即落（该专家声明了 env） | env_ok / env_failed / running |
 * | `env_ok` | 环境检测通过 | **专家**：自己跑完检测命令并回报 | running / run_failed |
 * | `env_failed` | 环境安装出错 | **专家**：检测不过且安装没成 | env_ok / running（重试） |
 * | `running` | 正在运行 | 宿主：任务投进专家 inbox（或专家自报） | run_done / run_failed |
 * | `run_failed` | 运行出错 | 宿主：超时 / 异常 / 无产出 | running（重跑） |
 * | `run_done` | 运行完成 | 宿主：抓到了专家产出 | announced |
 * | `announced` | 结果播报完成 | 客户端：念完结果并追问确认 | user_confirmed / running |
 * | `user_confirmed` | 用户确认完成 | 客户端：用户明确点头 | 终态 |
 *
 * ## 为什么多了一个 `env_checking`（需求变更，用户 2026-12 裁定）
 *
 * 需求 4 原文把「环境检测通过」「环境安装出错」列进来，隐含假设是**宿主**
 * 在派单前代跑检测命令。用户随后裁定：**环境检测/安装是专家干活之前的准备
 * 工作，由专家自己填写和更新这个状态**。
 *
 * 这个裁定直接暴露出原文没覆盖的一段：**从派单到专家回报之间**，环境到底
 * 是什么状况谁也不知道 —— 专家可能正在装 torch，也可能已经装失败了。
 * 这三种可能都不是「检测通过」（下结论太早），也不是「安装出错」
 * （还没失败）。硬塞进现有七个态里，只有两种做法，两种都在说谎：
 *
 * | 做法 | 谎在哪 |
 * |---|---|
 * | 派单即落 `env_ok` | 环境真的没装时，台账会先说「检测通过」再改成「出错」 |
 * | 派单不落库 | 专家装环境的几分钟里没有记录，用户问进度助手答不上来（需求 2 落空） |
 *
 * 所以加第八态 `env_checking`（标签「环境检测中」）：它是**诚实**的那一个，
 * 用户问进度时有话可说（"小因那边正在准备环境"），且它是唯一能自然过渡到
 * `env_ok` / `env_failed` 两个终局的起点。
 *
 * **没声明 `env` 的专家不走这一态** —— 直接落 `env_ok`（视为通过）。这是
 * 刻意的默认，理由见 `lib/env-check.js` 文件头：绝大多数专家的环境就是
 * DSH 本体的 Node 运行时，硬性要求每位专家都写一条检测命令只会让人随便填
 * 个 `echo ok` 交差。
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
	ENV_CHECKING: "env_checking",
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
	TASK_STATUS.ENV_CHECKING,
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
 * 用户按这套词思考，界面上换个说法就要多解释一轮。`env_checking` 是需求
 * 变更后新增的（原文没有这一态），措辞与 `env_ok` 成对（「检测中」/「检测
 * 通过」），用户一眼能看出是同一步的两种结果。
 */
export const TASK_STATUS_LABEL = {
	[TASK_STATUS.ENV_CHECKING]: "环境检测中",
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
	[TASK_STATUS.ENV_CHECKING]: "正在准备环境",
	[TASK_STATUS.ENV_OK]: "环境准备好了",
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
 *
 * `env_checking` 的三条出口都要有：
 * - → `env_ok`：专家检测通过（正常路径）；
 * - → `env_failed`：专家检测不过且没装上（用户要处置）；
 * - → `running`：**专家没回报环境就直接出结果**（它把环境准备并进了任务本身，
 *   或者它压根没按任务书回报）。少这条出口会让任务卡死在"检测中"，
 *   而用户明明已经收到结果了 —— 那是比状态不准更坏的"自相矛盾的播报"。
 */
export const TASK_TRANSITIONS = {
	[TASK_STATUS.ENV_CHECKING]: [TASK_STATUS.ENV_OK, TASK_STATUS.ENV_FAILED, TASK_STATUS.RUNNING],
	[TASK_STATUS.ENV_OK]: [TASK_STATUS.RUNNING, TASK_STATUS.RUN_FAILED],
	[TASK_STATUS.ENV_FAILED]: [TASK_STATUS.ENV_OK, TASK_STATUS.RUNNING],
	[TASK_STATUS.RUNNING]: [TASK_STATUS.RUN_DONE, TASK_STATUS.RUN_FAILED],
	[TASK_STATUS.RUN_FAILED]: [TASK_STATUS.RUNNING],
	[TASK_STATUS.RUN_DONE]: [TASK_STATUS.ANNOUNCED],
	[TASK_STATUS.ANNOUNCED]: [TASK_STATUS.USER_CONFIRMED, TASK_STATUS.RUNNING],
	[TASK_STATUS.USER_CONFIRMED]: [],
};

/**
 * 建任务时允许直接落的状态。
 *
 * `env_checking` 是**声明了 env 的专家**的起点（专家还没回报）；
 * `env_ok` 是**没声明 env** 的起点（视为通过，不必等任何回报）。
 * `env_failed` 不再是合法起点：环境检测现在由专家在**派单之后**做，
 * 建任务那一刻不可能已经知道"装不上"。
 */
export const TASK_INITIAL_STATUSES = [TASK_STATUS.ENV_CHECKING, TASK_STATUS.ENV_OK];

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
 * 找出从 `from` 走到 `to` 的**最短合法路径**（不含 `from` 自己）。
 *
 * ## 为什么需要它（一个由需求变更引入的真实死锁）
 *
 * 环境检测归专家之后，专家**可能漏报** `running`：它跑完检测、装了依赖、
 * 报了一句 `env_ok`，然后直接开干、干完说话 —— 中间那句 `running` 忘了报。
 * 此时宿主在任务收尾时要写 `run_done`，而迁移表里
 * `env_ok → run_done` **不是合法边**（合法的是 `env_ok → running → run_done`）。
 *
 * 于是 `setStatus` 会**如实拒绝**，任务永远停在 `env_ok`：用户在界面上看到
 * "环境准备好了"一直不变，而专家早就干完了。这正是本项目最忌讳的**静默
 * 失效** —— 没有任何一处报错，状态就是不动。
 *
 * ## 两种修补方式，为什么选"补路"而不是"放宽迁移表"
 *
 * | 方案 | 后果 |
 * |---|---|
 * | 给 `env_ok` 直接加 `run_done` 这条边 | 迁移表被永久放宽，**失去了"必须先 running"这条约束** —— 它本来能抓住"没跑就报完成"的 bug |
 * | 收尾时先补一条 `running` 再落终态 | 约束仍严格；流水里**如实记下**"这里是补的"，历史可查 |
 *
 * 第二条的代价只是流水多一条真实发生过的中间态（专家**确实**在跑，
 * 只是没报），换来的是约束不被削弱、且这件事在台账里**看得见**。
 *
 * ## 为什么用 BFS 而不是写死 `running`
 *
 * 写死 `[RUNNING]` 只在当前这张表上成立。哪天环境侧多出一个中间态
 * （比如"依赖安装中"），补的路就走不通了，而**那种失效同样是静默的**
 * ——调用方以为补过路了，写终态却还是被拒。BFS 跟着表走，表变路就变。
 *
 * @param from - 当前状态。
 * @param to - 目标状态。
 * @returns **中间状态**数组（不含 `from`，也**不含 `to`**）；不需要补时返回 `[]`。
 *   不含 `to` 是刻意的：目标由调用方自己推进（它多半要带上 `result` 之类的
 *   附带字段），若这里把 `to` 也走一遍，随后的那次写入就变成"幂等重写"，
 *   附带字段会被静默丢弃 —— 而那正是"专家干完了、结果却是空的"这类
 *   事故的来源。
 */
export function pathBetween(from, to) {
	if (!isKnownStatus(from) || !isKnownStatus(to) || from === to) return [];
	if (canTransition(from, to)) return [];
	// BFS：记录每个状态是从谁走过来的，命中即回溯。
	const cameFrom = new Map([[from, null]]);
	const queue = [from];
	while (queue.length > 0) {
		const current = queue.shift();
		for (const next of nextStatuses(current)) {
			if (cameFrom.has(next)) continue;
			cameFrom.set(next, current);
			if (next === to) {
				// 回溯出路径。从 `to` 的**前驱**开始往回走，anc 停在 `from`
				//（`from` 已经在了，不必补），于是结果天然不含 `to`。
				const path = [];
				let cursor = cameFrom.get(next) ?? null;
				while (cursor !== null && cursor !== from) {
					path.unshift(cursor);
					cursor = cameFrom.get(cursor) ?? null;
				}
				return path;
			}
			queue.push(next);
		}
	}
	return [];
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
 * `env_checking` 当然要算：专家**正在装环境**，它显然腾不出手来接下一单。
 * `env_ok` 也算：检测通过到真正跑起来之间那一段，任务已经在队列里了。
 * `announced` **不算** —— 活已经干完，专家空着，只是在等用户点头。
 * @param status - 状态。
 * @returns 是否占用专家。
 */
export function isBusy(status) {
	return status === TASK_STATUS.RUNNING || status === TASK_STATUS.ENV_OK || status === TASK_STATUS.ENV_CHECKING;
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
 * ## 为什么追问里必须带短码（需求变更）
 *
 * 用户裁定"任务边界由用户指定"之后，**确认**这件事也需要指认对象：
 * 同时有两件事在等确认时，用户说"可以了"到底是在点头哪一件？所以追问
 * 里念出短码（"任务 7 的结果就是这些，可以确认完成吗"），用户的回答就
 * 有了明确的指向 —— 与"看到的等于听到的"同一条纪律。
 *
 * @param options - `{ label, task, short }`。
 * @returns 一句可直接交给 TTS 的中文。
 */
export function renderConfirmPrompt(options = {}) {
	const who = String(options.label ?? "").trim();
	const task = String(options.task ?? "").trim();
	const code = renderShortCode(options.short);
	const prefix = who !== "" ? `${who}报的` : "";
	// 短码可念时用它指代（"任务 7"），否则退回念任务原文。
	const subject = code !== "" ? `${code}` : task !== "" ? `「${task}」` : "刚才那个任务";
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
 * @param options - `{ label, task, short }`。
 * @returns 一句话。
 */
export function renderAcceptedSpeech(options = {}) {
	const who = String(options.label ?? "").trim();
	const task = String(options.task ?? "").trim();
	const code = renderShortCode(options.short);
	const subject = code !== "" ? code : task !== "" ? `「${task.length > 16 ? `${task.slice(0, 15)}…` : task}」` : "这个任务";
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
 * 可念的任务短码（需求变更：任务的边界由**用户**指定）。
 *
 * ## 为什么需要一个短码（V2.3 回滚的真正教训）
 *
 * V2.3 曾让助手自己判断"这句是对上一个任务的追加还是新任务" —— 判不出来的
 * 结果很糟：本该追加的变成了新任务（同一件事在台账里裂成两条），本该是新
 * 任务的被并进旧任务（两件事混在一起，专家按错误的上下文干活）。两种错都
 * **无法在界面上看出来**，因为用户心里只有"一件事"，而库里是几条他自己都不知道。
 *
 * 用户随后裁定：**任务的边界由用户确定**。用户要追加，就点名指定任务。
 * 那么第一件事就是**给任务一个能被念出来、也能被听清的代号**。
 *
 * ## 为什么是"任务 7"而不是 id 或 `#7`
 *
 * - 库里的 id 是 `t-m9x2k-3f-a` 这种机器串：念出来用户记不住、听不清，
 *   而且 ASR 必然把它转成别的字（`t` 可能听成 `T`、`提`）。
 * - `#7` 里的井号在口语里没有读音。用户**说不出** `#7`，只能读成
 *   "井号七"，而识别回来又可能变成 "几号" —— 对不上。
 * - "任务 7" 三个字：短、有明确读音、ASR 稳稳能转对，且用户一眼就能
 *   在界面和台账里对上同一个东西。
 *
 * 这就是本项目那条老纪律的又一次兑现：**"看到的"必须等于"听到的"**
 * —— 界面、播报、台账三处都用同一个短码，用户说"任务 7"时不会错指。
 *
 * @param short - 数字短码（正整数）。
 * @returns 可念的短码文本；非法输入返回空串。
 */
export function renderShortCode(short) {
	const n = Number(short);
	if (!Number.isSafeInteger(n) || n <= 0) return "";
	return `任务${n}`;
}

/**
 * 中文数字 → 阿拉伯数字（**解析用户口述的任务编号**用）。
 *
 * ## 为什么必须认中文数字（不是可选优化）
 *
 * 用户说的是"任务三"，而 ASR 有时把"三"转成 `3`、有时保留成 `三` ——
 * **同一个口语输入两种合法写法**。只认阿拉伯数字的话，用户明明说清了编号，
 * 助手却答"你说的是哪个任务"，而这正是需求要消灭的失败模式。
 *
 * 范围刻意只到百位以内：任务是"当前在途的几件事"，不会到"第一百二十三件"。
 * 超范围的输入返回 `null`（**判不了就说判不了**，不猜一个近似的数）。
 *
 * @param token - 中文数字串（如 `七`、`十二`、`二十三`）。
 * @returns 数值；无法解析返回 `null`。
 */
export function chineseNumeral(token) {
	const text = String(token ?? "").trim();
	if (text === "") return null;
	const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
	const units = { 十: 10, 百: 100 };
	// 纯阿拉伯数字：直接给值（用户可能混说"任务 3"）。
	if (/^[0-9]+$/.test(text)) {
		const n = Number(text);
		return Number.isSafeInteger(n) ? n : null;
	}
	let total = 0;
	let current = 0;
	for (const char of text) {
		if (Object.prototype.hasOwnProperty.call(digits, char)) {
			current = digits[char];
			continue;
		}
		if (Object.prototype.hasOwnProperty.call(units, char)) {
			const unit = units[char];
			// `十二` 的 `十` 前面没有数字 → 按 1 十算（中文习惯）。
			total += (current === 0 ? 1 : current) * unit;
			current = 0;
			continue;
		}
		return null; // 混进了非数字字（"任务三号"之类）→ 判不了。
	}
	const result = total + current;
	return Number.isSafeInteger(result) && result > 0 ? result : null;
}

/**
 * 用户点名一个任务时可用的称呼（**归一化后**比较）。
 *
 * 三种都是用户真实会用的：`任务`（我们播报用的词）、`工单`（V2.4.8 起
 * 助手念的是"工单"，用户跟着学）、`单子`（口语）。
 */
export const TASK_REF_WORDS = ["任务", "工单", "单子", "task"];

/**
 * 用户在**查询**某个任务时说的话（归一化后整串比较）。
 */
export const TASK_QUERY_WORDS = [
	"进度", "状态", "情况", "怎么样了", "怎么样", "怎样", "咋样", "到哪了", "到哪一步了",
	"跑到哪了", "跑完了吗", "完了吗", "好了吗", "完成了吗", "什么情况", "在干嘛",
	"结果", "结果如何", "如何", "怎么样呢", "怎么了", "成了吗",
];

/**
 * 用户在**追加/修改**某个任务时用的动词（归一化后作为尾段前缀匹配）。
 *
 * 这些词之后的部分才是**要追加的内容** —— 所以必须能按它们切出正文，
 * 而"追加"本身就意味着"这件事还是原来那件，只是内容变了"。
 */
export const TASK_APPEND_WORDS = [
	"追加", "补充", "加一句", "加上", "再加", "另外", "再补充",
	"改成", "改为", "换成", "换", "修改成", "改成要", "要求改成",
];

/**
 * 判断用户这一句是不是在**点名某个任务**（需求变更的核心判据）。
 *
 * ## 为什么这条判据必须在纯函数里、且判据方向是"保守"
 *
 * 用户裁定的规则是：**任务边界由用户指定**。所以只有当用户**明确说出**
 * 编号时，才认为他在指向某个既有任务；说不清（"刚才那个"）时**不猜**。
 *
 * 猜错的代价是双向的：
 * - 该追加的被当成新任务 → 同一件事在台账里裂成两条，用户以为助手丢了活；
 * - 该是新任务的被并进旧任务 → 两件事混在一起，专家按错误的上下文干活。
 *
 * 两者都无法从界面上看出来（用户心里只有一件事，库里却是几条）。
 * 所以**宁可答"你说的是哪个任务"**（用户补一句编号就行），也不要替用户
 * 决定任务的边界。这与"匹配不上绝不猜"那条老纪律同源。
 *
 * ## 三种 kind
 *
 * | 用户说 | kind | 去向 |
 * |---|---|---|
 * | 「任务 7 的进度怎么样」 | `query` | 宿主查库、直接念进度，这一轮被消费 |
 * | 「给任务 7 追加：换成 hg38」 | `append` | 走工单闸确认后**同 id** 重派 |
 * | 「任务7」 | `query` | 光报编号 = 想知道它怎么样了（默认语义） |
 *
 * ## 为什么"光报编号"算查询
 *
 * 用户说"任务 7"而后面什么都不说，唯一的合理解读就是"我想知道它怎么样了"
 * —— 没有要它做的事，就没有"追加"的语义。反过来若判成 `append`，
 * 追加的正文是空的，会派一条内容为空的活给专家。
 *
 * @param text - 用户说的原文。
 * @returns `{ kind, short, rest, matched }`；`kind` ∈ `"query" | "append" | "none"`。
 *   `short` 为点名的短码（`none` 时为 `null`）；`rest` 为追加的**正文原文**
 *   （`append` 时非空；其余为空串）。
 */
export function parseTaskRef(text) {
	const raw = String(text ?? "");
	if (raw.trim() === "") return { kind: "none", short: null, rest: "", matched: "" };
	const none = { kind: "none", short: null, rest: "", matched: "" };

	// ① 定位「称呼 + 编号」。两种语序都要认，因为两种都是用户真实会说的：
	//    - 名词在前：「任务 7，追加…」（我们播报用的说法，用户跟着学）；
	//    - **动词在前**：「追加到任务 9：再补一版图」「给任务 9 补充…」。
	//      这一支是实测发现的缺口：用户更习惯先说动词，漏认会让"追加"被
	//      当成普通指令、走错路（追加失效，还可能被路由成一单新活）。
	const pattern = new RegExp(
		`(?:${TASK_REF_WORDS.join("|")})\\s*#?\\s*([0-9]+|[零一二两三四五六七八九十百]+)`,
		"i",
	);
	const match = raw.match(pattern);
	if (match === null) return none;
	const short = chineseNumeral(match[1]);
	// 编号解析不出来（"任务三号"）→ 当作没点名，而不是猜一个编号。
	if (short === null) return none;
	const refEnd = match.index + match[0].length;
	// 编号前面的**原文前缀**（可能是动词，也可能是"帮我看看"这类）。
	const beforeRef = raw.slice(0, match.index);
	const afterRef = raw.slice(refEnd);

	// ② 尾段归一化后读它是"查询"还是"追加"。整串比较（同工单闸纪律）。
	const tail = normalizeTaskReply(afterRef);

	// 查询词：整串恰好由查询短语铺满（允许跳过指代词/助词，见跳过表注释）。
	const queryParts = decomposeTaskReplyWith(tail, TASK_QUERY_WORDS, TASK_REF_FILLER_SORTED);
	if (queryParts !== null) return { kind: "query", short, rest: "", matched: `${match[0]}+${queryParts.join("+")}` };

	// 追加词：**尾段以追加动词开头**（词后就是正文，故这里是前缀而非整串）。
	const appendWord = findAppendWord(afterRef);
	if (appendWord !== null) {
		const rest = afterRef.slice(appendWord.at + appendWord.word.length);
		const cleaned = stripLeadingConnectors(rest);
		// 追加动词之后**没内容** → 用户还没说要改成什么。这不能当追加
		//（会派一条空活出去），当成"提到了任务但没说要干什么"→ 回进度。
		if (cleaned === "") return { kind: "query", short, rest: "", matched: `${match[0]}+${appendWord.word}` };
		return { kind: "append", short, rest: cleaned, matched: `${match[0]}+${appendWord.word}` };
	}

	// ②b **动词在编号之前**的那一支（"追加到任务9：…"）。
	//     判据同样只看原文前缀是否以追加动词**结尾**：`到` 这类介词由
	//     `stripLeadingConnectors` 那套标点/连接词规则吃掉。
	const beforeWord = findTrailingAppendWord(beforeRef);
	if (beforeWord !== null) {
		const cleaned = stripLeadingConnectors(afterRef);
		if (cleaned === "") return { kind: "query", short, rest: "", matched: `${match[0]}+${beforeWord.word}` };
		return { kind: "append", short, rest: cleaned, matched: `${beforeWord.word}+${match[0]}` };
	}

	// ③ 光报编号（前后都只剩指代词/助词）→ 默认是查询，见方法注释：
	//    没有要它做的事，就没有"追加"的语义。`我那个任务 7 呢` 也归这里。
	if (isOnlyFiller(afterRef) && isOnlyFiller(beforeRef)) {
		return { kind: "query", short, rest: "", matched: match[0] };
	}

	// ④ 提到了编号，但既不是查询也不是追加 → **不猜**（当没点名，让这句话
	//    走正常链路：它很可能是一句新指令，里面碰巧带了个"任务"字）。
	return none;
}

/** 屏蔽词：含新建/派单/执行新工作意图时，绝不拦截成任务列表查询。 */
const TASK_CREATE_VERBS_RE = /(派给|交给|让.{0,8}(去|帮|分析|下载|重跑|写|整理|处理)|新建|创建|发起|安排一个|布置|帮我分析|帮我下载|帮我写|帮我整理|跑一下|重跑|执行一个)/;

/**
 * 判断用户是否在**整体查询 SQLite 任务列表或任务进度**（不带具体任务编号）。
 *
 * 覆盖自然口语：
 *   - 「任务列表」「所有任务」「有哪些任务」「现在有几个任务」「有任务吗」
 *   - 「任务进度怎么样」「查一下任务进度」「工单状态」「查看任务记录」
 *   - 「查询 sqlite 里的任务列表和进度」「查一下数据库里的任务」
 *   - 「历史任务」「已完成的任务」「还在跑的任务」
 *
 * @param text - 用户原话。
 * @returns `{ kind: "list" | "none", includeConfirmed: boolean, onlyBusy: boolean, matched: string }`。
 */
export function parseTaskListQuery(text) {
	const raw = String(text ?? "").trim();
	const none = { kind: "none", includeConfirmed: false, onlyBusy: false, matched: "" };
	if (raw === "") return none;

	// 已带编号的句子留给 parseTaskRef，不在这里抢。
	if (/(?:任务|工单|单子|task)\s*#?\s*(?:[0-9]+|[零一二两三四五六七八九十百]+)/i.test(raw)) {
		return none;
	}
	// 明显是新建/派发任务给专家的指令，不拦截。
	if (TASK_CREATE_VERBS_RE.test(raw)) return none;

	const norm = raw.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
	if (norm === "") return none;

	const hasTaskNoun = /(任务|工单|单子|task)/.test(norm);
	const hasDbHint = /(sqlite|数据库|台账|库里|库中|本地库)/.test(norm);
	const hasListOrProgress =
		/(列表|清单|进度|状态|情况|记录|汇总|明细|有哪些|有什么|有几个|有多少|有没|有没有|有任务|什么进度|怎么样|咋样|到哪|跑完|完成|在跑|未完成|历史|全部|所有)/.test(
			norm,
		);
	const hasQueryVerb = /(查|看|列|报|问|告诉|念|说一下|说说|给我看|帮我查|帮我看|统计)/.test(norm);

	const matched =
		(hasTaskNoun && (hasListOrProgress || hasQueryVerb || hasDbHint)) ||
		(hasDbHint && /(进度|状态|列表|记录)/.test(norm));
	if (!matched) return none;

	const includeConfirmed = /(全部|所有|历史|已完成|已确认|sqlite|数据库|台账|记录|列表|清单)/.test(norm);
	const onlyBusy = !includeConfirmed && /(在跑|进行中|正在跑|正在做|未完成|没完成|还没完)/.test(norm);
	return {
		kind: "list",
		includeConfirmed,
		onlyBusy,
		matched: raw.slice(0, 40),
	};
}

/**
 * 前缀是不是**只剩可跳过的成分**（指代词/助词）。
 *
 * 用于"光报编号"那一支：`任务7` 与 `我那个任务 7 呢` 都是"只想问它怎么样了"，
 * 而 `追加到任务 7` 已经由 `findTrailingAppendWord` 截走了。
 *
 * @param prefix - 编号之前的原文。
 * @returns 是否只剩可跳过成分（含标点）。
 */
function isOnlyFiller(prefix) {
	const normalized = normalizeTaskReply(prefix);
	if (normalized === "") return true;
	return decomposeTaskReplyWith(normalized, [], TASK_REF_FILLER_SORTED) !== null;
}

/**
 * 前缀**以某个追加动词结尾**时返回它（"追加到"、"给…补充"里的动词）。
 *
 * ## 为什么必须支持这个语序
 *
 * 实测里用户先说动词是**更常见**的说法（"追加到任务 9"、"给任务 9 加一句"
 * 都比"任务 9 追加"顺口）。漏认这一支的后果不是"没听懂"而是**听错**：
 * 那句话会被当成普通新指令路由出去，于是本该追加的任务裂成两条、专家
 * 还会按不完整的上下文跑一遍 —— 正是需求要消灭的失败模式。
 *
 * @param prefix - 编号之前的原文。
 * @returns `{ word, at }` 或 `null`。
 */
function findTrailingAppendWord(prefix) {
	const text = String(prefix ?? "");
	// 去掉尾部的介词/标点（"追加**到**"、"给**任务前**的"空格）。
	const trimmed = text.replace(/[\s，,、:：。.；;]+$/, "").replace(/(到|给|把|在|对|向)$/, "");
	for (const word of [...TASK_APPEND_WORDS].sort((a, b) => b.length - a.length)) {
		if (trimmed.endsWith(word)) return { word, at: text.length - word.length };
	}
	// "补充一句"、"加一句"这类词在 `TASK_APPEND_WORDS` 里已含（`加一句`），
	// 但"补充**一句**"的顺序不同 —— 归一化后比对，避免为每个变体单独加词。
	const normalizedTail = normalizeTaskReply(trimmed);
	for (const word of [...TASK_APPEND_WORDS].sort((a, b) => b.length - a.length)) {
		const key = normalizeTaskReply(word);
		if (key !== "" && normalizedTail.endsWith(key)) {
			// 原文位置靠后缀长度估算（只能用于「括号里是正文之后」的场景，
			// 而这里是**前缀**，位置不参与切正文 —— 只用于 `matched` 展示）。
			return { word, at: text.length - word.length };
		}
	}
	return null;
}

/**
 * 在尾段里找"追加动词"，返回它的**原文位置**与词本身。
 *
 * 返回位置（而不是只返回词）是因为追加的**正文**要按原文切出来 —— 归一化
 * 过的串无法还原标点，而正文是要交给专家执行的指令，丢标点会改变语义。
 *
 * @param tail - 编号之后的**原文**尾段。
 * @returns `{ word, at }` 或 `null`。
 */
function findAppendWord(tail) {
	// 去掉编号后面紧跟着的连接标点（"任务7，追加…"里的逗号）。
	const text = String(tail ?? "");
	let offset = 0;
	while (offset < text.length && /[\s，,、:：。.；;]/.test(text[offset])) offset += 1;
	const body = text.slice(offset);
	for (const word of [...TASK_APPEND_WORDS].sort((a, b) => b.length - a.length)) {
		if (body.startsWith(word)) return { word, at: offset };
	}
	return null;
}

/** 去掉追加正文首尾的连接词/标点/语气词（"追加：换成 hg38 吧" → "换成 hg38"）。 */
function stripLeadingConnectors(text) {
	let out = String(text ?? "");
	let guard = 0;
	while (guard < 8) {
		const before = out;
		out = out.replace(/^[\s，,、:：。.；;]+/, "").replace(/^(一下|一下下|我|再|还|那|要|请|帮我|把|给)\s*/i, "");
		if (out === before) break;
		guard += 1;
	}
	// 尾部的语气词也要剥掉：它是**正文字段**（会写进任务、交给专家执行），
	// 留个"吧"会让任务原文读起来像口语残句，而-run 时专家看到的是这段文字。
	out = out.replace(/[\s，,、:：。.；;]+$/, "").replace(/(吧|呢|啊|呀|啦|哦|嘛|了)$/, "");
	return out.trim();
}

/**
 * 按给定词表把整串**恰好**拆成已知词（可选跳过无歧义助词）。
 *
 * 与 `decomposeTaskReply` 同一实现思路（带记忆的 DFS、长词优先），
 * 但词表与**跳过表**都可传入 —— 查询类短语与接受/重做类短语的取向不同
 * （见 `TASK_REF_FILLER_WORDS` 的注释），不该共用一张表。
 *
 * @param text - 已归一化的串。
 * @param words - 候选词表。
 * @param fillers - 可跳过的成分（按长度降序）。
 * @returns 命中的词数组，或 `null`（拆不开）。
 */
function decomposeTaskReplyWith(text, words, fillers = TASK_FILLER_SORTED) {
	if (text === "") return null;
	const dict = new Map();
	for (const word of words) {
		const key = normalizeTaskReply(word);
		if (key !== "" && !dict.has(key)) dict.set(key, word);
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
		for (const filler of fillers) {
			if (!text.startsWith(filler, start)) continue;
			const rest = walk(start + filler.length);
			if (rest !== null) {
				// 跳过助词时**不改返回内容**：`[]` 里的词只用来解释命中，
				// 把助词也算进去会让 `matched` 变成噪音，排障时看不出真判据。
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
 * 可在**成分边界**跳过的语气助词（**不含** `不`/`没`，见常量注释）。
 */
const TASK_FILLER_WORDS = ["一下", "呀", "啊", "吧", "啦", "哦", "噢", "嗯", "哪", "么", "着", "了", "我", "那", "就"];
const TASK_FILLER_SORTED = [...TASK_FILLER_WORDS].sort((a, b) => b.length - a.length);

/**
 * **点名任务**时可跳过的成分（比 `TASK_FILLER_WORDS` 更宽）。
 *
 * ## 为什么这里可以更宽
 *
 * 判"是不是在问某个任务的进度"与判"同意/不同意"的**风险方向完全不同**：
 * 后者一旦放宽就会把否定判成同意（派错单），所以那里保守到只让过纯语气词。
 * 而查询类短语**不携带任何否决语义** —— 多让过几个指代词（`的`、`现在`、
 * `它`），最坏结果只是"这句被当成在问进度"，而它会立刻被念一句进度回答
 * 纠正；用户再说一遍即可。
 *
 * 但不放宽的部分同样明确：**编号必须真的解析出来**（见 `parseTaskRef`
 * 的编号解析）。宽松只用在"尾段怎么读"这一层，不用在"指向哪一件事"那一层。
 */
const TASK_REF_FILLER_WORDS = [
	...TASK_FILLER_WORDS, "的", "现在", "如今", "它", "他", "这个", "那个", "那件", "这件", "事情", "活儿", "呢", "吗", "嘛",
];
const TASK_REF_FILLER_SORTED = [...TASK_REF_FILLER_WORDS].sort((a, b) => b.length - a.length);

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
	const confirmed = items.filter((item) => item.status === TASK_STATUS.USER_CONFIRMED);

	const lines = [];
	const detail = [];
	// 短码是用户后续指认这件事的**唯一可靠凭据**，所以只要它有值就念出来
	//（`renderShortCode` 对空/非法值返回空串，此时退回念任务原文）。
	const refOf = (item) => {
		const code = renderShortCode(item?.short);
		if (code !== "") return code;
		const task = taskOf(item);
		return task !== "" ? `「${task}」` : "";
	};
	const snippetOf = (item) => {
		if (options.includeTaskSnippet !== true) return "";
		const t = taskOf(item);
		return t !== "" ? `（${t}）` : "";
	};
	if (waiting.length > 0) {
		lines.push(`有 ${waiting.length} 件等您定`);
		for (const item of waiting.slice(0, maxDetail)) {
			const ref = refOf(item);
			detail.push(`${ref !== "" ? `${ref}` : ""}${whoOf(item)}那边的${snippetOf(item)}，${TASK_STATUS_SPEECH[item.status]}`.replace(/^，/, ""));
		}
	}
	if (busy.length > 0) {
		lines.push(`${busy.length} 件还在跑`);
		for (const item of busy.slice(0, Math.max(0, maxDetail - detail.length))) {
			const ref = refOf(item);
			detail.push(`${ref !== "" ? `${ref}` : ""}${whoOf(item)}${snippetOf(item)}${TASK_STATUS_SPEECH[item.status]}`.replace(/^，/, ""));
		}
	}
	if (confirmed.length > 0) {
		lines.push(`${confirmed.length} 件已确认完成`);
		for (const item of confirmed.slice(0, Math.max(0, maxDetail - detail.length))) {
			const ref = refOf(item);
			detail.push(`${ref !== "" ? `${ref}` : ""}${whoOf(item)}那边的${snippetOf(item)}，已经确认完成`.replace(/^，/, ""));
		}
	}
	const shown = Math.min(items.length, Math.max(maxDetail, detail.length));
	const rest = items.length - shown;
	const head = `现在共 ${items.length} 个任务：${lines.join("，")}。`;
	const body = detail.length > 0 ? `其中${detail.join("；")}。` : "";
	const tail = rest > 0 ? `另外还有 ${rest} 个。要听哪一件，说它的任务号就行。` : "";
	return `${head}${body}${tail}`;
}

/**
 * 念**某一个**任务的进度（用户点名问"任务 7 怎么样了"）。
 *
 * ## 为什么与 `renderProgressSpeech` 分开
 *
 * 汇总的语气是"我给您盘点一遍"（几十个任务时用户只能听个大概）；
 * 点名时用户要的是**那一件**的来龙去脉 —— 说清它跑到哪一步、结果如何、
 * 卡在哪。合成一个函数会让两种情况共用一套句式，其中一种必然别扭
 *（对点名问的用户念"现在共 7 个任务"正是答非所问）。
 *
 * @param task - 单条任务对象（`task-store.js` 的 `getTask()`）。
 * @param options - `{ maxResult }` 结果摘要的截断长度，默认 60。
 * @returns 一句可直接交给 TTS 的中文；任务不存在时返回空串（调用方另说）。
 */
export function renderTaskOneSpeech(task, options = {}) {
	if (task === null || typeof task !== "object") return "";
	const code = renderShortCode(task.short);
	const who = whoOf(task);
	const subject = code !== "" ? code : taskOf(task) || "这个任务";
	const status = TASK_STATUS_SPEECH[task.status] ?? String(task.status ?? "状态不明");
	const maxResult = Number.isFinite(options.maxResult) ? Math.max(10, options.maxResult) : 60;

	// 终态：说清"已经了结"就够，不必再报进度。
	if (task.status === TASK_STATUS.USER_CONFIRMED) {
		return `${subject}（${who}那边的）已经完成并经您确认，不用再管它了。`;
	}
	// 失败态：说清卡在哪一步 —— 用户要据此决定重试还是放弃。
	if (isFailed(task.status)) {
		const reason = String(task.reason ?? "").trim();
		const short = reason !== "" ? `，${reason.length > maxResult ? `${reason.slice(0, maxResult - 1)}…` : reason}` : "";
		return `${subject}（${who}那边的）${status}${short}。您要重跑的话，说一声「重试${code !== "" ? code : "它"}」就行。`;
	}
	// 等确认：把"球在你这边"这件事说清楚。
	if (task.status === TASK_STATUS.ANNOUNCED) {
		return `${subject}（${who}那边的）结果已经报给您了，正等着您点头确认。`;
	}
	// 跑完但还没播报：极少见的中间态（客户端没来得及上报），如实说。
	if (task.status === TASK_STATUS.RUN_DONE) {
		return `${subject}（${who}那边的）已经跑完，结果马上就报给您。`;
	}
	// 进行中（含环境检测中）：说清它在准备还是在跑。
	return `${subject}（${who}那边的）${status}。`;
}

/**
 * 用户点名了一件**不存在**的任务时的交代。
 *
 * 不能装聋：用户明确说了编号，而库里没有 —— 可能是这个编号的任务已经
 * 被清理、也可能是他记错了。两种都要说清"我没找到"，而不是沉默地
 * 把它当成一句普通指令（那样用户会发现"我说了任务 7，它却答了别的"）。
 * @param options - `{ short, open }`；`open` 为当前在途任务的短码数组。
 * @returns 一句话。
 */
export function renderTaskMissingSpeech(options = {}) {
	const code = renderShortCode(options.short);
	const open = Array.isArray(options.open) ? options.open.filter((n) => Number.isSafeInteger(n) && n > 0) : [];
	const list = open.length === 0 ? "" : `现在在跑的是${open.map((n) => `任务${n}`).join("、")}。`;
	return `${code !== "" ? code : "这个任务"}没找到记录。${list}`;
}

/**
 * 用户要给某任务**追加内容**时，念回的那句核对话（走工单闸同一条纪律）。
 *
 * ## 为什么追加也要确认一次
 *
 * 追加信息会**真的重新派单**（专家按新内容再跑一遍），与首次派单同样是
 * 有副作用的动作。而语音识别必然有字错——"换成 hg38"听成"换成 H1N1"
 * 就会让专家跑错方向。念回一遍让用户核对，代价是多问一句，收益是
 * 不白跑一次。
 *
 * 同时**念出原任务**，让用户确认"这确实是那件事"——光念追加内容的话，
 * 用户无法发现自己点错了编号。
 *
 * @param options - `{ short, task, addition, workerLabel }`。
 * @returns 一句可直接交给 TTS 的中文。
 */
export function renderAppendPrompt(options = {}) {
	const code = renderShortCode(options.short);
	const addition = String(options.addition ?? "").trim();
	const task = taskOf({ task: options.task });
	const who = String(options.workerLabel ?? "").trim();
	const target = code !== "" ? code : task !== "" ? `「${task}」` : "那个任务";
	const original = task !== "" ? `（原来那件是「${task}」）` : "";
	const owner = who !== "" ? `，还是交给${who}` : "";
	const shown = addition.length > 60 ? `${addition.slice(0, 59)}…` : addition;
	return `给${target}追加：${shown}${original}${owner}。确认吗？`;
}

/**
 * 追加确认之后的口头交代（已经从**同一个** task id 重新派单）。
 * @param options - `{ short, workerLabel }`。
 * @returns 一句话。
 */
export function renderAppendSpeech(options = {}) {
	const code = renderShortCode(options.short);
	const who = String(options.workerLabel ?? "").trim();
	const target = code !== "" ? code : "那个任务";
	return who !== "" ? `好，我把新要求追加给${who}，${target}重新跑一遍。` : `好，${target}按新要求重新跑一遍。`;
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
	// 带短码：用户很可能接着说"任务 7 改成…"，助手要能对上号。没有短码时
	// 退回任务原文（老库/未迁移的情况下），不让记忆段整条失真。
	const lines = shown.map((item) => {
		const code = renderShortCode(item?.short);
		const task = taskOf(item) || "（未命名任务）";
		const head = code !== "" ? `${code}（${whoOf(item)}）：${task}` : `${whoOf(item)}：${task}`;
		const reason = typeof item?.reason === "string" && item.reason.trim() !== "" ? `（原因：${item.reason.trim().slice(0, 40)}）` : "";
		return `- ${head} —— ${TASK_STATUS_LABEL[item.status] ?? item.status}${reason}`;
	});
	const rest = items.length - shown.length;
	if (rest > 0) lines.push(`- 另有 ${rest} 个任务记录`);
	// 仅作轻量背景提示：明确约束助手不要听到「任务」二字就全量罗列，
	// 需要历史记录、筛选或完整结果/失败原因时调用 `query_tasks` 按需查库。
	return [
		"【当前任务进度（仅作背景参考；不要因为用户提到「任务」就罗列全部任务，需要筛选、历史或详情时请调用 query_tasks 按需查询）】",
		...lines,
	].join("\n");
}
