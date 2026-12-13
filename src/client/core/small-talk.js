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
 *      ─▶ 根 agent（小凤，又一轮 LLM）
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
export const SMALL_TALK_RULES = [
	{
		id: "greeting",
		action: "reply",
		reply: "你好，我在。",
		phrases: ["你好", "您好", "哈喽", "嗨", "早上好", "中午好", "下午好", "晚上好"],
	},
	{
		id: "thanks",
		action: "reply",
		reply: "不用客气。",
		phrases: ["谢谢", "谢谢你", "多谢", "感谢", "辛苦了"],
	},
	{
		id: "bye",
		action: "reply",
		reply: "再见，有需要再叫我。",
		phrases: ["再见", "拜拜", "回见", "回头聊"],
	},
	{
		id: "identity",
		action: "reply",
		reply: "我是小凤，你的语音助手。",
		phrases: ["你是谁", "你叫什么", "你叫什么名字", "你是什么"],
	},
	{
		id: "ability",
		action: "reply",
		reply: "我能听懂你的指令，分派给合适的专家，完成后向你汇报。",
		phrases: ["你能做什么", "你会做什么", "你有什么功能", "你都能干什么"],
	},
	{
		id: "attendance",
		action: "reply",
		reply: "我在，请说。",
		phrases: ["你在吗", "在不在", "你在不在", "听得见吗", "听得到吗"],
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
export function classifySmallTalk(text) {
	const normalized = normalizeSmallTalk(text);
	if (normalized === "") return null;
	const stripped = stripTrailingFillers(normalized);

	for (const rule of SMALL_TALK_RULES) {
		for (const phrase of rule.phrases) {
			const key = normalizeSmallTalk(phrase);
			if (key === "") continue;
			// 整串命中（原样）或剥尾助词后命中（「你好呀」）。**不做子串包含**。
			if (key === normalized || key === stripped) {
				return { id: rule.id, action: rule.action, reply: rule.reply, matched: phrase };
			}
		}
	}
	return null;
}
