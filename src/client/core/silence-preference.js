/**
 * 「停止时长」（静音多久算这一轮说完）的用户偏好。
 *
 * ## 为什么单独一个模块
 *
 * 宿主配置 `turn.silenceMs` 决定默认值，但用户要在设置面板里即时切换，
 * 而且刷新后不能丢。与 `asr-preference.js` / `wake-preference.js` 同构：
 * 纯函数 + 薄 storage 适配层，localStorage 不可用时也能在纯单测里断言。
 *
 * ## 三态语义（关键）
 *
 *   - `null`（没存过 / 选了「跟随配置」）→ 用宿下发的值（`cordis.patch.yml`）；
 *   - `500 | 1000 | 2000 | 3000 | 5000` → 用户明确选过，覆盖宿主值。
 *
 * 如果只存一个数字、读不到就返回默认，用户在面板里选了「跟随配置」后一刷新
 * 就会被默认值顶回去 —— 和 V2.4.2 那个「开关关不掉」是同一类 bug。
 *
 * ## 档位为什么这么设（V2.6 重排）
 *
 * 宿主夹取下界已降到 500ms（配合全双工打断：截了半句用户可以接着说，
 * 不必重说一遍）。所以档位下探到 500ms 与 1s 两档 —— 双工模式下它们是
 * 可用的（快速提交的代价被"能接着说"吸收了）。
 *
 * 但**不能只留小档**：环境嘈杂、或用户表达习惯带长停顿（想词 2–5 秒）时，
 * 小档会频繁截断。2s / 3s / 5s 三档保留给这些场景，3s 仍是"稳"的默认手感。
 *
 * 选项限定为几个常用档位而不是任意数字：界面给自由输入框只会制造
 * 「填 1 秒到底生不生效」的疑问。
 */
/** localStorage key（与 `xfv:v1:` 同族）。 */
export const SILENCE_PREFERENCE_KEY = "xfv:v1:stop-silence-ms";

/** 面板可选档位（毫秒），升序。最小档与宿主夹取下界一致。 */
export const STOP_DURATION_OPTIONS = [500, 1000, 2000, 3000, 5000];

/** 「跟随配置」在 `<select>` 里的哨兵值（0 不在合法档位里）。 */
export const FOLLOW_CONFIG = 0;

/** 取存储对象；不可用返回 null。 */
function storage() {
	try {
		if (typeof localStorage === "undefined" || localStorage === null) return null;
		return localStorage;
	} catch {
		return null;
	}
}

/**
 * 归一化用户选择。
 * @param value - 数字 / 数字字符串 / `FOLLOW_CONFIG` / `"config"` / null。
 * @returns 合法档位毫秒数，或 `null`（跟随配置）。
 */
export function normalizeSilencePreference(value) {
	if (value === null || value === undefined || value === "" || value === "config") return null;
	const ms = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(ms) || ms === FOLLOW_CONFIG) return null;
	return STOP_DURATION_OPTIONS.includes(ms) ? ms : null;
}

/**
 * 读偏好。
 * @param store - 可选存储适配（单测注入）；省略则用 localStorage。
 * @returns 毫秒数，或 `null`（没存过 / 跟随配置）。
 */
export function readSilencePreference(store) {
	const target = store === undefined ? storage() : store;
	if (target === null) return null;
	try {
		return normalizeSilencePreference(target.getItem(SILENCE_PREFERENCE_KEY));
	} catch {
		return null;
	}
}

/**
 * 写偏好。`null` / `"config"` / `FOLLOW_CONFIG` 表示删除键、回到宿主配置。
 * @param value - 用户选择。
 * @param store - 可选存储适配。
 * @returns 实际生效的偏好（毫秒数或 `null`）。
 */
export function writeSilencePreference(value, store) {
	const next = normalizeSilencePreference(value);
	const target = store === undefined ? storage() : store;
	if (target !== null) {
		try {
			if (next === null) target.removeItem(SILENCE_PREFERENCE_KEY);
			else target.setItem(SILENCE_PREFERENCE_KEY, String(next));
		} catch {
			// 存储失败：本次会话仍生效，忽略（与 asr-preference 同口径）。
		}
	}
	return next;
}

/**
 * 档位显示名：毫秒 → 人类可读的秒数。
 *
 * 500ms 必须显示成「0.5 秒」而不是 `Math.round(500/1000)` = 0 —— 那会
 * 渲染出「静音 0 秒」这种自相矛盾的标签（用户以为填错了）。所以整秒
 * 走整数、非整秒保留一位小数。
 *
 * @param ms - 毫秒数。
 * @returns 秒数文本。
 */
export function formatSeconds(ms) {
	const seconds = ms / 1000;
	return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

/** 面板选项（含「跟随配置」一项，供 UI 直接渲染）。 */
export function stopDurationOptions(effectiveMs) {
	const base = Number.isFinite(effectiveMs) && effectiveMs > 0 ? formatSeconds(effectiveMs) : "0.5";
	return [
		{ value: String(FOLLOW_CONFIG), label: `跟随配置（${base} 秒）` },
		...STOP_DURATION_OPTIONS.map((ms) => ({ value: String(ms), label: `静音 ${formatSeconds(ms)} 秒` })),
	];
}
