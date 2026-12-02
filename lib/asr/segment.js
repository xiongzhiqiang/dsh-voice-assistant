/**
 * SenseVoice 转写的「切句策略」判定（纯函数，不依赖 native）。
 *
 * ## 为什么需要这个文件
 *
 * V2.4.3 之前，`worker.js` 无条件用 Silero VAD 对送进来的音频**再切一次句**，
 * 参数 `minSpeechDuration: 0.25` / `minSilenceDuration: 0.5`。但客户端
 * `HttpAsrEngine` 已经做过 VAD 分段 —— 送来的 blob 本身就是「一句话/一个词」。
 * 二次切句对「小凤」这种两字唤醒词是致命的：片段总长约 0.5–0.9s，有效
 * 语音不足 0.25s、尾部静音不足 0.5s，Silero VAD **一个 segment 都不吐**，
 * 于是 `drain()` 里的 `recognizer.decode()` 一次都没跑，返回空文本。
 * 客户端 `onSegmentReady` 见空串就不调 `onFinal` → `handleFinal` 的唤醒
 * 判定根本没机会执行 → 用户喊破喉咙也没反应。
 *
 * 实测（`tools/diag-sensevoice-vad.mjs`）：
 *   0.5s 语音 + 0.3/0.6/1.0s 尾静音 → VAD segments=0, decoded=0, 空文本；
 *   同一段整直推 decode → 有文本；2.0s 整句 → VAD 正常出 1 段。
 *
 * ## 策略
 *
 * - 短音频（≤ `shortUtteranceSeconds`）：**直接整段 decode**，不跑 Silero VAD。
 *   SenseVoice 本就是 non-autoregressive 短句模型，官方 demo 也是整段直推；
 *   VAD 切句只是为了长录音。浏览器已经切好段，再切纯属多余且有害。
 * - 长音频：仍走 Silero VAD 切句（避免长静音/多句混在一起降低精度）。
 * - **兜底**：无论走哪条路，只要 VAD 没吐出任何 segment，一律整段直推
 *   decode。这条覆盖「阈值之外的短片段被误判」等所有边界，保证永远不会
 *   静默返回空文本（空文本在客户端等价于「没听到」，且不报错、不提示）。
 *
 * 抽成纯函数是为了让这条决策能进 `npm test` 闸门 —— native 推理没法在
 * 单测里跑，但「该不该直推」是可以钉死的。
 */

/** 短音频直推阈值（秒）默认值。覆盖唤醒词与短指令，长句仍走 VAD。 */
export const DEFAULT_SHORT_UTTERANCE_SECONDS = 3;

/**
 * 是否应该跳过 Silero VAD，整段直接 decode。
 *
 * @param audioSeconds - 音频时长（秒，来自 `validateWave`）。
 * @param shortUtteranceSeconds - 阈值（秒）；非法值回落到默认。
 * @returns 短音频返回 true。
 */
export function shouldDecodeDirectly(audioSeconds, shortUtteranceSeconds = DEFAULT_SHORT_UTTERANCE_SECONDS) {
	const threshold = Number.isFinite(shortUtteranceSeconds) && shortUtteranceSeconds > 0
		? shortUtteranceSeconds
		: DEFAULT_SHORT_UTTERANCE_SECONDS;
	return Number.isFinite(audioSeconds) && audioSeconds > 0 && audioSeconds <= threshold;
}

/**
 * VAD 切句结果是否需要「整段直推」兜底。
 *
 * 判据是**有没有跑过 decode**，而不是最终文本是否为空 —— 模型对纯静音
 * 合理地返回空文本时，不该再浪费一次 decode；真正危险的是 VAD 一个段
 * 都没吐、decode 一次都没跑（那时空文本是「链路断了」而非「没内容」）。
 *
 * @param decodedSegments - 实际送进 `recognizer.decode()` 的段数。
 * @returns 需要兜底返回 true。
 */
export function needsWholeAudioFallback(decodedSegments) {
	return !Number.isFinite(decodedSegments) || decodedSegments <= 0;
}
