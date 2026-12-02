/**
 * 「休眠时是否常听唤醒词」的用户开关（V2.4.2）。
 *
 * ## 为什么单独一个模块
 *
 * 这个开关要能从设置面板改、刷新后还在、且能被纯单测断言。塞进
 * controller 构造器就只能在真浏览器里验。做法与 `asr-preference.js`
 * 同构：纯函数 + 薄 storage 适配层，localStorage 不可用时内存兜底。
 *
 * ## 三态语义（重要）
 *
 * 配置项 `sleep.keepWakeWord` 的默认值 V2.4.2 起是 **true**，但用户在
 * UI 里明确关掉后，刷新不能又变回 true。所以存储里区分：
 *   - `null`（没存过）→ 用配置文件的值（默认 true）；
 *   - `{ value: true/false }` → 用户明确选过，覆盖配置。
 *
 * 如果只存一个布尔、读不到就返回默认，用户关掉后再刷新会被"默认值"
 * 顶回去 —— 这类"开关关不掉"的 bug 很难从界面上看出来。
 */
/** localStorage key（与 `xfv:v1:` 同族）。 */
export const WAKE_PREFERENCE_KEY = "xfv:v1:keep-wake-word";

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
 * 读开关。
 * @param store - 可选存储适配（单测注入）；省略则用 localStorage。
 * @returns `true` / `false` / `null`（null = 用户没选过，用配置值）。
 */
export function readWakePreference(store) {
	const target = store === undefined ? storage() : store;
	if (target === null) return null;
	try {
		const text = target.getItem(WAKE_PREFERENCE_KEY);
		if (text === "true") return true;
		if (text === "false") return false;
		return null;
	} catch {
		return null;
	}
}

/**
 * 写开关。
 * @param value - true / false。
 * @param store - 可选存储适配。
 * @returns 实际生效的值。
 */
export function writeWakePreference(value, store) {
	const next = value === true;
	const target = store === undefined ? storage() : store;
	if (target !== null) {
		try {
			target.setItem(WAKE_PREFERENCE_KEY, next ? "true" : "false");
		} catch {
			// 存储失败：本次会话仍生效，忽略（与 asr-preference 同口径）。
		}
	}
	return next;
}
