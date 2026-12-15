/**
 * 「现在该不该开麦、用哪个 VAD 档」的单一判据（V2.4.4）。
 *
 * ## 为什么单独抽出来
 *
 * 这条判据此前**写在两处、只维护了一处**：`onTransition()` 会按新状态下发
 * 唤醒短档，`swapEngine()` 却只重建引擎、恢复监听，**没有重新下发档位**。
 * 于是换引擎之后，新引擎用的是构造时的默认常规档 ——
 *
 *   - 常规档要求静音 14 帧（700ms）才收尾、片段至少 2000 字节；
 *   - 「小凤」两个字只有 0.4–0.6 秒，webm/opus 编出来常常不到 2000 字节；
 *   - `onSegmentReady()` 里 `blob.size < minBlobBytes` 直接 return，**不报错**。
 *
 * 表现就是「喊破喉咙完全没反应」。而 Web Speech 引擎根本不走这套 VAD，
 * 所以同一台机器上会出现「浏览器识别能唤醒、本地 SenseVoice 不行」这种
 * 看起来像"识别不准"、实际是"音频根本没送出去"的假象。
 *
 * ## 换引擎为什么总发生在待机中
 *
 * 两种都很常见：① 首帧的探测是异步的，`speech.available` 一开始是 false，
 * 几秒后才 true 并 `swapEngine("sensevoice")`；② 用户就是在面板里把识别
 * 方式切成「本地 SenseVoice」—— 那时人正待在待机态。
 *
 * 所以判据必须能被**重复下发**，且是幂等的：状态没变就什么都不做。
 */

/**
 * 按状态算出监听策略。状态名用字符串字面量，避免和 `machine.js` 互相 import。
 *
 * @param options - `{ status, keepWakeWord, steer, barge }`。
 *   `steer` = 思考中也开麦（`turn.steerWhileThinking`，V2.6 默认**开**）；
 *   `barge` = 播报中也开麦（`turn.barge`，V2.6），默认关 —— 开启后
 *   用户能在助手说话时抢话，回声由 `echoGuard` 文本级挡掉（阶段 1 无 AEC）。
 * @returns `{ listen, wake }`：是否开麦、是否用唤醒短档。
 */
export function listeningPolicy(options = {}) {
	const status = String(options.status ?? "off");
	const steer = options.steer === true;
	const barge = options.barge === true;
	// 待机/休眠：只等唤醒词 → 短档；active / speaking：整句指令 → 常规档。
	// thinking 只在开了插话纠偏时开麦，此时用户说的是整句 → 常规档。
	const listen =
		status === "standby" ||
		status === "active" ||
		(status === "sleeping" && options.keepWakeWord !== false) ||
		(status === "thinking" && steer) ||
		(status === "speaking" && barge);
	const wake = status === "standby" || status === "sleeping";
	return { listen, wake };
}

/**
 * 把策略应用到引擎上（幂等）。
 *
 * @param engine - 识别引擎（`setWakeMode` / `start` / `stop` / `wanted` 均为可选）。
 * @param policy - `listeningPolicy()` 的返回值。
 * @param options - `{ echoGuardPending }`：播报刚结束时为 true。
 *   这时**不能**抢先开麦 —— 外放余响会被当成新指令录进去（自说自话的声学入口），
 *   开麦要留给 `armEchoGuard()` 的延时器。
 * @returns 实际下发的策略。
 */
export function applyListeningPolicy(engine, policy, options = {}) {
	if (engine === null || engine === undefined) return policy;
	const target = policy ?? { listen: false, wake: false };
	engine.setWakeMode?.(target.wake === true);
	if (options.barge !== undefined) engine.setBargeMode?.(options.barge === true);
	if (target.listen) {
		const pending = options.echoGuardPending === true;
		if (engine.wanted !== true && !pending) engine.start?.();
		return target;
	}
	if (engine.wanted === true) engine.stop?.();
	return target;
}
