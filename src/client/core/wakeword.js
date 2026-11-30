/**
 * 唤醒词匹配。
 *
 * ## 为什么不是"字符串包含"这么简单
 *
 * 语音识别给出的是**音**到**字**的猜测。用户说「小凤」，识别结果可能是
 * 「小风」「晓凤」「小枫」，甚至「小 凤」（中间多一个空格）。如果只比对
 * 字面量，唤醒率大概只有一半 —— 用户会认为"这东西坏了"。
 *
 * 所以做三件事：
 *   1. **归一化**：去空白、去标点、统一大小写，并保留「归一化下标 → 原文下标」
 *      的映射，这样切出"唤醒词之后的指令"时还能拿到原文（数字、英文不受损）。
 *   2. **同音别名**：别名表由配置提供（默认覆盖 `fèng` 的常见写法）。
 *   3. **位置策略**：支持"小凤，帮我看看"这种唤醒+指令一口气说完，
 *      由 `inline` 开关控制是否接受句中唤醒。
 *
 * ## 为什么不用 VAD/能量阈值做二次确认
 *
 * 那是另一个层次的事（判"有没有人在说话"），不该混进"说的是不是那个词"。
 * 混在一起后，调阈值会同时改变唤醒率和误唤醒率，两个指标互相牵制，
 * 永远调不好。
 */

/** 需要从归一化文本中剔除的字符：空白 + 中英文标点。 */
const NOISE = /[\s，。！？、；：,.!?;:"'“”‘’（）()《》【】\[\]{}…—\-_~`|/\\]/;

/**
 * 读音等价组（**只覆盖唤醒词「小凤」的两个音节**）。
 *
 * ## 为什么需要它（V2.4.2 真机诊断）
 *
 * V2.1 起识别完全内置，SenseVoice / Whisper 对「小凤」这种**两个字的短词**
 * 经常写出别的字：繁体「小鳳」、同音「晓峰」「小锋」「小奉」「小缝」
 * 「小蜂」「小封」…… 真机探针里这 7 种写法**全部唤不醒**。枚举别名表
 * 永远列不全（组合有几十种），所以改成按**音节**归一：把同音字映射成
 * 同一个 key，再比较 key。「小凤」与「晓峰」的 key 都是 `xiaofeng`。
 *
 * ## 为什么不把这张表推广成通用同音字典
 *
 * 那是另一个量级的工程，而且误唤醒风险会随表变大而暴涨（「小疯子」
 * 「小讽」都会变成唤醒词）。这里只收录**实测出现过的**高频写法，
 * 并且调用方还有两道闸：`fuzzy` 只在待机/休眠态启用、整段长度
 * 不得超过唤醒词长度 +1（详见 `findWake`）。
 *
 * 收字克制原则：只收与 `fèng` / `xiǎo` 同音且**字形无关**的常见字，
 * 不收「肖」「萧」这类虽同音但几乎不会被识别器写出来的生僻字。
 */
const HOMOPHONE_GROUPS = [
	{ key: "xiao", chars: "小晓曉筱孝校" },
	{ key: "feng", chars: "凤鳳鳯风風枫楓丰豐豊峰峯锋鋒奉缝縫蜂封俸逢疯瘋讽諷" },
];

/** 单字 → 音节 key 的查表（启动时建一次）。 */
const PHONETIC_MAP = new Map();
for (const group of HOMOPHONE_GROUPS) {
	for (const char of group.chars) PHONETIC_MAP.set(char, group.key);
}

/**
 * 把文本按音节归一化：命中读音组的字换成组 key，其余字原样保留（小写）。
 *
 * 保留未映射字是刻意的 —— 这样「小缝纫机」得到 `xiaofeng纫机`，
 * 与 `xiaofeng` 不相等，不会误命中；若把未映射字全丢掉就会误判。
 *
 * @param text - 已经过 `normalizeWithMap` 的文本。
 * @returns 音节 key 串。
 */
export function phoneticKey(text) {
	let out = "";
	for (const char of String(text ?? "")) {
		out += PHONETIC_MAP.get(char.toLowerCase()) ?? char.toLowerCase();
	}
	return out;
}

/**
 * 归一化文本，并返回下标映射。
 *
 * @param text - 原始文本。
 * @returns `{ normalized, map }`，`map[i]` 是 `normalized[i]` 在原文中的下标。
 */
export function normalizeWithMap(text) {
	const source = typeof text === "string" ? text : "";
	let normalized = "";
	const map = [];
	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i];
		if (NOISE.test(ch)) continue;
		normalized += ch.toLowerCase();
		map.push(i);
	}
	return { normalized, map };
}

/**
 * 在文本中查找唤醒词。
 *
 * @param text - 识别到的文本（可能是中间结果）。
 * @param options - `{ word, aliases, inline, fuzzy }`。
 *   `fuzzy` 为 true 时额外做**读音等价**匹配（把「小鳳」「晓峰」当成「小凤」）。
 *   只应由待机/休眠态传入 —— 唤醒后还开着会把正文里的同音词也剥掉。
 * @returns `{ hit, matched, rest, index, via }`：
 *   - `hit` 是否命中；
 *   - `matched` 命中的那个字面量（诊断用）；
 *   - `rest` 唤醒词之后的原文；
 *   - `index` 命中位置（归一化下标）；
 *   - `via` `"literal"` / `"homophone"`（诊断用，便于真机断言走的是哪条路）。
 */
export function findWake(text, options = {}) {
	const word = typeof options.word === "string" && options.word !== "" ? options.word : "小凤";
	const aliases = Array.isArray(options.aliases) ? options.aliases : [];
	const inline = options.inline !== false;
	const fuzzy = options.fuzzy === true;

	const { normalized, map } = normalizeWithMap(text);
	if (normalized === "") return { hit: false, matched: "", rest: "", index: -1, via: "" };

	// 长词优先：避免"小凤"先匹配掉"小凤凰"这类更长的候选。
	const candidates = [word, ...aliases]
		.filter((candidate) => typeof candidate === "string" && candidate !== "")
		.map((candidate) => ({ raw: candidate, key: normalizeWithMap(candidate).normalized }))
		.filter((candidate) => candidate.key !== "")
		.sort((a, b) => b.key.length - a.key.length);

	/** 由归一化下标算出命中后的原文余串。 */
	const restAfter = (endNormalized) => {
		const lastMapped = map[endNormalized - 1];
		const rest = typeof lastMapped === "number" ? String(text).slice(lastMapped + 1) : "";
		return rest.replace(/^[\s，。！？、；：,.!?;:]+/, "").trim();
	};

	for (const candidate of candidates) {
		const index = normalized.indexOf(candidate.key);
		if (index < 0) continue;
		// 非 inline 模式只接受句首唤醒：句中的"小凤"多半是在谈论它，
		// 不是在下指令，否则聊天里提到这个名字就会一直被唤醒。
		if (!inline && index > 1) continue;

		return {
			hit: true,
			matched: candidate.raw,
			rest: restAfter(index + candidate.key.length),
			index,
			via: "literal",
		};
	}

	// ── 读音等价兜底（V2.4.2）──────────────────────────────────────────
	//
	// 只在**精确匹配全部落空**时才走，且有两道闸防误唤醒：
	//   ① 调用方传 `fuzzy:true`（只有待机/休眠态会传）；
	//   ② 整段归一化文本长度 ≤ 唤醒词长度 +1（允许一个语气词，如「小凤啊」）。
	//      这道闸是必需的：否则「校风建设」「小缝纫机」都会被当成唤醒词
	//      —— 内置 ASR 对短句也会吐出这类正常中文，不能一见同音就唤醒。
	//
	// 判据取**前缀**：识别器把两个字写错时，后面通常不会再跟指令
	// （想带指令的人会说得更完整，那时精确匹配多半已经命中）。
	if (fuzzy) {
		const mainKey = phoneticKey(normalizeWithMap(word).normalized);
		for (const candidate of candidates) {
			const length = candidate.key.length;
			if (normalized.length > length + 1) continue;
			if (normalized.length < length) continue;
			if (phoneticKey(normalized.slice(0, length)) !== phoneticKey(candidate.key)) continue;
			return {
				hit: true,
				matched: candidate.raw,
				rest: restAfter(length),
				index: 0,
				via: "homophone",
			};
		}
	}

	return { hit: false, matched: "", rest: "", index: -1, via: "" };
}
