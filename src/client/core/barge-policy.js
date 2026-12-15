/**
 * 打断资格判据（V2.7）：一个识别片段"够不够格"打断思考或播报。
 *
 * ## 它补的是哪个洞
 *
 * V2.6 让思考期与播报期**都默认开麦**（`turn.steerWhileThinking` /
 * `turn.barge`），插话打断的判据当时只有一条：`detectEcho(..., {minLength: 2})`
 * —— 也就是**只查"是不是自己刚说过的"**，只要不是回声就认打断。
 *
 * 于是环境里的**旁人说话、电视声、键盘旁的短促人声**全都够格：它们不是
 * 助手说过的，自然躲得过回声比对，于是助手一遍遍停下来。而 VAD 送进来的
 * 片段还常常极短（噪声幻觉实测有「嗯。」「我。」「对。」这类 1–2 字），
 * 2 字下限对它们形同虚设。用户的主观感受就是"动不动就被打断"。
 *
 * ## 为什么提高门槛是**正确**的取向，而不是"忍一忍"
 *
 * 「被打断」与「插话要即时」是一对**不对称**的代价：
 *   - 误打断（环境人声）：助手答到一半停下、重新组织，用户还得再等一遍
 *     —— 而且**频繁**发生，是持续干扰；
 *   - 迟钝（真插话要多说两个字）：用户多吐两个字即可，成本一次性。
 *
 * 所以宁可迟钝。具体做法两层：
 *   1. **净字符下限**：片段去标点后不足 `bargeMinChars`（默认 4）字，
 *      一律不够格 —— 噪声幻觉与"嗯/啊"这类语气碎片全挡在门外；
 *   2. **高重叠回音兜底**：一个片段若**大部分字都来自助手最近说过的话**
 *      （重叠率 ≥ `BARGE_OVERLAP_RATIO`），判为回音的变形体。
 *      这条补的是 `detectEcho` 的**双向包含**挡不住的那种情况 ——
 *      识别把播报内容转写成同音异形字（"查询"→"查寻"）时，整串既不含
 *      原句、原句也不含整串，双向包含失配，但它显然就是回音。
 *
 * ## ⚠️ V2.8 的教训：门槛的失败方向是**双向**的（不能只调数字）
 *
 * V2.7 上线后用户实测反馈：「播报的时候打不断」。原话举例的打断语是
 * **「换一个」「讲正事」** —— 都是 **3 个净字符**，正好被 `bargeMinChars=4`
 * 判成 `too-short`，而且那片段在播报分支里**直接 return**，连受理都没有
 * （用户看到「已停下，请讲」都没有 —— 助手照念不误）。
 *
 * 这里的错不是"门槛太高"，而是**判据只按长度分类**：它把"短"一律当成
 * "没意义"。可"短"与"没意义"根本不是一回事 —— 噪声幻觉是「嗯。」「对。」
 * 这类**语气碎片**（1–2 字，谁都不需要它表达什么），而
 * 「重来」「不对」是 2 字、**语义完整且明确**的指令。
 *
 * 所以修法不是把 4 调到 2（那会把噪声族一起放进来，退回被环境打穿的
 * V2.6 状态），而是**再加一张"打断意图词表"**：整串恰好命中即豁免字数
 * 门槛，仍要过重叠率闸。这与 `BARGE_CUES` 同一机制，区别只是语义 ——
 * `BARGE_CUES` 是"叫停正在念的"，`BARGE_INTENTS` 是"换个说法 / 重来 / 纠正"。
 *
 * 守则（写进项目铁律 27）：**任何"低于门槛就丢弃"的闸都要问一句
 * "用户真这么说的最短一句是什么？"** —— 合法短句要么进白名单豁免，
 * 要么改判据，**不能只把数字调小**。
 *
 * ## ⚠️ 诚实的边界：这挡不住"旁人正在说一句完整的话"
 *
 * 判据是**纯文本**的，拿不到声学信息（没有 AEC、没有声纹）。一个旁人说了
 * 一句 8 个字、与助手刚念的内容不重叠的话，本判据**会放行**。要真正解决
 * 那一类，需要声学回声消除或说话人分离 —— 那是另一笔账，这里不假装做到。
 * 能确定兑现的是：**短碎片与自身回音的变形体不会再来打断**。
 *
 * ## 与 `echo.js` 的分工（别把两者合并）
 *
 * `echo.js` 回答的是"这段是不是助手自己说的"（用于所有状态的出站过滤，
 * 下限 4 字，全状态生效）；本模块回答的是"这段够不够格触发一次**打断**"
 * （只在思考/播报两个状态用，门槛更高，且要多查一层重叠率）。
 * 合成一个的后果是：为了打断而收紧的下限会连带影响普通提交
 * （把用户正常的短指令吞掉），那是更坏的方向。
 */
import { normalizeForEcho, longestCommonSubstringLen, positionalMatchRatio, phoneticEchoRatio } from "./echo.js";
import { ECHO_WINDOW_MS } from "./constants.js";

/**
 * 打断所需的净字符下限（去标点/空白/符号后的字数）。
 *
 * 取 4 而不是 2：真机噪声幻觉的实测家族是「嗯。」「我。」「对。」（1–2 字）
 * 与「The.」「you」（2–3 个字母），4 字恰好把这一族全挡掉；
 * 而一句真正的插话（"等一下""我说错了""换成 hg38"）都远超 4 字。
 */
export const BARGE_MIN_CHARS = 4;

/**
 * 与"助手最近说过的话"的字符重叠率上限。
 *
 * 达到或超过它即判为回音的变形体（不放行打断）。
 * 取 0.7：留 30% 的余量给识别噪声与用户新增的字，同时仍能抓住
 * "整句被同音转写"的回音（那种情况重叠率通常 > 0.85）。
 */
export const BARGE_OVERLAP_RATIO = 0.7;

/**
 * 打断提示词：短，但意思**明确就是在叫停**，所以豁免字数门槛。
 *
 * ## 为什么必须有这张表
 *
 * `BARGE_MIN_CHARS` 取 4 是为了挡住噪声幻觉（1–2 字）与识别残渣，但
 * 「等一下」「等等」「停」这些**最常用的打断方式**恰好只有 2–3 个净字符
 * —— 门槛会把它们一起挡掉。用户喊「等一下」而助手充耳不闻，观感上就是
 * **这个功能坏了**，比"迟钝"严重得多（需求裁定要的是"宁可迟钝"，不是
 * "从此喊不停"）。
 *
 * 所以对这类词单独开口：命中即豁免字数，但**仍要过重叠率闸** ——
 * 否则助手自己播报里念到「停」，被录回来又能把自己的播报掐断。
 *
 * ## ⚠️ 与 `small-talk.js` 的 `stop` 词表是**交叉约束**（改词表两边一起改）
 *
 * 播报期被本判据挡下的片段会**直接 return**，走不到 `handleTurnCommit`，
 * 于是 `small-talk.js` 里 `action: "stop"` 的那几条词（「别说了」
 * 「停止播报」「安静」「闭嘴」）在**播报中**根本执行不到 —— 而那正是
 * 用户说「别说了」的唯一场景。所以那几条词**必须同时出现在这里**，
 * 否则 small-talk 的 stop 功能形同虚设（两条链路各自看都正常，
 * 坏在交叉点 —— 与工单闸/规则库那处是同一类坑）。
 * `tests/barge-policy.test.mjs` 有一条断言遍历 small-talk 的 stop 词表
 * 把这条约束钉死。
 *
 * 判据同样是**整串恰好命中**，不做子串包含（用户说「停一下再继续查」
 * 不该被当成纯叫停词）。
 */
export const BARGE_CUES = [
	"停", "停下", "停一下", "先停", "等等", "等一下", "等一等", "先别", "打住",
	"别念了", "别说了", "停止播报", "安静", "闭嘴",
];

/**
 * 打断**意图词**：短，但语义明确就是"换个说法 / 重来 / 纠正我"（V2.8）。
 * 绝不收工单闸确认类词（好/好的/确认/可以/对/是的）。
 *
 * @see BARGE_CUES - 叫停类提示词（同一豁免机制的另一半）。
 */
export const BARGE_INTENTS = [
	// 「换个说法 / 换个东西」—— 播报里最常被用来催重新讲的表达。
	"换一个", "换一下", "换个", "换种", "换个说法", "换一个说法", "换一种", "换个方式",
	// 「重来」族。
	"重来", "重做", "重讲", "重新来", "重新说", "再来一遍", "重说", "再说一遍",
	// 「讲正事 / 讲重点」—— 用户在嫌助手跑偏或啰嗦。
	"讲正事", "说正事", "讲重点", "说重点", "讲要点", "说要点", "言归正传",
	// 「不对 / 错了」—— 用户在纠正。
	"不对", "错了", "不是", "不是这样", "说得不对", "讲错了", "说错了",
	// 「打住 / 别扯了 / 说别的」。
	"说别的", "说点别的", "讲别的", "说其他的", "别扯了", "别跑题", "跑题了", "别废话",
	// 「下一个 / 跳过去」。
	"下一个", "下一条", "跳过", "略过", "pass",
];

/**
 * 常见环境噪声被 SenseVoice 误识别成的英文短词/语气词：
 * 虽然净字符 ≥ 4（如 "Yeah" / "Okay" / "Right"），但绝不是中文语音助手的有效打断。
 */
const BARGE_NOISE_PHRASES = new Set([
	"yeah", "okay", "right", "well", "thankyou", "thanks", "hello", "hey",
	"hmm", "hmmm", "uhuh", "uhhuh", "haha", "hahaha", "bye", "byebye",
	"sorry", "please", "what", "wait", "good", "nice", "fine", "sure",
]);

/**
 * 从配置里读打断字数门槛（宿主可调，默认 `BARGE_MIN_CHARS`）。
 *
 * 为什么允许下调：用户若觉得"必须喊得足够长才停"太别扭，可以调到 2–3。
 * 但**不加 0/1** —— 那等于退回 V2.6 那个被环境噪声打穿的状态。
 *
 * @param config - 归一化配置（读 `config.turn.bargeMinChars`）。
 * @returns 净字符下限（整数，最小 2）。
 */
export function bargeMinChars(config) {
	const value = config?.turn?.bargeMinChars;
	if (!Number.isFinite(value)) return BARGE_MIN_CHARS;
	return Math.max(2, Math.floor(value));
}

/**
 * 算一个片段与"最近说过的话"的字符重叠率（带重数的多重集合交集）。
 *
 * ## 为什么用多重集合而不是字符集合
 *
 * 用集合会让「好好好好」这种复读也算"每个字都在"，把重叠率虚高到 1。
 * 带重数后，助手只说了一次"好"，用户复读四次"好好好好"就只算 1 个重叠
 * —— 不会被误判成回音。
 *
 * @param probe - 已归一化的片段。
 * @param spoken - `Array<{ text, at }>`。
 * @param options - `{ now, windowMs }`。
 * @returns 重叠率 `[0, 1]`；窗口内没有任何说过的话时返回 0。
 */
function overlapRatio(probe, spoken, options) {
	const now = typeof options.now === "number" ? options.now : Date.now();
	const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : ECHO_WINDOW_MS;
	if (probe.length === 0) return 0;

	/** 字符 → 剩余可用重数。 */
	const pool = new Map();
	for (const entry of spoken) {
		if (entry === null || typeof entry !== "object") continue;
		if (typeof entry.at === "number" && now - entry.at > windowMs) continue;
		for (const ch of normalizeForEcho(entry.text)) pool.set(ch, (pool.get(ch) ?? 0) + 1);
	}
	if (pool.size === 0) return 0;

	let used = 0;
	for (const ch of probe) {
		const left = pool.get(ch) ?? 0;
		if (left <= 0) continue;
		pool.set(ch, left - 1);
		used += 1;
	}
	return used / probe.length;
}

/**
 * 这个片段是不是一条打断提示词（`BARGE_CUES` 或 `BARGE_INTENTS` 整串命中）。
 *
 * 两类合起来问同一个问题：**"这句话短，但语义明确是打断"** ——
 * `BARGE_CUES` 是叫停正在念的，`BARGE_INTENTS` 是改口/重来/纠正。
 * 两者共用同一条豁免通道（`isBargeWorthy` 里的字数门槛），所以判据合一。
 *
 * 仅做**整串**比较（与 `small-talk.js` / `work-order.js` 同一纪律）：
 * 子串包含会让「停一下再继续查」被判成纯叫停，用户真正的语义丢失。
 *
 * @param text - 片段原文。
 * @returns 是否命中提示词表或意图表。
 */
export function isBargeCue(text) {
	const probe = normalizeForEcho(text);
	if (probe === "") return false;
	return [...BARGE_CUES, ...BARGE_INTENTS].some((cue) => normalizeForEcho(cue) === probe);
}

/**
 * 这个片段命中的是哪一类豁免（诊断用，便于区分"叫停"与"改口"）。
 *
 * @param text - 片段原文。
 * @returns `"cue"` / `"intent"` / `""`。
 */
export function bargeCueKind(text) {
	const probe = normalizeForEcho(text);
	if (probe === "") return "";
	if (BARGE_CUES.some((cue) => normalizeForEcho(cue) === probe)) return "cue";
	if (BARGE_INTENTS.some((cue) => normalizeForEcho(cue) === probe)) return "intent";
	return "";
}

/**
 * 这个片段够不够格打断（纯函数，判据集中在此，便于离线穷举）。
 *
 * @param text - 识别到的片段原文。
 * @param spoken - 助手最近说过的话 `Array<{ text, at }>`（`echoGuard.spoken`）。
 * @param options - `{ minChars, now, windowMs, overlapRatio }`。
 * @returns `{ worthy, reason, chars, ratio, cueKind }`。
 *   `reason` ∈ `"" | "empty" | "too-short" | "echo-ish" | "noise-filler"`；
 *   `cueKind` ∈ `"" | "cue" | "intent"`（走了哪一类豁免，诊断用）。
 *   `worthy === true` 时调用方才允许真的打断。
 */
export function isBargeWorthy(text, spoken, options = {}) {
	const minChars = Number.isFinite(options.minChars) ? Math.max(1, Math.floor(options.minChars)) : BARGE_MIN_CHARS;
	const limit = Number.isFinite(options.overlapRatio) ? options.overlapRatio : BARGE_OVERLAP_RATIO;
	const probe = normalizeForEcho(text);
	if (probe.length === 0) return { worthy: false, reason: "empty", chars: 0, ratio: 0, cueKind: "" };
	// 提示词（叫停）与意图词（改口）都豁免字数门槛，但**不豁免**重叠率 ——
	// 助手自己念到「停」被录回来时，重叠率会把它拦下（见 BARGE_CUES 的注释）。
	const cueKind = bargeCueKind(text);
	if (cueKind === "" && probe.length < minChars) {
		return { worthy: false, reason: "too-short", chars: probe.length, ratio: 0, cueKind: "" };
	}
	if (cueKind === "" && BARGE_NOISE_PHRASES.has(probe)) {
		return { worthy: false, reason: "noise-filler", chars: probe.length, ratio: 0, cueKind: "" };
	}
	const spokenList = Array.isArray(spoken) ? spoken : [];
	const ratio = overlapRatio(probe, spokenList, options);
	if (ratio >= limit) {
		return { worthy: false, reason: "echo-ish", chars: probe.length, ratio: Number(ratio.toFixed(3)), cueKind };
	}
	// 播报期防自停增强：抓「庭亭举头望明月」（连续回声子串占比 ≥55%）与「取各日期去战」（1–2 字同音错写回声）。
	if (probe.length >= 4 && spokenList.length > 0) {
		const now = typeof options.now === "number" ? options.now : Date.now();
		const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : ECHO_WINDOW_MS;
		const posLimit = probe.length >= 5 ? 0.65 : 0.75;
		for (const entry of spokenList) {
			if (entry === null || typeof entry !== "object") continue;
			if (typeof entry.at === "number" && now - entry.at > windowMs) continue;
			const cand = normalizeForEcho(entry.text);
			if (cand.length < 4) continue;
			const lcs = longestCommonSubstringLen(probe, cand);
			if (lcs >= 4 && lcs / probe.length >= 0.55) {
				return { worthy: false, reason: "echo-ish", chars: probe.length, ratio: Number((lcs / probe.length).toFixed(3)), cueKind };
			}
			const pos = positionalMatchRatio(probe, cand);
			if (pos >= posLimit) {
				return { worthy: false, reason: "echo-ish", chars: probe.length, ratio: Number(pos.toFixed(3)), cueKind };
			}
			// 拼音同音对齐：抓「会话里干」→「绘画里干」（4/4 拼音全中但字面仅 2/4）防止播报中途自停
			const pyLimit = probe.length >= 5 ? 0.75 : 0.85;
			const pyRatio = phoneticEchoRatio(probe, cand);
			if (pyRatio >= pyLimit) {
				return { worthy: false, reason: "echo-ish", chars: probe.length, ratio: Number(pyRatio.toFixed(3)), cueKind };
			}
		}
	}
	return { worthy: true, reason: "", chars: probe.length, ratio: Number(ratio.toFixed(3)), cueKind };
}
