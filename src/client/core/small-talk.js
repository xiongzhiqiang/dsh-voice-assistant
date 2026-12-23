/**
 * 本地规则库：常用闲聊与基础控制的**免 LLM** 应答（V2.7）。
 *
 * ## 它省掉的是什么
 *
 * 说一句「你好」，在当前链路上要走**三跳含 LLM 的往返**才算完：
 *
 * ```
 * 识别 ─▶ /polish（润色，LLM，实测往返 0.3–0.9s）
 *      ─▶ /route （路由，LLM，实测往返 1.0–1.5s；冷启动约 6.0s）
 *      ─▶ 根 agent（壹号，又一轮 LLM）
 * ```
 *
 * 三跳里每一跳都在"想"，而「你好」根本不需要想。用户的主观感受就是
 * **"说句你好要等好几秒"**。规则库把这一类话在**本地**接住：零网络往返、
 * 零 LLM，命中的那一句当场就有回复。这是本模块存在的唯一理由。
 *
 * ## 为什么判据是"整串恰好命中"而不是子串包含
 *
 * 与 `work-order.js` 同一条纪律（那里踩过子串包含把「我不确认」判成
 * 「确认」的坑）。这里的方向更危险：**子串包含会把真指令吃掉** ——
 * 若「你好」做子串匹配，那么
 *
 *   「你好，帮我查一下任务 7」→ 判成问候 → 用户真正的指令**就此消失**，
 *   而且界面上看起来"助手答了话"，用户很难怀疑是规则库吞的。
 *
 * 所以只认**归一化后整串**恰好等于某条已知说法；尾部允许跳过不携带
 * 语义的助词（「你好呀」→「你好」），但**绝不做子串包含**
 * （`tests/small-talk.test.mjs` 有专门的对照断言钉住这一条）。
 *
 * ## ⚠️ 回复必须 ≥ 4 个净字符（否则自回声挡不住）
 *
 * `echo.js` 的文本级回声防线有 **4 字下限**（`MIN_ECHO_LENGTH`），
 * 短于它的文本**根本不参与比对**。而规则库的回复是**要用嘴念出去的** ——
 * 念出去的每个字都可能被麦克风录回来。若回复只有 2–3 字
 * （「再见」「不客气」），录回来时越不过下限，会被当成**用户的新指令**
 * 再走一轮 —— 变成助手自己跟自己说话，而且停不下来。
 *
 * 这与工单闸「确认吗」只有 3 字属同一类坑（见 `controller.speakAside()`
 * 的长注释）。所以本文件**每一条回复都 ≥ 4 个净字符**，
 * `tests/small-talk.test.mjs` 有一条对照把整个词表逐条量一遍。
 *
 * ## 与工单闸 / 结果确认的耦合（改词表前必读）
 *
 * 调用点排在**所有上下文判据之后**：
 *
 *   点名任务 → 追加确认 → 工单闸 → 结果确认 → 提问回答 → **规则库** → 普通指令
 *
 * 这是刻意的：前面那几个判据回答的是"用户在回助手刚说过的话"，语境比
 * "通用闲聊"强得多。与此同时，本词表**刻意不收**工单闸的词表词
 * （`CONFIRM_WORDS` / `CANCEL_WORDS` 里的「好」「好的」「确认」「可以」
 * 「对」「不是」「算了」…）—— 否则用户对工单说一句「好的」，会在这里
 * 被当成闲聊回掉，工单**永远等不到确认**。`tests/small-talk.test.mjs`
 * 有一组交叉断言（两个词表不得相交）把这个约束钉死。
 */

/**
 * 可在**串尾**跳过的助词（只影响尾部，不影响中间）。
 *
 * 与 `work-order.js` 的 `FILLER_WORDS` 同源但更窄：这里只需要处理
 * 「你好呀」「谢谢你啊」这类**尾缀语气词**，不需要在成分之间穿针
 * （本模块的每条规则都是整句，不是词的组合）。
 *
 * `不` / `没` **绝不能**进来 —— 「不好」剥不出「好」是对的，但
 * 「你好不好」若被剥成「你好」，问候判定就会吃掉一个**真问题**。
 */
const FILLER_WORDS = ["一下", "呀", "啊", "吧", "啦", "哦", "噢", "嗯", "哪", "了", "嘛", "哈", "呗", "哟", "喽"];
/** 按长度降序，保证多字助词先被尝试（否则 `一` 会先吃掉 `一下` 的头）。 */
const FILLER_SORTED = [...FILLER_WORDS].sort((a, b) => b.length - a.length);

/**
 * 规则表。`action` 决定命中之后做什么：
 *   - `reply` → 只出声回一句（不动状态机）；
 *   - `sleep` → 回一句后进休眠（用户明确表示不用了）；
 *   - `stop`  → 掐掉正在念的播报，并出声确认（否则用户不知道听没听见）。
 */
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

function formatTimeReply(now) {
	const d = now instanceof Date ? now : new Date();
	const hh = d.getHours();
	const mm = d.getMinutes();
	return mm === 0 ? `现在是${hh}点整。` : `现在是${hh}点${String(mm).padStart(2, "0")}分。`;
}

function formatDateReply(now, offsetDays = 0, label = "今天") {
	const base = now instanceof Date ? new Date(now.getTime()) : new Date();
	if (offsetDays !== 0) base.setDate(base.getDate() + offsetDays);
	const y = base.getFullYear();
	const m = base.getMonth() + 1;
	const day = base.getDate();
	const w = WEEKDAYS[base.getDay()];
	return offsetDays === 0
		? `${label}是${y}年${m}月${day}日，星期${w}。`
		: `${label}是${m}月${day}日，星期${w}。`;
}

function formatWeekdayReply(now) {
	const d = now instanceof Date ? now : new Date();
	return `今天是星期${WEEKDAYS[d.getDay()]}，${d.getMonth() + 1}月${d.getDate()}日。`;
}

function formatExpertsReply(context) {
	const workers = Array.isArray(context?.workers) ? context.workers : [];
	const names = workers
		.filter((w) => w && w.id !== "general")
		.map((w) => String(w.label ?? w.id).trim())
		.filter(Boolean);
	if (names.length === 0) return "当前由我直接为您处理任务，您可以随时添加专业专家。";
	return `当前可用的专家有：${names.join("、")}。有相关需求直接说就行。`;
}

function formatStatusReply(context) {
	const pending = Number(context?.pendingDelegations ?? 0);
	if (pending > 0) return `我在线待命中，当前有${pending}个专家任务正在后台运行。`;
	return "我在线待命中，当前没有后台任务，您有什么需要请直接说。";
}

function formatRepeatReply(context) {
	const last = typeof context?.lastAnswer === "string" ? context.lastAnswer.trim() : "";
	if (last === "") return "刚才还没有播报内容，您请直接说需求。";
	return last.length > 120 ? `${last.slice(0, 120)}。` : last;
}

function assistantNameOf(context) {
	const raw = typeof context?.wakeWord === "string" ? context.wakeWord.trim() : "";
	return raw !== "" ? raw : "壹号";
}

export const SMALL_TALK_RULES = [
	{
		id: "greeting",
		action: "reply",
		reply: "你好，我在。",
		phrases: ["你好", "您好", "哈喽", "嗨", "早上好", "中午好", "下午好", "晚上好"],
	},
	{
		id: "greeting_extra",
		action: "reply",
		reply: "你好，壹号在线，请说。",
		render: (ctx) => `你好，${assistantNameOf(ctx)}在线，请说。`,
		phrases: [
			"早安", "午安", "早", "hello", "hi", "有人吗",
			"壹号你好", "壹号在吗", "你好壹号",
			"一号你好", "一号在吗", "你好一号",
			"1号你好", "1号在吗", "你好1号",
		],
	},
	{
		id: "thanks",
		action: "reply",
		reply: "不用客气。",
		phrases: ["谢谢", "谢谢你", "多谢", "感谢", "辛苦了", "太感谢了", "非常感谢", "谢谢壹号", "谢谢一号", "谢谢1号"],
	},
	{
		id: "bye",
		action: "reply",
		reply: "再见，有需要再叫我。",
		phrases: ["再见", "拜拜", "回见", "回头聊", "下次见", "先这样", "没事了", "没什么事了"],
	},
	{
		id: "identity",
		action: "reply",
		reply: "我是壹号，你的语音助手。",
		render: (ctx) => `我是${assistantNameOf(ctx)}，你的语音助手。`,
		phrases: ["你是谁", "你叫什么", "你叫什么名字", "你是什么", "介绍一下你自己", "自我介绍一下"],
	},
	{
		id: "ability",
		action: "reply",
		reply: "我能听懂你的指令，分派给合适的专家，完成后向你汇报。",
		phrases: ["你能做什么", "你会做什么", "你有什么功能", "你都能干什么", "你可以做什么", "你能帮我做什么"],
	},
	{
		id: "attendance",
		action: "reply",
		reply: "我在，请说。",
		phrases: ["你在吗", "在不在", "你在不在", "听得见吗", "听得到吗", "能听见吗", "能听清吗", "听清了吗"],
	},
	{
		id: "time_now",
		action: "reply",
		reply: "现在时间已为您查看。",
		render: (ctx) => formatTimeReply(ctx?.now),
		phrases: ["现在几点", "几点了", "现在几点了", "当前时间", "现在什么时间", "报时", "报一下时间", "几点钟了"],
	},
	{
		id: "date_today",
		action: "reply",
		reply: "今天的日期已为您查看。",
		render: (ctx) => formatDateReply(ctx?.now, 0, "今天"),
		phrases: ["今天几号", "今天几月几号", "今天日期", "今天是几号", "今天什么日子", "几号了", "今天几月几日"],
	},
	{
		id: "weekday_today",
		action: "reply",
		reply: "今天星期已为您查看。",
		render: (ctx) => formatWeekdayReply(ctx?.now),
		phrases: ["今天星期几", "今天是星期几", "今天周几", "今天是周几", "今天礼拜几", "今天是礼拜几", "星期几", "周几", "礼拜几"],
	},
	{
		id: "date_tomorrow",
		action: "reply",
		reply: "明天的日期已为您查看。",
		render: (ctx) => formatDateReply(ctx?.now, 1, "明天"),
		phrases: ["明天几号", "明天几月几号", "明天星期几", "明天周几", "明天是几号"],
	},
	{
		id: "date_yesterday",
		action: "reply",
		reply: "昨天的日期已为您查看。",
		render: (ctx) => formatDateReply(ctx?.now, -1, "昨天"),
		phrases: ["昨天几号", "昨天星期几", "昨天周几"],
	},
	{
		id: "experts_list",
		action: "reply",
		reply: "我可以帮您调度各位专业专家。",
		render: (ctx) => formatExpertsReply(ctx),
		phrases: ["有哪些专家", "有什么专家", "专家列表", "你有哪些专家", "谁能干活", "都有哪些专家"],
	},
	{
		id: "assistant_status",
		action: "reply",
		reply: "我在线待命中，您请直接说。",
		render: (ctx) => formatStatusReply(ctx),
		phrases: ["当前状态", "你在干嘛", "你在做什么", "现在什么状态", "现在忙吗", "在忙吗"],
	},
	{
		id: "repeat_last",
		action: "reply",
		reply: "刚才还没有播报内容，您请说。",
		render: (ctx) => formatRepeatReply(ctx),
		phrases: ["再说一遍", "没听清", "刚刚说什么", "刚才说什么", "重复一遍", "重说一遍", "你再说一遍", "再念一遍"],
	},
	{
		id: "help_usage",
		action: "reply",
		reply: "直接说出需求就行，专业分析我会派给对应专家，播报时说停一下可以随时打断。",
		phrases: ["怎么用", "怎么使用", "使用帮助", "帮助", "帮帮我", "怎么操作"],
	},
	{
		id: "mic_test",
		action: "reply",
		reply: "能听清，麦克风和语音识别都很正常。",
		phrases: ["测试", "测试一下", "语音测试", "试音", "麦克风测试"],
	},
	{
		id: "praise",
		action: "reply",
		reply: "谢谢夸奖，有需要随时吩咐。",
		phrases: ["真棒", "干得漂亮", "做得不错", "很不错", "太好了", "厉害", "真厉害", "不错", "干得好", "非常好", "太棒了"],
	},
	{
		id: "apology",
		action: "reply",
		reply: "没关系的，您直接说就行。",
		phrases: ["不好意思", "抱歉", "对不起", "打扰了", "不好意思打扰了"],
	},
	{
		id: "ack_casual",
		action: "reply",
		reply: "好的，还有别的事随时说。",
		phrases: ["明白了", "知道了", "懂了", "了解", "收到", "没问题", "我明白了", "我知道了", "我懂了", "行吧"],
	},
	{
		id: "wait_a_sec",
		action: "reply",
		reply: "好的，我在这等您，想好了直接说。",
		phrases: ["等一下", "等等", "稍等", "稍等一下", "等会儿", "等我一下", "让我看看", "让我想想"],
	},
	{
		id: "comfort_chat",
		action: "reply",
		reply: "辛苦啦，休息一下，有需要随时叫我。",
		phrases: ["累了", "好累", "有点累", "无聊", "好无聊", "太难了", "好困", "困了"],
	},
	{
		id: "sleep",
		action: "sleep",
		reply: "好，我先休息。",
		phrases: ["休眠", "睡觉", "睡吧", "去睡觉", "睡觉吧", "晚安", "进入休眠"],
	},
	{
		id: "stop",
		action: "stop",
		reply: "好，我停下。",
		phrases: ["停止播报", "别念了", "别说了", "安静", "闭嘴"],
	},
];

/**
 * 归一化：去标点、空白、符号并转小写。
 *
 * 与 `work-order.js` 的 `normalizeOrderReply()` 同一口径。**助词不在这里剥**
 * —— 剥了会把词表词自己剥坏（`睡觉吧` → `睡觉`，字典键随之失真）。
 * 助词的让路交给 `stripTrailingFillers()`，只在**串尾**发生。
 *
 * @param text - 识别到的原文。
 * @returns 归一化后的串（可能为空串）。
 */
export function normalizeSmallTalk(text) {
	if (typeof text !== "string") return "";
	return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 剥掉串尾的语气助词（**不剥成空串**）。
 *
 * 循环剥离以覆盖「你好呀啊」这类叠用，但最多三轮（防病态输入）。
 * 循环条件里的 `out.length > filler.length` 保证剥完非空 —— 否则一句
 * 只有助词的话（「嗯」）会被剥成空串，而空串不该匹配任何规则。
 *
 * @param text - 已归一化的串。
 * @returns 去掉尾部助词后的串。
 */
function stripTrailingFillers(text) {
	let out = text;
	for (let guard = 0; guard < 3; guard += 1) {
		let cut = false;
		for (const filler of FILLER_SORTED) {
			if (out.length > filler.length && out.endsWith(filler)) {
				out = out.slice(0, out.length - filler.length);
				cut = true;
				break;
			}
		}
		if (!cut) break;
	}
	return out;
}

/**
 * 判断这句话是不是"规则库能接住的常用话"。
 *
 * @param text - 整轮发言原文（已剥唤醒词）。
 * @returns `{ id, action, reply, matched }` 或 `null`（未命中 → 调用方走正常链路）。
 */
export function classifySmallTalk(text, context = {}) {
	const normalized = normalizeSmallTalk(text);
	if (normalized === "") return null;
	const stripped = stripTrailingFillers(normalized);

	const dynamicName = typeof context?.wakeWord === "string" ? normalizeSmallTalk(context.wakeWord) : "";
	const customGreeting =
		dynamicName !== "" && dynamicName !== "壹号"
			? new Set([`${dynamicName}你好`, `${dynamicName}在吗`, `你好${dynamicName}`])
			: null;
	const customThanks =
		dynamicName !== "" && dynamicName !== "壹号" ? `谢谢${dynamicName}` : "";

	for (const rule of SMALL_TALK_RULES) {
		const extraPhrases =
			rule.id === "greeting_extra" && customGreeting !== null
				? [...customGreeting]
				: rule.id === "thanks" && customThanks !== ""
					? [customThanks]
					: [];
		for (const phrase of [...rule.phrases, ...extraPhrases]) {
			const key = normalizeSmallTalk(phrase);
			if (key === "") continue;
			// 整串命中（原样）或剥尾助词后命中（「你好呀」）。**不做子串包含**。
			if (key === normalized || key === stripped) {
				let reply = rule.reply;
				if (typeof rule.render === "function") {
					try {
						const dynamic = String(rule.render(context) ?? "").trim();
						if (normalizeSmallTalk(dynamic).length >= 4) reply = dynamic;
					} catch {
						// 渲染异常回落静态文案
					}
				}
				return { id: rule.id, action: rule.action, reply, matched: phrase };
			}
		}
	}
	return null;
}
