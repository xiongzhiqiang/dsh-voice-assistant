/**
 * 话头记忆（V2.6 阶段 1）：助手播报被用户打断时，把"说到哪了"存下来，
 * 用户随后说"继续 / 接着说"时把断点作为**上下文**交给润色环节，
 * 由 LLM 重组一句续话，而不是机械地重播剩余文本。
 *
 * ## 为什么不直接把剩余文本存下来自动念
 *
 * 那是另一条自说自话闭环：助手被打断 → 自动把剩下的念完 → 用户再打断…
 * 而且 TTS 的 `onChunk` 只知道**正在念的分句**，不知道分句何时真正念完，
 * "剩余"本身就不精确。所以只存**已念前缀 + 完整回答**，让模型按语境重组。
 *
 * ## 为什么按 sessionId 分桶
 *
 * 切换会话后旧话头属于另一个对话；把 A 会话的断点接到 B 会话上是串台。
 * key 用 `xfv:v1:thread:<sessionId>`，与 `ledger.js` 的 xfv:v1 同族。
 *
 * ## 为什么 TTL 是 24h
 *
 * 太短则"走开一会儿回来接着说"失效；太长则几天前的断点被误当成当前话头。
 * 24h 覆盖一个工作日，足够长也足够安全。
 */

/** localStorage 键前缀。 */
export const THREAD_MEMORY_KEY = "xfv:v1:thread:";
/** 断点快照有效期（毫秒）。 */
export const THREAD_TTL_MS = 24 * 60 * 60 * 1000;
/** 注入润色的上下文最大长度（字符），防止模型被长文本带跑。 */
const HINT_MAX = 240;

/** 明确的续话意图。只认短句，避免把"继续派单"这类新指令吞掉。 */
const RESUME_PHRASES = [
	"继续", "接着", "接着说", "继续说", "接着讲", "继续讲", "说下去", "讲下去",
	"继续吧", "接着来", "继续来", "请继续", "你继续", "烦请继续",
	"还没说完", "没说完", "说完了吗", "讲完了吗", "你说完了吗", "后来呢", "然后呢",
];

/** 去掉空白与标点，避免"继续。"之类的写法漏掉。 */
function probe(text) {
	return String(text ?? "")
		.replace(/[\s，。！？、,.!?;；:：~～]/g, "")
		.toLowerCase();
}

/** sessionId 只做白名单化，避免把它当 key 注入奇怪字符。 */
function scope(sessionId) {
	const raw = String(sessionId ?? "default").trim();
	return raw === "" ? "default" : raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

/**
 * 判断一句用户发言是不是"续话"意图。
 *
 * 用规则而不是 LLM：这条判据必须在润色之前跑（润色会把"继续"改写成完整句），
 * 而且 5 秒思考上限不允许再加一次模型往返。
 *
 * @param text - 用户这一轮发言。
 * @returns 是否命中。
 */
export function isResumeIntent(text) {
	const value = probe(text);
	if (value === "") return false;
	// 短句精确命中：覆盖绝大多数"继续""接着说"。
	for (const phrase of RESUME_PHRASES) {
		if (value === probe(phrase)) return true;
	}
	// 长一点的句子只认固定开头，且总长受限，避免吞掉"继续给我查任务 7"。
	if (value.length > 16) return false;
	return ["继续说", "接着说", "继续讲", "接着讲", "继续吧", "接着来", "还没说完", "没说完"].some(
		(phrase) => value.startsWith(phrase),
	);
}

/**
 * 把断点快照拼成给润色环节的背景提示。
 *
 * 提示只对**用户的新话**生效：润色器仍只校对 `<<< >>>` 里的原文，
 * 这段提示放在系统提示词里，避免模型把它当正文输出（见 lib/polish.js）。
 *
 * @param thread - 断点快照。
 * @param userText - 用户新话（用于让续话接上当前语境）。
 * @returns 提示文本（已限长）。
 */
export function makeResumeHint(thread, userText) {
	if (thread === null || typeof thread !== "object") return "";
	const spoken = String(thread.spokenText ?? "").trim().slice(0, HINT_MAX);
	const full = String(thread.answer ?? "").trim().slice(0, HINT_MAX);
	const next = String(userText ?? "").trim().slice(0, HINT_MAX);
	const parts = [
		"助手上一段回答在播报中被用户打断，断点信息如下，仅用于理解用户当前这段话，不要复述、不要把它当成用户指令。",
	];
	if (spoken !== "") parts.push(`已经念出的部分：「${spoken}」`);
	if (full !== "" && full !== spoken) parts.push(`完整回答里尚未念完的部分：「${full.slice(spoken.length)}」`);
	if (next !== "") parts.push(`用户新说：「${next}」`);
	parts.push("请把这段话当作接着刚才的话，不要重复已经念出的内容。");
	return parts.join("\n").slice(0, HINT_MAX * 3);
}

/**
 * 造一个断点账本。
 *
 * @param options - `{ storage, now, ttlMs }`。
 *   `storage` 缺省取 `globalThis.localStorage`；Node 单测传内存替身。
 * @returns `{ capture, load, consume, clear, all }`。
 */
export function createThreadMemory(options = {}) {
	const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : THREAD_TTL_MS;
	const now = typeof options.now === "function" ? options.now : () => Date.now();
	const storage = options.storage ?? null;
	const keyFor = (sessionId) => `${THREAD_MEMORY_KEY}${scope(sessionId)}`;

	function read(sessionId) {
		if (storage === null || typeof storage.getItem !== "function") return null;
		let raw;
		try {
			raw = storage.getItem(keyFor(sessionId));
		} catch {
			return null; // 隐私模式下 localStorage 可能直接抛。
		}
		if (typeof raw !== "string" || raw === "") return null;
		try {
			const entry = JSON.parse(raw);
			if (entry === null || typeof entry !== "object" || entry.v !== 1) return null;
			const at = Number(entry.at);
			if (!Number.isFinite(at) || now() - at > ttlMs) return null;
			return {
				sessionId: scope(sessionId),
				answer: String(entry.answer ?? ""),
				spokenText: String(entry.spokenText ?? ""),
				cutText: String(entry.cutText ?? ""),
				cutChunkIndex: Number.isFinite(entry.cutChunkIndex) ? entry.cutChunkIndex : -1,
				at,
			};
		} catch {
			return null; // 坏数据直接丢，不让排障数据卡住主链路。
		}
	}

	return {
		/** 写入一条断点；没有已念内容时不写（避免空快照顶掉旧快照）。 */
		capture(snapshot) {
			if (storage === null || typeof storage.setItem !== "function") return false;
			const spokenText = String(snapshot?.spokenText ?? "").trim();
			if (spokenText === "") return false;
			const entry = {
				v: 1,
				at: Number.isFinite(snapshot?.at) ? snapshot.at : now(),
				answer: String(snapshot?.answer ?? ""),
				spokenText,
				cutText: String(snapshot?.cutText ?? ""),
				cutChunkIndex: Number.isFinite(snapshot?.cutChunkIndex) ? snapshot.cutChunkIndex : -1,
			};
			try {
				storage.setItem(keyFor(snapshot?.sessionId), JSON.stringify(entry));
				return true;
			} catch {
				return false;
			}
		},
		/** 读断点（不消费）。 */
		load: read,
		/** 读并清除：续话机会只有一次，避免同一句"继续"反复注入旧上下文。 */
		consume(sessionId) {
			const entry = read(sessionId);
			if (entry !== null) this.clear(sessionId);
			return entry;
		},
		/** 删除断点。 */
		clear(sessionId) {
			if (storage === null || typeof storage.removeItem !== "function") return;
			try {
				storage.removeItem(keyFor(sessionId));
			} catch {
				// 同上：存储不可用不该影响语音主链路。
			}
		},
		/** 排障用：当前是否挂着断点。 */
		has(sessionId) {
			return read(sessionId) !== null;
		},
	};
}

/**
 * 从浏览器里取 localStorage。
 *
 * 单独做成函数而不是模块顶层读取：Node 单测导入本模块时没有 window，
 * 顶层读会直接抛（本项目的客户端模块必须能在 Node 里 import）。
 */
export function browserStorage() {
	try {
		return typeof globalThis !== "undefined" ? globalThis.localStorage ?? null : null;
	} catch {
		return null;
	}
}
