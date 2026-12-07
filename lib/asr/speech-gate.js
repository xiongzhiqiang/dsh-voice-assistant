/**
 * 内置识别的「语音有效性」门控（V2.4.6 纵深防御，宿主侧）。
 *
 * ## 为什么客户端闸不够
 *
 * V2.4.6 第一版在 `src/client/core/engines/http.js` 加了出站闸，判据是
 * **段内 RMS 动态范围 ≥ 1.6**（有音节起伏才算人声）。它能挡住风扇/空调/
 * 正弦波这类**恒定能量**背景音，却挡不住起伏型噪声：调幅白噪声（2Hz / 5Hz）、
 * 低通风声的能量包络动态范围分别是 4.13 / 4.33 / 2.22，跟真语音（4.2~5.4）
 * 一样大，于是照常放行。它们进了后端 `direct` 整段 decode 后，SenseVoice
 * 照样幻觉出「嗯。」「我。」—— 用户看到的就是「还是有噪音幻觉」。
 *
 * 而且客户端闸只覆盖 `HttpAsrEngine` 一条路径：换 ears / Web Speech、或
 * 用户没硬刷新浏览器加载新 bundle，这道闸都不存在。纵深防御必须放在**后端
 * decode 之前**，对所有入口、所有引擎版本生效。
 *
 * ## 最终是两层闸，不是一层
 *
 * ① **信号闸** `analyzeSpeechLikelihood()`：decode 之前判，挡明确静音/白噪/
 *    纯音，省一次推理。对合成信号分离度极高，但**真实链路音频会漂移** ——
 *    浏览器 AGC / noiseSuppression + webm/opus 会把噪声压成「稀疏周期性
 *    蜂鸣」（实测 15s 音频 750 帧里仅 60 帧活跃、活跃帧 r1≈0.95），与合成
 *    短语音在时域/谱特征上几乎无法区分，因此可能漏过。
 * ② **文本闸** `hasMeaningfulText()`：decode 之后判，过滤「。」「嗯。」这类
 *    幻觉文本。不依赖音频特征，是真实链路的兜底，也是「没声音也一直转录」
 *    的**最终终止点**。没有真人录音做正样本时，用文本形状判定比用信号
 *    特征硬判更安全（不会误杀唤醒词）。
 *
 * 两层都受 `config.speechGate.enabled` 控制，可整体应急关闭。
 *
 * ## 信号闸判据：帧级 lag-1 自相关的标准差（r1Std）
 *
 * 拆成 20ms 帧，每帧算归一化相邻样本相关
 *     r1 = Σ(x[i]·x[i+1]) / Σ(x[i]²)
 * 它衡量「这一帧有多像周期性信号」：
 *   - 浊音（元音，有基频）→ r1 高（0.7~0.99）
 *   - 清音 / 静音 / 白噪声 → r1 低（≈0）
 *   - 稳态纯音、低通风声 → r1 高且**每一帧都一样高**
 *
 * 关键在**段内的波动 `r1Std`**：人声必然清浊交替、音节起落，帧间 r1 大幅
 * 变化；任何单一性质的噪声（无论恒定还是起伏）帧间 r1 都高度一致。
 *
 * 实测（16 kHz PCM，本文件同款合成信号，见 `tools/diag-speech-gate.mjs`）：
 *
 *   静音            r1Std 0.000  voicedRatio 0.00
 *   白噪声          r1Std 0.042  voicedRatio 0.00
 *   调幅噪声 2Hz    r1Std 0.051  voicedRatio 0.00   ← 客户端闸漏掉的
 *   调幅噪声 5Hz    r1Std 0.050  voicedRatio 0.00   ← 客户端闸漏掉的
 *   正弦 440Hz      r1Std 0.001  voicedRatio 1.00
 *   正弦 220Hz      r1Std 0.002  voicedRatio 1.00
 *   低通风声        r1Std 0.020  voicedRatio 1.00   ← 客户端闸漏掉的
 *   键盘瞬态        r1Std 0.066  voicedRatio 0.00
 *   ---------------------------------------------------------------
 *   短唤醒词 0.5s   r1Std 0.469  voicedRatio 0.63
 *   短唤醒词 0.4s   r1Std 0.456  voicedRatio 0.67
 *   整句 2.0s       r1Std 0.404  voicedRatio 0.72
 *
 * 噪声 ≤ 0.066，语音 ≥ 0.404，中间是 6 倍以上的空档。阈值取 0.15 留足余量。
 *
 * ## 为什么是「且」而不是「或」
 *
 * 拒绝要求同时满足「r1Std 低」**和**「voicedRatio 是极端值（全无周期性帧
 * 或全是周期性帧）」。两者都基于同一个物理量，逻辑上冗余，但冗余即安全：
 * 万一某段真实音频的 r1Std 因编码/AGC 漂移，只要它仍保留清浊混合结构就放行。
 *
 * **设计原则：宁可放过噪声，也绝不能吞掉「小凤」。** 帧数不足（< 80ms）
 * 时数据不够判，一律放行；真语音被误拒是不可接受的回归，噪声漏过只是
 * 多一次本地推理。
 *
 * ## 为什么不用 Silero VAD
 *
 * V2.4.3 的教训：短唤醒词（0.5–0.9s）过 Silero VAD 会一个 segment 都不吐，
 * 用它做「有没有语音」判定等于把刚修好的唤醒链路重新打断。本门控是**纯时域
 * 统计量**，不做分段、不改 decode 路径，只回答「要不要 decode」。
 */
export const SPEECH_GATE_DEFAULTS = Object.freeze({
	/** 帧长（20ms @ 16 kHz）。 */
	frameSize: 320,
	/** 帧 r1 高于此值算「周期性帧」（浊音/纯音）。 */
	voicedR1: 0.7,
	/** 帧 rms 高于 maxRms 的这个比例才算「活跃帧」，静音帧不参与浊音统计。 */
	activeFraction: 0.15,
	/** 整段 rms 低于此值直接判静音（不受最少帧数限制）。 */
	silenceRms: 0.0015,
	/** 少于这么多帧数据不足，放行。 */
	minFrames: 4,
	/** 帧级 r1 标准差下限：低于它说明帧间没有清浊交替。 */
	minR1Std: 0.15,
	/** voicedRatio 低于此值 = 几乎没有周期性帧。 */
	voicedLow: 0.1,
	/** voicedRatio 高于此值 = 几乎全是周期性帧（稳态纯音）。 */
	voicedHigh: 0.9,
});

/**
 * 从 canonical 16 kHz 单声道 PCM16 WAV 里取出归一化 Float32 采样。
 * 调用方须已用 `validateWave` 校验过头部；这里只跳过 44 字节头。
 * @param audio - WAV Buffer / Uint8Array。
 * @returns Float32Array，范围 [-1, 1)。
 */
export function samplesFromPcm16Wav(audio) {
	const view = new DataView(audio.buffer, audio.byteOffset + 44, audio.byteLength - 44);
	return Float32Array.from({ length: view.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true) / 32768);
}

/**
 * 判断一段 PCM 是否「像人声」，供 decode 前门控使用。纯函数、O(n)、无依赖。
 *
 * @param samples - 16 kHz 单声道 Float32 采样。
 * @param options - 覆盖 `SPEECH_GATE_DEFAULTS` 的可选阈值（真机应急/单测用）。
 * @returns `{ speech, reason, frames, rms, maxRms, r1Std, voicedRatio }`
 *   `reason`: `silence` | `too-short` | `no-speech` | `speech`。
 *   注意 `too-short` 时 `speech === true`（数据不足，放行）。
 */
/**
 * 不含汉字时的实义字符数下限（V2.4.7）。
 *
 * 取 4 的依据是真机实测的幻觉家族：静音/蜂鸣上 SenseVoice 吐的是
 * 「The.」「you」「yes」「no」「OK」这类**短功能词**（归一化后 2–3 字符）。
 * 阈值 4 恰好把它们全挡掉，而本产品是中文语音助手、正常输入必带汉字，
 * 真正的英文长句不会走这条路。
 */
const LATIN_MIN_CHARS = 4;

/**
 * 第二道闸（文本层）：识别结果是否「有实义内容」。
 *
 * 信号闸对**真实链路音频会漂移**：浏览器的 AGC / noiseSuppression 与
 * webm/opus 编码会把噪声压成「稀疏周期性蜂鸣」（实测 15s 音频 750 帧里
 * 只有 60 帧活跃、活跃帧 r1≈0.95），跟合成的短语音在时域/谱特征上几乎
 * 无法区分。没有真人录音做正样本，就不该用信号特征硬判，否则误杀唤醒词
 * 的风险无法证伪。
 *
 * 但幻觉**文本**的形状是稳定的：SenseVoice / Whisper 在静音与稳态噪声上
 * 只会吐短小的语气词或功能词 ——「没。」「我。」「嗯。」「。」这类纯标点或
 * 单字中文，以及「The.」「you」「Thank you.」这类短英文片段。去掉标点/
 * 空白/符号后不足 2 个字符（中文幻觉），或**不含任何汉字且不足
 * `latinMinChars` 个字符**（英文幻觉），即可判定为幻觉并返回空文本。
 * 唤醒词「小凤」、指令「打开D盘」都含汉字且 >= 2 字，不受影响。
 *
 * ## V2.4.7 补的那一刀：英文幻觉
 *
 * 原来只看「实义字符 >= 2」。真机探针（`tools/cdp-wake-chain-probe.mjs`）
 * 喂 fake device 的固定蜂鸣，SenseVoice 幻觉出 **「The.」** —— 去标点后
 * 3 个字母，>= 2 就放行了，于是「非语音片段不产生幻觉转录」这条断言如实
 * 变红。教训与信号闸那一条同源：**把幻觉的形状想窄了**（只想到中文单字），
 * 就一定会被另一种形状漏过去。
 *
 * 纯拉丁片段为什么可以按长度一刀切：本产品是**中文语音助手**，识别到
 * 一段又短又完全没有汉字的东西，几乎必然是幻觉（"小凤"、"打开D盘"、
 * "把文件移走"都带汉字）。真正的中英混说在文本里会带上汉字，走不到这条路。
 *
 * 这是兜底而非替代：信号闸仍先挡掉明确的静音/白噪/纯音（省一次推理），
 * 文本闸负责拦住信号闸漏过的真实链路噪声。
 *
 * ## 已知边界（不假装能判准）
 *
 * 不含汉字但**较长**的英文幻觉（如「Thank you for watching.」归一化后
 * 14 字符）仍会放行 —— 长度阈值分不开它和一句真英文指令，而多一条"英文
 * 幻觉词表"只会把维护成本推给后人。此时 `mode`/`text` 如实上报，用户能
 * 看到它听到了什么，比硬猜安全。
 *
 * @param text - decode 原始输出。
 * @param minChars - 实义字符数下限，默认 2（中文路径）。
 * @param latinMinChars - 不含汉字时的字符数下限，默认 `LATIN_MIN_CHARS`。
 */
export function hasMeaningfulText(text, minChars = 2, latinMinChars = LATIN_MIN_CHARS) {
	if (typeof text !== "string") return false;
	const meaningful = text.replace(/[\s\p{P}\p{S}]/gu, "");
	if (meaningful.length < minChars) return false;
	if (!/\p{Script=Han}/u.test(meaningful) && meaningful.length < latinMinChars) return false;
	return true;
}

export function analyzeSpeechLikelihood(samples, options = {}) {
	const cfg = { ...SPEECH_GATE_DEFAULTS, ...options };
	const { frameSize, voicedR1, activeFraction, silenceRms, minFrames, minR1Std, voicedLow, voicedHigh } = cfg;
	const n = samples?.length ?? 0;

	let totalEnergy = 0;
	for (let i = 0; i < n; i += 1) totalEnergy += samples[i] * samples[i];
	const rms = n > 0 ? Math.sqrt(totalEnergy / n) : 0;

	const frames = [];
	for (let off = 0; off + frameSize <= n; off += frameSize) {
		let energy = 0;
		let cross = 0;
		for (let i = off; i < off + frameSize - 1; i += 1) {
			energy += samples[i] * samples[i];
			cross += samples[i] * samples[i + 1];
		}
		energy += samples[off + frameSize - 1] * samples[off + frameSize - 1];
		frames.push({
			rms: Math.sqrt(energy / frameSize),
			r1: energy > 1e-12 ? cross / energy : 0,
		});
	}

	const base = {
		frames: frames.length,
		rms: Number(rms.toFixed(6)),
		maxRms: 0,
		r1Std: 0,
		voicedRatio: 0,
	};
	if (frames.length === 0) return { ...base, speech: false, reason: "silence" };
	if (rms < silenceRms) return { ...base, speech: false, reason: "silence" };

	const maxRms = Math.max(...frames.map((f) => f.rms));
	const r1Mean = frames.reduce((sum, f) => sum + f.r1, 0) / frames.length;
	const r1Var = frames.reduce((sum, f) => sum + (f.r1 - r1Mean) ** 2, 0) / frames.length;
	const r1Std = Math.sqrt(r1Var);
	const active = frames.filter((f) => f.rms > maxRms * activeFraction);
	const voicedFrames = active.filter((f) => f.r1 > voicedR1).length;
	const voicedRatio = voicedFrames / frames.length;
	const metrics = {
		frames: frames.length,
		rms: Number(rms.toFixed(6)),
		maxRms: Number(maxRms.toFixed(6)),
		r1Std: Number(r1Std.toFixed(4)),
		voicedRatio: Number(voicedRatio.toFixed(3)),
	};

	if (frames.length < minFrames) return { ...metrics, speech: true, reason: "too-short" };
	const singleNature = voicedRatio < voicedLow || voicedRatio > voicedHigh;
	if (r1Std < minR1Std && singleNature) return { ...metrics, speech: false, reason: "no-speech" };
	return { ...metrics, speech: true, reason: "speech" };
}
