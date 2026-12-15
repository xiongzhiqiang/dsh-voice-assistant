/**
 * 回声抑制：识别到的话若"就是助手自己刚说的"，一律丢弃。
 *
 * ## 它防的是什么
 *
 * 这是"助手自说自话"的**声学入口**，闭环长这样：
 *
 * ```
 * 模型回答 ─▶ TTS 播报 ─▶ 扬声器出声
 *                  ▲              │
 *                  │              ▼
 *             提交给模型 ◀── 麦克风录到（自己念的话）
 * ```
 *
 * 一旦成环，助手就会一轮一轮地"回应自己"，看起来像自言自语、停不下来。
 * 三个环节都可能漏：Web Speech 的 `continuous` 模式会一直听；
 * `speechSynthesis.onend` 在音频真正放完前就可能触发；外放设备有余响。
 *
 * 光靠"播报时关麦"是不够的 —— 关麦只覆盖**播报期间**，
 * 而回声常出现在 `onend` 之后的那几百毫秒里。所以再加一道**文本级**防线：
 * 把助手最近说过的话记下来，识别结果要是跟它高度重合，就当回声丢掉。
 *
 * ## 判据为什么用"归一化包含"而不是精确相等
 *
 * 识别器转写自己念的话时，必然有字差：标点丢失、同音字替换
 * （"磁盘" → "词盘"）、断句合并。精确相等一条都挡不住。
 * 所以先把两边的标点、空白、常见同音字全部归一化，再做**双向包含**判断：
 * 转写里含（被归一化后的）原句、或原句含转写（只录到半句），都算回声。
 *
 * ## 为什么还要长度门槛
 *
 * 短文本会被大量误判："好"、"对"、"继续" 既是助手常说的，也是用户常说的。
 * 所以设一个最小长度（默认 4 个字符）：短句一律放行，宁可漏挡也不误杀
 * —— 误杀的代价是"用户说话没反应"，比偶尔的自说自话更让人困惑。
 */
import { ECHO_WINDOW_MS } from "./constants.js";

/** 判定为回声所需的最小归一化长度（字符）。低于此长度不参与比对。 */
const MIN_ECHO_LENGTH = 4;

/**
 * 零依赖中文拼音音节边界表（按 V8 / Chromium 内置 ICU `zh-Hans-CN-u-co-pinyin` 严格单调排序）：
 * 仅 1.2KB 即可把任意常用汉字在 O(log 400) 内映射为无调拼音（且结果缓存在 Map 中，后续 O(1)），
 * 专治 SenseVoice 录到自身回声时的多字同音错写（如「会话里干」→「绘画里干」「任务状态」→「人物装态」）。
 */
const PINYIN_BOUNDARIES = [
	["a", "啊"], ["ai", "哎"], ["an", "安"], ["ang", "肮"], ["ao", "凹"],
	["ba", "八"], ["bai", "掰"], ["ban", "班"], ["bang", "邦"], ["bao", "包"], ["bei", "卑"], ["ben", "奔"], ["beng", "崩"], ["bi", "逼"], ["bian", "边"], ["biao", "标"], ["bie", "憋"], ["bin", "宾"], ["bing", "冰"], ["bo", "拨"], ["bu", "哺"],
	["ca", "擦"], ["cai", "猜"], ["can", "参"], ["cang", "仓"], ["cao", "操"], ["ce", "册"], ["cen", "岑"], ["ceng", "蹭"], ["cha", "叉"], ["chai", "拆"], ["chan", "掺"], ["chang", "昌"], ["chao", "超"], ["che", "车"], ["chen", "尘"], ["cheng", "撑"], ["chi", "吃"], ["chong", "充"], ["chou", "抽"], ["chu", "初"], ["chuai", "揣"], ["chuan", "川"], ["chuang", "窗"], ["chui", "吹"], ["chun", "春"], ["chuo", "戳"], ["ci", "疵"], ["cong", "聪"], ["cou", "凑"], ["cu", "粗"], ["cuan", "汆"], ["cui", "崔"], ["cun", "村"], ["cuo", "搓"],
	["da", "搭"], ["dai", "呆"], ["dan", "丹"], ["dang", "当"], ["dao", "刀"], ["de", "德"], ["deng", "登"], ["di", "低"], ["dia", "嗲"], ["dian", "颠"], ["diao", "雕"], ["die", "爹"], ["ding", "丁"], ["diu", "丢"], ["dong", "东"], ["dou", "兜"], ["du", "督"], ["duan", "端"], ["dui", "堆"], ["dun", "敦"], ["duo", "多"],
	["e", "俄"], ["ei", "诶"], ["en", "恩"], ["er", "儿"],
	["fa", "发"], ["fan", "帆"], ["fang", "方"], ["fei", "飞"], ["fen", "分"], ["feng", "风"], ["fou", "缶"], ["fu", "夫"],
	["ga", "嘎"], ["gai", "该"], ["gan", "干"], ["gang", "刚"], ["gao", "高"], ["ge", "哥"], ["gei", "给"], ["gen", "根"], ["geng", "耕"], ["gong", "工"], ["gou", "勾"], ["gu", "姑"], ["gua", "瓜"], ["guai", "乖"], ["guan", "关"], ["guang", "光"], ["gui", "归"], ["gun", "滚"], ["guo", "锅"],
	["ha", "哈"], ["hai", "嗨"], ["han", "酣"], ["hang", "夯"], ["hao", "蒿"], ["he", "喝"], ["hei", "黑"], ["hen", "痕"], ["heng", "哼"], ["hong", "轰"], ["hou", "侯"], ["hu", "呼"], ["hua", "花"], ["huai", "怀"], ["huan", "欢"], ["huang", "慌"], ["hui", "灰"], ["hun", "昏"], ["huo", "豁"],
	["ji", "击"], ["jia", "加"], ["jian", "坚"], ["jiang", "江"], ["jiao", "交"], ["jie", "阶"], ["jin", "斤"], ["jing", "京"], ["jiong", "窘"], ["jiu", "纠"], ["ju", "居"], ["juan", "捐"], ["jue", "撅"], ["jun", "军"],
	["ka", "咖"], ["kai", "开"], ["kan", "刊"], ["kang", "康"], ["kao", "尻"], ["ke", "科"], ["ken", "肯"], ["keng", "坑"], ["kong", "空"], ["kou", "抠"], ["ku", "哭"], ["kua", "夸"], ["kuai", "块"], ["kuan", "宽"], ["kuang", "筐"], ["kui", "亏"], ["kun", "昆"], ["kuo", "扩"],
	["la", "拉"], ["lai", "来"], ["lan", "兰"], ["lang", "狼"], ["lao", "捞"], ["le", "勒"], ["lei", "雷"], ["leng", "棱"], ["li", "哩"], ["lia", "俩"], ["lian", "连"], ["liang", "良"], ["liao", "撩"], ["lie", "列"], ["lin", "林"], ["ling", "伶"], ["liu", "溜"], ["long", "龙"], ["lou", "楼"], ["lu", "撸"], ["lv", "驴"], ["luan", "孪"], ["lue", "略"], ["lun", "抡"], ["luo", "罗"],
	["ma", "妈"], ["mai", "埋"], ["man", "蛮"], ["mang", "忙"], ["mao", "猫"], ["me", "么"], ["mei", "枚"], ["men", "闷"], ["meng", "蒙"], ["mi", "眯"], ["mian", "棉"], ["miao", "苗"], ["mie", "咩"], ["min", "民"], ["ming", "名"], ["miu", "谬"], ["mo", "摸"], ["mou", "谋"], ["mu", "母"],
	["na", "拿"], ["nai", "乃"], ["nan", "南"], ["nang", "囊"], ["nao", "挠"], ["ne", "呢"], ["nei", "内"], ["nen", "嫩"], ["neng", "能"], ["ni", "妮"], ["nian", "拈"], ["niang", "娘"], ["niao", "鸟"], ["nie", "捏"], ["nin", "您"], ["ning", "宁"], ["niu", "牛"], ["nong", "农"], ["nu", "奴"], ["nv", "女"], ["nuan", "暖"], ["nue", "虐"], ["nuo", "挪"],
	["o", "哦"], ["ou", "欧"],
	["pa", "趴"], ["pai", "拍"], ["pan", "潘"], ["pang", "乓"], ["pao", "抛"], ["pei", "胚"], ["pen", "喷"], ["peng", "烹"], ["pi", "批"], ["pian", "偏"], ["piao", "飘"], ["pie", "撇"], ["pin", "拼"], ["ping", "乒"], ["po", "坡"], ["pou", "剖"], ["pu", "扑"],
	["qi", "七"], ["qia", "掐"], ["qian", "千"], ["qiang", "枪"], ["qiao", "敲"], ["qie", "切"], ["qin", "亲"], ["qing", "青"], ["qiong", "穷"], ["qiu", "丘"], ["qu", "区"], ["quan", "圈"], ["que", "缺"], ["qun", "群"],
	["ran", "然"], ["rang", "嚷"], ["rao", "饶"], ["re", "惹"], ["ren", "人"], ["reng", "扔"], ["ri", "日"], ["rong", "荣"], ["rou", "柔"], ["ru", "如"], ["ruan", "软"], ["rui", "锐"], ["run", "闰"], ["ruo", "若"],
	["sa", "撒"], ["sai", "腮"], ["san", "三"], ["sang", "桑"], ["sao", "骚"], ["se", "色"], ["sen", "森"], ["seng", "僧"], ["sha", "杀"], ["shai", "筛"], ["shan", "山"], ["shang", "商"], ["shao", "烧"], ["she", "奢"], ["shen", "申"], ["sheng", "升"], ["shi", "尸"], ["shou", "收"], ["shu", "书"], ["shua", "刷"], ["shuai", "衰"], ["shuan", "栓"], ["shuang", "双"], ["shui", "水"], ["shun", "顺"], ["shuo", "说"], ["si", "司"], ["song", "松"], ["sou", "搜"], ["su", "苏"], ["suan", "酸"], ["sui", "虽"], ["sun", "孙"], ["suo", "唆"],
	["ta", "他"], ["tai", "胎"], ["tan", "贪"], ["tang", "汤"], ["tao", "涛"], ["te", "特"], ["teng", "疼"], ["ti", "梯"], ["tian", "天"], ["tiao", "挑"], ["tie", "贴"], ["ting", "厅"], ["tong", "通"], ["tou", "偷"], ["tu", "突"], ["tuan", "湍"], ["tui", "推"], ["tun", "吞"], ["tuo", "托"],
	["wa", "挖"], ["wai", "歪"], ["wan", "弯"], ["wang", "汪"], ["wei", "威"], ["wen", "温"], ["weng", "翁"], ["wo", "窝"], ["wu", "乌"],
	["xi", "西"], ["xia", "瞎"], ["xian", "先"], ["xiang", "香"], ["xiao", "消"], ["xie", "些"], ["xin", "心"], ["xing", "星"], ["xiong", "胸"], ["xiu", "休"], ["xu", "虚"], ["xuan", "宣"], ["xue", "靴"], ["xun", "勋"],
	["ya", "丫"], ["yan", "烟"], ["yang", "央"], ["yao", "腰"], ["ye", "耶"], ["yi", "一"], ["yin", "因"], ["ying", "英"], ["yo", "哟"], ["yong", "拥"], ["you", "优"], ["yu", "迂"], ["yuan", "冤"], ["yue", "约"], ["yun", "晕"],
	["za", "匝"], ["zai", "灾"], ["zan", "簪"], ["zang", "脏"], ["zao", "遭"], ["ze", "则"], ["zei", "贼"], ["zen", "怎"], ["zeng", "增"], ["zha", "扎"], ["zhai", "摘"], ["zhan", "占"], ["zhang", "张"], ["zhao", "招"], ["zhe", "遮"], ["zhen", "真"], ["zheng", "争"], ["zhi", "之"], ["zhong", "中"], ["zhou", "州"], ["zhu", "朱"], ["zhua", "抓"], ["zhuai", "拽"], ["zhuan", "专"], ["zhuang", "装"], ["zhui", "追"], ["zhun", "准"], ["zhuo", "捉"], ["zi", "资"], ["zong", "宗"], ["zou", "邹"], ["zu", "租"], ["zuan", "钻"], ["zui", "嘴"], ["zun", "尊"], ["zuo", "作"],
];

let pinyinCollator = null;
const pinyinCache = new Map();

function getPinyinCollator() {
	if (pinyinCollator !== null) return pinyinCollator;
	try {
		pinyinCollator = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
	} catch {
		pinyinCollator = false;
	}
	return pinyinCollator;
}

/** 归一模糊音（平翘舌与前后鼻音），提升同音/近音回声召回率。 */
function fuzzyPhonetic(syllable) {
	return syllable
		.replace(/^zh/, "z")
		.replace(/^ch/, "c")
		.replace(/^sh/, "s")
		.replace(/ing$/, "in")
		.replace(/eng$/, "en")
		.replace(/ang$/, "an");
}

/** 单字转模糊拼音音节（结果永久缓存，热点路径 O(1)）。 */
function charToPhonetic(ch) {
	if (!/\p{Script=Han}/u.test(ch)) return ch;
	const cached = pinyinCache.get(ch);
	if (cached !== undefined) return cached;
	const collator = getPinyinCollator();
	if (!collator) return ch;
	let lo = 0;
	let hi = PINYIN_BOUNDARIES.length - 1;
	let ans = 0;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (collator.compare(PINYIN_BOUNDARIES[mid][1], ch) <= 0) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	const key = fuzzyPhonetic(PINYIN_BOUNDARIES[ans][0]);
	if (pinyinCache.size < 8192) pinyinCache.set(ch, key);
	return key;
}

/** 将归一化串转为等长的拼音音节序列。 */
export function toPhoneticTokens(norm) {
	if (typeof norm !== "string" || norm.length === 0) return [];
	const out = [];
	for (const ch of norm) out.push(charToPhonetic(ch));
	return out;
}

/**
 * 拼音级局部位置对齐相似度：
 * 即使 SenseVoice 把「会话里干」写成「绘画里干」（字面 50% 重叠），
 * 拼音序列 `hui-hua-li-gan` 与 `hui-hua-li-gan` 仍是 100% 命中。
 */
export function phoneticEchoRatio(probe, candidate) {
	if (!probe || !candidate || probe.length < 4 || candidate.length < 4) return 0;
	const p = toPhoneticTokens(probe);
	const c = toPhoneticTokens(candidate);
	const pLen = p.length;
	const cLen = c.length;
	if (pLen < 4 || cLen < 4) return 0;
	let best = 0;
	const startMin = -1;
	const startMax = Math.max(0, cLen - pLen + 1);
	for (let off = startMin; off <= startMax; off += 1) {
		let hits = 0;
		for (let i = 0; i < pLen; i += 1) {
			const j = off + i;
			if (j < 0 || j >= cLen) continue;
			if (p[i] === c[j]) hits += 1;
		}
		const ratio = hits / pLen;
		if (ratio > best) {
			best = ratio;
			if (best >= 1) return 1;
		}
	}
	return best;
}

/** 拼音级精确连续子数组包含判断（用于无标点混录同音前缀/后缀剥离）。 */
function phoneticContainsSlice(candTokens, sliceTokens) {
	const sLen = sliceTokens.length;
	const cLen = candTokens.length;
	if (sLen === 0 || sLen > cLen) return false;
	outer: for (let i = 0; i <= cLen - sLen; i += 1) {
		for (let j = 0; j < sLen; j += 1) {
			if (candTokens[i + j] !== sliceTokens[j]) continue outer;
		}
		return true;
	}
	return false;
}

/**
 * 常见同音/近音混淆对（识别器转写时的典型错法）。
 *
 * 只收"高频且字形不同"的：形近字本身已被下面的字符归一化覆盖，
 * 这里补的是**读音相同但写法无关**的情况。
 */
const HOMOPHONE_PAIRS = [
	["文件夹", "文件加"],
	["重启", "从启"],
	["登录", "登陆"],
	["部署", "布署"],
	["报错", "报措"],
	["代码", "待码"],
	["内存", "内层"],
	// 盘符：中文识别几乎必然把字母盘符写成汉字，且写法不统一。
	// 这组在排障"自己念完又自己答"时命中率很高 —— 助手念"D 盘"，
	// 麦克风录回来成了"词盘/地盘/第盘"，不归一化就判成两句话，
	// 回声照样被提交上去。
	//
	// 注意「词盘」这类变体是**有歧义**的（也可能是"磁盘"的误写）。
	// 一个变体只能指向一个规范形，否则后写的会覆盖先写的；
	// 这里按"盘符误写更常见"取舍，牺牲一点"磁盘"的召回。
	["d盘", "词盘"],
	["d盘", "地盘"],
	["d盘", "第盘"],
	["c盘", "西盘"],
	["e盘", "一盘"],
];

/**
 * 归一化：去标点空白符号、统一小写、抹平常见同音错写。
 *
 * @param text - 原始文本。
 * @returns 归一化后的字符串（可能为空串）。
 */
export function normalizeForEcho(text) {
	if (typeof text !== "string") return "";
	let out = text.toLowerCase();
	for (const [canonical, variant] of HOMOPHONE_PAIRS) {
		out = out.split(variant).join(canonical);
	}
	// 去掉所有非字母数字与汉字（标点、空白、符号都不承载语义，
	// 而识别器恰恰最爱丢标点、加空白）。
	out = out.replace(/[^\p{Script=Han}a-z0-9]/gu, "");
	return out;
}

/** 多重集合字符重叠率（抗同音错字，同时防复读虚高）。 */
function multisetOverlapRatio(probe, candidate) {
	if (probe.length === 0 || candidate.length === 0) return 0;
	const pool = new Map();
	for (const ch of candidate) pool.set(ch, (pool.get(ch) ?? 0) + 1);
	let matched = 0;
	for (const ch of probe) {
		const left = pool.get(ch) ?? 0;
		if (left <= 0) continue;
		pool.set(ch, left - 1);
		matched += 1;
	}
	return matched / probe.length;
}

/**
 * 归一化文本的同时保留每个归一化字符在原文中的起止索引，
 * 用于在无标点混录（如「庭亭举头望明月」「举头望明月换一个」）时精准剥离回声前/后缀。
 */
function normalizeWithMap(raw) {
	const text = typeof raw === "string" ? raw : "";
	let norm = "";
	const starts = [];
	const ends = [];
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		const lower = ch.toLowerCase();
		if (/[\p{Script=Han}a-z0-9]/u.test(lower)) {
			norm += lower;
			starts.push(i);
			ends.push(i + 1);
		}
	}
	return { norm, starts, ends };
}

/** 最长公共连续子串长度（抓「庭亭举头望明月」「我活儿是干不完的」这类连续回声片段）。 */
export function longestCommonSubstringLen(a, b) {
	if (!a || !b || a.length === 0 || b.length === 0) return 0;
	const n = a.length;
	const m = b.length;
	let best = 0;
	let prev = new Uint16Array(m + 1);
	let curr = new Uint16Array(m + 1);
	for (let i = 1; i <= n; i += 1) {
		const ca = a.charCodeAt(i - 1);
		curr.fill(0);
		for (let j = 1; j <= m; j += 1) {
			if (ca === b.charCodeAt(j - 1)) {
				const v = prev[j - 1] + 1;
				curr[j] = v;
				if (v > best) best = v;
			}
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return best;
}

/**
 * 局部保序位置对齐相似度（抓「取个日期去占」→「取各日期去战」、「总结调研这些」→「总结表研这些」
 * 这类 1–2 字同音错写回声，同时不误伤顺序无关的正常新指令）。
 */
export function positionalMatchRatio(probe, candidate) {
	if (!probe || !candidate || probe.length < 4 || candidate.length < 4) return 0;
	const pLen = probe.length;
	const cLen = candidate.length;
	let best = 0;
	// 在 candidate 上按等长滑动窗口（允许 ±1 字符偏移）计算位置一致率
	const startMin = -1;
	const startMax = Math.max(0, cLen - pLen + 1);
	for (let off = startMin; off <= startMax; off += 1) {
		let hits = 0;
		for (let i = 0; i < pLen; i += 1) {
			const j = off + i;
			if (j < 0 || j >= cLen) continue;
			if (probe.charCodeAt(i) === candidate.charCodeAt(j)) {
				hits += 1;
			} else if (j + 1 < cLen && probe.charCodeAt(i) === candidate.charCodeAt(j + 1) && i + 1 < pLen && probe.charCodeAt(i + 1) !== candidate.charCodeAt(j + 1)) {
				// 兼容单字漏字/多字偏移
				hits += 0.5;
			}
		}
		const ratio = hits / pLen;
		if (ratio > best) best = ratio;
	}
	return best;
}

/**
 * 在最近说过的话中查找与 `probe` 前缀或后缀匹配的最长连续回声段（字面 + 拼音同音双检）。
 */
function findContiguousEdgeEcho(norm, candidates, minEdgeLen) {
	let bestPrefix = 0;
	let bestSuffix = 0;
	const normPhonetic = norm.length >= 4 ? toPhoneticTokens(norm) : null;
	for (const cand of candidates) {
		if (cand.length < minEdgeLen) continue;
		// 字面前缀回声
		for (let len = norm.length; len >= Math.max(minEdgeLen, bestPrefix + 1); len -= 1) {
			if (cand.includes(norm.slice(0, len))) {
				bestPrefix = len;
				break;
			}
		}
		// 字面后缀回声：如「庭亭举头望明月」尾部「举头望明月」
		for (let len = norm.length; len >= Math.max(minEdgeLen, bestSuffix + 1); len -= 1) {
			if (cand.includes(norm.slice(norm.length - len))) {
				bestSuffix = len;
				break;
			}
		}
		// 拼音同音连续前/后缀回声（≥4 字，如「绘画里干帮我查切片」剥掉同音前缀「绘画里干」）
		if (normPhonetic !== null && cand.length >= 4) {
			const candPhonetic = toPhoneticTokens(cand);
			for (let len = normPhonetic.length; len >= Math.max(4, bestPrefix + 1); len -= 1) {
				if (phoneticContainsSlice(candPhonetic, normPhonetic.slice(0, len))) {
					bestPrefix = len;
					break;
				}
			}
			for (let len = normPhonetic.length; len >= Math.max(4, bestSuffix + 1); len -= 1) {
				if (phoneticContainsSlice(candPhonetic, normPhonetic.slice(normPhonetic.length - len))) {
					bestSuffix = len;
					break;
				}
			}
		}
	}
	return { bestPrefix, bestSuffix };
}

/**
 * 若转写文本头部或尾部混入了助手刚念的回声：
 *   - 剩余部分是有效用户插话（≥4 字，或命中 `keepShort` 回调如「停一下」），则剥离回声并保留用户正文；
 *   - 若剥离后已无实义正文（如「我活儿是干不完的」剩「我」、「庭亭举头望明月」剩「庭亭」且回声占比 ≥ 50%），
 *     返回 `{ stripped: true, text: "" }`，通知调用方整段按回声丢弃。
 *
 * @param transcript - 识别结果。
 * @param spoken - 最近说过的话。
 * @param options - `{ now, windowMs, strictTail?, keepShort? }`。
 * @returns `{ stripped, text }`。
 */
export function stripMixedEcho(transcript, spoken, options = {}) {
	const raw = typeof transcript === "string" ? transcript.trim() : "";
	if (raw === "" || !Array.isArray(spoken) || spoken.length === 0) return { stripped: false, text: raw };
	const now = typeof options.now === "number" ? options.now : Date.now();
	const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : ECHO_WINDOW_MS;
	const keepShort = typeof options.keepShort === "function" ? options.keepShort : null;
	const minEdgeLen = options.strictTail === true ? 3 : 4;

	const candidates = [];
	for (const entry of spoken) {
		if (entry === null || typeof entry !== "object") continue;
		if (typeof entry.at === "number" && now - entry.at > windowMs) continue;
		const cand = normalizeForEcho(entry.text);
		if (cand.length >= 2) candidates.push(cand);
	}
	if (candidates.length === 0) return { stripped: false, text: raw };

	// 阶段 A：按句末/停顿标点切分，剥离整段回声分句（前缀/后缀/中段）。
	const parts = raw.split(/(?<=[，。！？、；,.!?;])\s*/).map((p) => p.trim()).filter(Boolean);
	let working = raw;
	let removedByClause = false;
	if (parts.length >= 2) {
		const kept = [];
		for (const part of parts) {
			const norm = normalizeForEcho(part);
			if (norm.length === 0) continue;
			let isEchoPart = false;
			if (norm.length >= 2) {
				for (const cand of candidates) {
					if (
						cand.includes(norm) ||
						(norm.length >= 4 && multisetOverlapRatio(norm, cand) >= 0.72) ||
						(norm.length >= 5 && positionalMatchRatio(norm, cand) >= 0.65)
					) {
						isEchoPart = true;
						break;
					}
				}
			}
			if (isEchoPart) {
				removedByClause = true;
			} else {
				kept.push(part);
			}
		}
		if (removedByClause) {
			working = kept.join("").trim();
			const restNorm = normalizeForEcho(working);
			if (restNorm.length === 0) return { stripped: true, text: "" };
			if (restNorm.length >= 4 || (keepShort && keepShort(working))) {
				// 继续进入阶段 B，防止保留分句的边缘仍粘着无标点回声尾音
			} else {
				// 剩余不足 4 字且不是明确打断词：若是纯残渣（≤2 字）直接判全回声，否则原样交给后续闸
				const origLen = normalizeForEcho(raw).length;
				if (origLen >= 4 && restNorm.length <= 2) return { stripped: true, text: "" };
				return { stripped: false, text: raw };
			}
		}
	}

	// 阶段 B：无标点连续回声前/后缀剥离（抓「庭亭举头望明月」「我活儿是干不完的」「举头望明月换一个」）。
	const mapped = normalizeWithMap(working);
	if (mapped.norm.length >= minEdgeLen) {
		const { bestPrefix, bestSuffix } = findContiguousEdgeEcho(mapped.norm, candidates, minEdgeLen);
		const totalLen = mapped.norm.length;
		let cutStart = 0;
		let cutEnd = totalLen;
		if (bestPrefix >= minEdgeLen && bestPrefix >= bestSuffix) {
			cutStart = bestPrefix;
		} else if (bestSuffix >= minEdgeLen) {
			cutEnd = totalLen - bestSuffix;
		}
		if (cutStart > 0 || cutEnd < totalLen) {
			const removedChars = cutStart + (totalLen - cutEnd);
			if (cutStart >= cutEnd) {
				return { stripped: true, text: "" };
			}
			const sliceStart = mapped.starts[cutStart];
			const sliceEnd = mapped.ends[cutEnd - 1];
			const rest = working.slice(sliceStart, sliceEnd).replace(/^[，。！？、；,.!?;:\s]+|[，。！？、；,.!?;:\s]+$/g, "").trim();
			const restLen = normalizeForEcho(rest).length;
			if (restLen === 0) return { stripped: true, text: "" };
			// 剥掉回声后仅剩 1–2 字残渣且回声占原句 ≥50%（非合法短打断词）→ 整段视作回声丢弃
			if (restLen < 3 && removedChars / totalLen >= 0.5 && !(keepShort && keepShort(rest))) {
				return { stripped: true, text: "" };
			}
			if (restLen >= 3 || (keepShort && keepShort(rest))) {
				return { stripped: true, text: rest };
			}
		}
	}

	if (removedByClause) {
		return { stripped: true, text: working };
	}
	return { stripped: false, text: raw };
}

/**
 * 判断一段转写是否是"回声"。
 *
 * @param transcript - 识别结果。
 * @param spoken - 最近说过的话：`Array<{ text, at }>`（`at` 为时间戳）。
 * @param options - `{ now, windowMs, minLength, fuzzy }`。
 * @returns `{ echo, matched }`；`matched` 是命中的那条原话（便于排障）。
 */
export function detectEcho(transcript, spoken, options = {}) {
	const now = typeof options.now === "number" ? options.now : Date.now();
	const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : ECHO_WINDOW_MS;
	const minLength = Number.isFinite(options.minLength) ? options.minLength : MIN_ECHO_LENGTH;
	const fuzzy = options.fuzzy !== false;

	const probe = normalizeForEcho(transcript);
	if (probe.length < minLength) return { echo: false, matched: "" };

	const pool = new Map();
	let latestMatched = "";
	for (const entry of spoken) {
		if (entry === null || typeof entry !== "object") continue;
		if (typeof entry.at === "number" && now - entry.at > windowMs) continue;
		const candidate = normalizeForEcho(entry.text);
		if (candidate.length < minLength) continue;
		// 双向包含：只录到半句（原句含转写）也算回声。
		if (candidate.includes(probe) || probe.includes(candidate)) {
			return { echo: true, matched: String(entry.text).slice(0, 80) };
		}
		if (fuzzy && probe.length >= 4) {
			// 1) 多重集合高重叠（单字同音误差如「查询」→「查寻」）
			if (multisetOverlapRatio(probe, candidate) >= 0.72) {
				return { echo: true, matched: String(entry.text).slice(0, 80) };
			}
			// 2) 连续回声子串占比高（如「庭亭举头望明月」含 5 字连续原文「举头望明月」占 71%）
			const lcs = longestCommonSubstringLen(probe, candidate);
			if (lcs >= 4 && lcs / probe.length >= 0.55) {
				return { echo: true, matched: String(entry.text).slice(0, 80) };
			}
			// 3) 局部保序位置对齐（抓 1–2 字同音错写，如「取个日期去占」→「取各日期去战」）
			const posThreshold = probe.length >= 5 ? 0.65 : 0.75;
			if (positionalMatchRatio(probe, candidate) >= posThreshold) {
				return { echo: true, matched: String(entry.text).slice(0, 80) };
			}
			// 4) 中文拼音同音对齐（抓多字同音错写，如「会话里干」→「绘画里干」「任务状态」→「人物装态」）
			const pyThreshold = probe.length >= 5 ? 0.75 : 0.85;
			if (phoneticEchoRatio(probe, candidate) >= pyThreshold) {
				return { echo: true, matched: String(entry.text).slice(0, 80) };
			}
		}
		for (const ch of candidate) pool.set(ch, (pool.get(ch) ?? 0) + 1);
		latestMatched = String(entry.text).slice(0, 80);
	}
	// 跨分句拼在一起的回声（连续两句播报被录成一段）
	if (fuzzy && probe.length >= 6 && pool.size > 0) {
		let used = 0;
		for (const ch of probe) {
			const left = pool.get(ch) ?? 0;
			if (left <= 0) continue;
			pool.set(ch, left - 1);
			used += 1;
		}
		if (used / probe.length >= 0.78) {
			return { echo: true, matched: latestMatched };
		}
	}
	return { echo: false, matched: "" };
}

/**
 * 回声抑制器：维护"助手最近说过什么"的滑动窗口。
 *
 * 做成类而不是裸函数，是因为需要**跨调用累积**状态；同时把时间源与
 * 窗口长度做成参数，方便测试里直接构造而非依赖真实时钟。
 */
export class EchoGuard {
	/**
	 * @param options - `{ windowMs, minLength, now }`。
	 */
	constructor(options = {}) {
		this.windowMs = Number.isFinite(options.windowMs) ? options.windowMs : ECHO_WINDOW_MS;
		this.minLength = Number.isFinite(options.minLength) ? options.minLength : MIN_ECHO_LENGTH;
		this.now = typeof options.now === "function" ? options.now : () => Date.now();
		/** 最近说过的话（按时间升序，只保留窗口内的）。 */
		this.spoken = [];
		/** 诊断：被拦下的回声次数与最近一条。 */
		this.suppressed = 0;
		this.lastSuppressed = "";
	}

	/**
	 * 记下助手刚说（或即将说）的一段话。
	 * @param text - 播报的文本（建议传**清洗后**的实际朗读文本）。
	 */
	remember(text) {
		const value = typeof text === "string" ? text.trim() : "";
		if (value === "") return;
		this.spoken.push({ text: value, at: this.now() });
		this.prune();
	}

	/**
	 * 判断并消费一段转写。
	 *
	 * @param transcript - 识别结果。
	 * @returns `{ echo, matched }`；`echo === true` 时调用方必须丢弃该段。
	 */
	check(transcript, options = {}) {
		const result = detectEcho(transcript, this.spoken, {
			now: this.now(),
			windowMs: this.windowMs,
			minLength: this.minLength,
			fuzzy: options?.fuzzy !== false,
		});
		if (result.echo) {
			this.suppressed += 1;
			this.lastSuppressed = String(transcript).slice(0, 80);
		}
		return result;
	}

	/** 丢弃超出窗口的记录。 */
	prune() {
		const now = this.now();
		this.spoken = this.spoken.filter((entry) => now - entry.at <= this.windowMs);
	}

	/** 清空（停止语音 / 用户手动休眠时调用）。 */
	reset() {
		this.spoken = [];
	}

	/** 诊断快照。 */
	inspect() {
		return {
			tracked: this.spoken.length,
			suppressed: this.suppressed,
			lastSuppressed: this.lastSuppressed,
			windowMs: this.windowMs,
			minLength: this.minLength,
		};
	}
}
