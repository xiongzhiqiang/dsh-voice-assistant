/**
 * 工单确认闸（V2.4.8）。
 *
 * ## 它解决什么
 *
 * V2.4.7 之前的链路是「识别 → 润色 → 路由 → **直接派单**」。路由模型拿到
 * 一句口语就可能直接调 `/delegate` 把活派出去 —— 而语音识别**必然有字错**
 * （同音字、断句、专业词），一旦派错，代价是后台专家**真的去动了文件、跑了
 * 命令**。派单是**有副作用**的动作，不能靠一次识别就落地。
 *
 * 所以本版在「意图识别」与「任务分发」之间插一道**工单闸**：把识别结果整理成
 * 一张可核对的**工单**（"我理解的任务" + "准备交给谁"），先念回给用户，
 * **语音二次确认**之后才真正派单。
 *
 * ## 为什么判据写成纯函数
 *
 * "用户说了什么算确认"这件事，在本项目里已经被证明**必须能离线验证**：
 * 它会被 ① 待机/休眠唤醒分支、② active 片段的 `handleFinal`、
 * ③ 攒满静默后的 `handleTurnCommit` **三条**入口调用。判据散在三处、
 * 各自写一遍正则，必然漂移（V2.4.1 就吃过"语音状态命令解析在两个入口
 * 不一致"的亏）。集中成一个纯函数后，测试可以穷举词表而不必起浏览器。
 *
 * ## 判据取向：保守
 *
 * **只有明确听到"确认类"的词才算同意**。其余一切（含沉默、答非所问、
 * 含糊其辞）都不派单 —— 派错的代价远大于多问一句。这与"提问应答"那条
 * 既有纪律同源：**匹配不上绝不猜**。
 */

/**
 * 作废工单时的口头交代。
 *
 * 三种作废原因要说**不同的话** —— 用户需要知道"为什么没派"：
 * 超时要说明是等太久了（不然用户以为系统忘了）；取消要确认收到了取消；
 * 改主意则**不能出声**（用户正在说新指令，插一句"工单作废"会挡在他
 * 自己的话前面，且会被识别成新指令的一部分）。
 */
export const ORDER_EXPIRED_TEXT = "工单超时了，这次先不派。";
export const ORDER_CANCELLED_TEXT = "好，这次不派了。";

/** 视为「同意派单」的词（归一化后比较）。 */
export const CONFIRM_WORDS = [
	"确认", "确定", "对", "对的", "没错", "是的", "是", "好", "好的",
	"可以", "同意", "派吧", "派单", "就这样", "开始", "执行", "去吧",
	"yes", "ok", "confirm", "go", "yesplease",
];

/** 视为「取消 / 不派」的词。 */
export const CANCEL_WORDS = [
	"取消", "不派", "不要", "不用", "不对", "错了", "算了", "作废", "停下",
	"先别", "别派", "不是", "no", "cancel", "stop", "abort",
];

/**
 * 根助手（通用）的保留 id。
 *
 * 与 `lib/config.js` 的 `GENERAL_ANCHOR`、`dispatchTarget()` 里的判断
 * 指的是同一个东西；这里单独命名是为了让"谁是专家"这条判据**只有一处定义**
 * （`isExpertTarget`），不散落在三处各写一遍字符串字面量。
 */
export const ROOT_WORKER_ID = "general";

/**
 * 这条路由目标是不是**真专家**。
 *
 * ## 为什么"是不是专家"值得单独抽一个纯函数
 *
 * 因为它决定了**要不要出工单等确认**，而这条判据会被多处读：
 * `runCommand()` 的分支、探针里的选材、单测的断言。字符串 `"general"`
 * 散在三处写，改一处漏一处就会漂移（本项目 V2.4.1 吃过判据分家的亏）。
 *
 * ## 三种目标是不同的东西（`dispatchTarget()` 里各走各的）
 *
 * | `workerId` | 是什么 | 会做什么 |
 * |---|---|---|
 * | 真专家 id | 后台专家 | `/delegate` 到独立会话 —— **有副作用** |
 * | `"general"` | 根助手「小凤」/ 通用 | 任务写进常驻会话 |
 * | `""` | 无路由（路由关 / 没命中） | 语音助手自己处理 |
 *
 * 后两者无论算不算"干活"，都是**用户已经在跟助手本人对话**的那条路径
 * —— 它没有"派错人"的风险，所以不需要工单。
 *
 * @param workerId - 路由结果里的目标 id。
 * @returns 是否是真专家（非保留 id、且非空）。
 */
export function isExpertTarget(workerId) {
	if (typeof workerId !== "string") return false;
	if (workerId === "") return false;
	if (workerId === ROOT_WORKER_ID) return false;
	return true;
}

/**
 * 这条路由结果**要不要出工单等二次确认**。
 *
 * ## 范围经用户裁定收窄为「仅专家」
 *
 * V2.4.8 首版的范围是「专家派单 **+ 根助手任务**」（凡识别出"要干活"就确认）。
 * 用户随后裁定收窄：**只对专家** —— 通用 / 语音助手自己的任务**直接执行**，
 * 不再念工单。理由是这两条路径没有"派错人"的风险（任务落在用户正在对话的
 * 这个助手里，识别错字顶多是"它理解偏了"，用户当场就能看出来并纠正），
 * 而专家派单是**不可挽回**的（后台真的去动文件、跑命令）。
 *
 * **注意这不是"把闸关小一点"，而是判据的分层**：`enabled` 仍然是总开关
 * （关掉它，专家也不再确认，退回 V2.4.7 的直接派单），是与"目标是不是专家"
 * **正交**的两个条件，两者都要满足才出工单。
 *
 * @param workerId - 路由结果里的目标 id。
 * @param enabled - `confirm.enabled`；显式 `false` 时一律不出工单。
 * @returns 是否出工单等确认。
 */
export function requiresWorkOrder(workerId, enabled = true) {
	if (enabled === false) return false;
	return isExpertTarget(workerId);
}

/**
 * 归一化：去掉空白、标点、符号并转小写，供词表匹配。
 *
 * 语音识别给的"确认"几乎不会和词表一模一样：会带语气词（"好呀"）、
 * 标点（"好。"）。**语气助词不在这里剥** —— 理由见下。
 *
 * ## 为什么语气助词必须留到"匹配时"才跳过，而不是在归一化里剥掉
 *
 * 首版把尾部助词（`呀啊吧啦哦噢哪么着了`）在归一化里**直接剥掉**，
 * 结果连**词表词自己**一起剥坏了：归一化 `算了` → `算`，字典键随之失真。
 * 于是用户说「算了，不用了」时，`算了` 这一段既匹配不上键、也拆不出成分
 * —— **判成 unclear**，而 unclear 的语义是"当作新指令"，旧工单被顶掉、
 * 用户认真说的"取消"完全没生效（`tests/work-order.test.mjs` 直接抓到）。
 *
 * 根因是 `了` 这类字**既可能是语气助词**（"确认啦"）**也可能是词的实体
 * 成分**（"算了"）。一刀切地剥，必然在词表侧制造失真；而且失真方向恰好是
 * 最危险的那一侧（该取消的没取消）。
 *
 * 现在的分工：归一化只做**无歧义**清理（标点/空白/大小写）；助词由
 * `decomposeIntoKnownWords` 当作"可跳过字符"处理 —— 只在**成分边界**跳过，
 * 任何词表词都不会被破坏。**整串**比较的纪律不变（不做子串包含）：
 * 子串会把"我不确认"判成"确认"（"不"字在别处），那是最危险的错误方向。
 *
 * @param text - 识别到的文本。
 * @returns 归一化后的串（可能为空串）。
 */
export function normalizeOrderReply(text) {
	if (typeof text !== "string") return "";
	let out = text.toLowerCase();
	// 去掉标点、空白、符号（识别器最爱乱加这些）。
	out = out.replace(/[\s\p{P}\p{S}]/gu, "");
	return out;
}

/**
 * 判断用户这一句对工单的回应是「确认 / 取消 / 未明确」。
 *
 * ## 为什么不能只做整串精确匹配（实测踩到的坑）
 *
 * 首版只做"归一化后整串相等"。单测一跑就暴露它**在真机上几乎不可用**：
 * 真人对一句「确认吗？」的回答极少是一个光秃秃的词 ——
 *
 * | 用户实际会说 | 整串匹配的结果 |
 * |---|---|
 * | 好的，确认 | unclear（**不派单**）|
 * | 确认一下 | unclear |
 * | 算了，不用了 | unclear |
 * | 我确认 | unclear |
 *
 * 全部落到 `unclear`，而 `unclear` 的语义是"当作新指令" —— 于是用户
 * 认真回答了一句、工单被顶掉、还要靠下一句新指令重新走一遍。这比不确认
 * 更糟：用户会以为助手听不懂话。
 *
 * ## 放宽的方式：**成分分解**，而不是子串包含
 *
 * 允许一条回答命中，当且仅当它的归一化整串**恰好由若干已知词拼成**，
 * 中间只跳过无歧义的语气助词（`好的`+`确认`、`算了`+`不用`）。这比子串
 * 包含严格得多，也守得住最危险的方向 —— 子串包含会把「我不确认」判成确认
 * （"不"字在别处），而成分分解下"我不确认"里的"我"跳不过去、"不"更不是
 * 词表词，**整串拆不开 → unclear**。
 *
 * 允许的额外宽容只有一类：**无歧义助词/口头语**（`FILLER_CHARS`），只在
 * 成分边界让过去。**`不`/`没` 绝不在其中** —— 让过去就等于把否定改成同意。
 *
 * ## 取向仍然是保守的
 *
 * **混合成分一律取消**（既命中确认词又命中取消词 → 判取消）。取消失败的
 * 代价只是"这次不派、用户再说一遍"；而误判成确认的代价是**派错单**。
 * 两个方向的代价不对称，所以往安全的那边走。实现上由词典保证：
 * 同串时**取消词不确认词覆盖**。
 *
 * ## 关于"先取消后确认"的判序（**实测过的诚实结论**）
 *
 * 现状两表归一化后不相交，所以**判序不产生可观测差异** —— 别把判序写成
 * "某条 bug 的修复"。真正可观测、也真正被断言钉住的是下面两条：
 * **整串比较**（子串会把「我不确认」判成确认）与 **`不`/`没` 不在跳过表**。
 *
 * @param text - 用户说的原文。
 * @returns `{ action, matched }`，`action` ∈ `"confirm" | "cancel" | "unclear"`。
 */
export function classifyOrderReply(text) {
	const normalized = normalizeOrderReply(text);
	if (normalized === "") return { action: "unclear", matched: "" };

	// 成分分解：整串必须**恰好**被已知词铺满（中间只允许跳过无歧义的助词）。
	const parts = decomposeIntoKnownWords(normalized);
	if (parts !== null && parts.length > 0) {
		// 混合 → 取消（安全方向，见文件头注释）。
		if (parts.some((part) => part.action === "cancel")) return { action: "cancel", matched: parts.map((p) => p.word).join("+") };
		return { action: "confirm", matched: parts.map((p) => p.word).join("+") };
	}

	return { action: "unclear", matched: "" };
}

/**
 * 可在**成分边界**跳过的短语（语气助词与纯口头语）。
 *
 * ⚠️ 这里只放**不携带语义**的成分。`不` / `没` **绝不能**进来 ——
 * 「我不确认」正是靠"`不` 不是词表词、也跳不过去"才拆不开、判 unclear；
 * 一旦把 `不` 放进来，它会被跳过、露出后面的 `确认`，**否定被当成同意**
 * （派错单）。`tests/work-order.test.mjs` 有专门的对照断言钉住这一点。
 *
 * 用**短语**而不是单字表：`一下` 是一个整体助词，逐字拆成 `一`+`下` 会让
 * 单字 `一`/`下` 也变成可跳过（扩大了口子，还容易漏——首版就是这么漏掉
 * 「确认一下」的）。多字条目按长度降序先试。
 *
 * 跳过**只在**当前位置的字面量匹配不上任何词表词时才尝试，所以 `了`
 * （「算了」的实体成分）、`就`（「就这样」的实体成分）不会被吃掉 ——
 * 词先匹配，长词优先。
 */
const FILLER_WORDS = ["一下", "呀", "啊", "吧", "啦", "哦", "噢", "嗯", "哪", "么", "着", "了", "我", "那", "就"];
/** 按长度降序，保证多字助词先被尝试（否则 `一` 会先吃掉 `一下` 的头）。 */
const FILLER_SORTED = [...FILLER_WORDS].sort((a, b) => b.length - a.length);

/**
 * 把整串**恰好**拆成若干已知词（只允许在成分边界跳过 `FILLER_CHARS`）。
 *
 * ## 为什么用带记忆的 DFS 而不是贪心
 *
 * 词表里同时有 `好` 与 `好的`，也允许 `开始执行` 这类组合，贪心不回溯会漏解。
 *
 * ## 为什么"跳过助词"不在归一化里做（重要，踩过）
 *
 * 若在 `normalizeOrderReply` 里剥掉尾部助词，**词表词本身会被剥坏**：
 * `算了` → `算`，字典键失真，用户说「算了，不用了」反而拆不开 → 判 unclear
 * （= 当作新指令，取消不生效）。放到"成分边界跳过"后，词表词永远是原样，
 * 助词只在词与词之间被让过去，两个方向都安全。
 *
 * ## 为什么"跳过"不能被当成"拆成功"
 *
 * 若整串只有助词（「嗯」），跳过之后什么都不剩。此处 `walk` 在串尾返回
 * `[]`，而调用方要求 `parts.length > 0` —— 于是「嗯」仍然落 `unclear`
 * （保守取向：光"嗯"一声不算同意）。
 *
 * @param text - 已归一化的串。
 * @returns 成分数组（每一段带 `action`），拆不开返回 `null`。
 */
function decomposeIntoKnownWords(text) {
	if (text === "") return null;
	const dict = new Map();
	for (const word of CANCEL_WORDS) dict.set(normalizeOrderReply(word), { word, action: "cancel" });
	// 确认词**不覆盖**取消词：同串时以取消为准（安全方向）。
	for (const word of CONFIRM_WORDS) {
		const key = normalizeOrderReply(word);
		if (key !== "" && !dict.has(key)) dict.set(key, { word, action: "confirm" });
	}
	const memo = new Map();
	const walk = (start) => {
		if (start === text.length) return [];
		if (memo.has(start)) return memo.get(start);
		// 先试长词：长词更具体，减少无谓的短词组合爆炸。
		const candidates = [...dict.keys()].filter((key) => text.startsWith(key, start)).sort((a, b) => b.length - a.length);
		for (const key of candidates) {
			const rest = walk(start + key.length);
			if (rest !== null) {
				const result = [dict.get(key), ...rest];
				memo.set(start, result);
				return result;
			}
		}
		// 裸词匹配不上时，才允许让过一个无歧义的助词/口头语（多字优先）。
		for (const filler of FILLER_SORTED) {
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
 * 渲染工单朗读文案（同时用作界面文字，保证"看到的等于听到的"）。
 *
 * ## 为什么必须念「任务」也念「目标」
 *
 * 只念"要不要交给某某专家"等于没给用户核对信息 —— 用户唯一能发现的错误
 * 就是**派错了专家或理解错了事**，两者缺一不可。任务文本按
 * `maxTaskChars` 截断（长指令念全反而让用户听不完、错过确认窗口），
 * 界面仍显示完整原文。
 *
 * ## 为什么不留"空 worker 时删掉半截话"的正则
 *
 * 初版用模板 + 一条 `[，、]?{worker}` 正则去清理目标为空的情况，结果
 * **依赖模板作者怎么写分隔符**：模板里少写一个逗号就漏删，念出"交给，确认吗"。
 * 改为直接组装句子 —— 只有两部分要拼，不需要模板也能表达清楚；模板只作
 * 覆盖用（`{task}` / `{worker}` 两个占位符，`{worker}` 由调用方给出完整
 * 短语如"交给文件专家"，这里不做增删）。
 *
 * @param order - `{ task, workerLabel }`。
 * @param template - 文案模板；留空用内置句式。
 * @param maxTaskChars - 任务在文案里的截断长度。
 * @returns 朗读/显示文案。
 */
export function renderOrderSpeech(order, template, maxTaskChars = 60) {
	const task = String(order?.task ?? "").trim();
	const worker = String(order?.workerLabel ?? "").trim();
	const limit = Number.isFinite(maxTaskChars) && maxTaskChars > 0 ? maxTaskChars : 60;
	const shown = task.length > limit ? `${task.slice(0, limit)}…` : task;
	const tpl = typeof template === "string" ? template.trim() : "";
	if (tpl !== "") {
		// 自定义模板：`{worker}` 整段由调用方拼好（含"交给"这类前缀），
		// 目标为空时传空串，用户自己写模板即可自然省略。
		return tpl.replace(/\{task\}/g, shown).replace(/\{worker\}/g, worker === "" ? "" : `交给${worker}`);
	}
	return worker === ""
		? `我理解的任务是：「${shown}」。确认要执行吗？`
		: `我理解的任务是：「${shown}」，准备交给${worker}。确认吗？`;
}

/**
 * 工单是否还有效（超时判据，纯函数便于测试）。
 *
 * ## 为什么 `createdAt === null` 算「有效」
 *
 * 计时起点是**念完文案**那一刻，不是生成对象那一刻 —— 否则越长的工单
 * 越会吃掉自己的确认窗口（念 8 秒 + 等 20 秒，实际只剩 12 秒可答）。
 * 于是念之前 `createdAt` 还没有值，这段"正在念"的时间必须算**有效**：
 * 用户完全可能听到一半就明白了，直接抢答一句"确认"，而那一句要经过
 * 3 秒静音门槛才提交 —— 提交时文案可能还没念完。
 * 若此处返回 false，抢答会被判成"工单已过期"，用户明明答了却没派单。
 *
 * @param order - `{ createdAt, timeoutMs, state }`。
 * @param now - 当前时刻（毫秒）。
 * @returns 是否仍在等待确认。
 */
export function isOrderLive(order, now = Date.now()) {
	if (order === null || typeof order !== "object") return false;
	if (order.state !== "pending") return false;
	const timeout = Number(order.timeoutMs);
	if (!Number.isFinite(timeout) || timeout <= 0) return false;
	if (order.createdAt === null || order.createdAt === undefined) return true;
	const created = Number(order.createdAt);
	if (!Number.isFinite(created)) return true;
	return now - created < timeout;
}
