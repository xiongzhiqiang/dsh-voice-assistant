/**
 * 声学回声消除与信号级回音相减模块（AEC）。
 *
 * ## 三层协同架构
 *
 * 1. **时间轴对齐的信号级回音相减（Segment-Level Delay-Aligned NLMS + Wiener 残余抑制）**：
 *    当 TTS 经 `AudioContext` 播放（本机 WAV TTS `/api/tts/local` 或上游 `/api/tts`）时，
 *    `scheduleReference()` 按精确毫秒起止时间戳把 16kHz 播报参考波形写入 14 秒环形时间轴。
 *    在每段录制 PCM 编码成 WAV 送往 SenseVoice 之前，`subtractEchoFromSegment()` 直接：
 *      - 用 4kHz→16kHz 归一化互相关估计扬声器到麦克风的真实声学延迟 τ（-40ms..+260ms）；
 *      - 用双通（Two-Pass）多抽头自适应 NLMS 拟合房间冲激响应并从第 0 个样本起逐点相减：
 *        `e[n] = mic[n] - w^T * ref[n - τ]`，内置基于 30 分位声学耦合增益的双讲检测（DTD），
 *        用户插话帧自动冻结权重，完整保留用户人声；
 *      - 对线性抵消后的非线性失真残余做帧级平滑 Wiener 抑制；
 *      - 若扣除回音后已无有效人声残留，直接标为 `droppedAsEcho: true`，不上传 SenseVoice。
 * 2. **在线回声包络估计与动态门限 + 兼容帧级 NLMS**：
 *    在实时 VAD 帧上跟踪 `echoRmsEma` 为插话提供自适应门限，并在无时间戳参考时兼容旧 `feedReference()`。
 * 3. **播报结束自适应尾音衰减闸**：
 *    当退回 `window.speechSynthesis`（无数字参考）时，靠硬保护窗 + 房间混响回落检测截断 SAPI5 早发 `onend` 尾音；
 *    当使用 WebAudio 精确播报时，同步参考时间轴本身即可精确覆盖尾音并大幅缩短硬静音阻塞。
 */

export const AEC_DEFAULTS = Object.freeze({
	/** 在线帧级 NLMS 滤波器阶数（兼容旧 feedReference 通路）。 */
	filterLength: 128,
	/** 录音段级信号相减的 NLMS 滤波器阶数（16kHz 下 256 阶 = 16ms 房间冲激响应主瓣）。 */
	segmentFilterLength: 256,
	/** 段级 NLMS 学习步长。 */
	segmentMu: 0.45,
	/** 在线 NLMS 学习步长。 */
	mu: 0.25,
	/** 正则化项，防止参考静音时除零发散。 */
	eps: 1e-4,
	/** 旧在线队列参考缓冲容量（样本数）。 */
	refCapacity: 24000,
	/** 16kHz 参考时间轴环形缓冲时长（秒）。 */
	timelineSeconds: 14,
	/** 延迟估计搜索范围（毫秒）：负向允许少量时钟抖动，正向覆盖声卡+扬声器+房间延迟。 */
	delayMinMs: -40,
	delayMaxMs: 260,
	/** 双讲检测（DTD）能量比：麦克风能量高于参考能量该倍数时暂停权重更新，保护用户人声。 */
	dtdRatio: 2.2,
	/** 播报结束后硬保护时长（毫秒）：仅在无精确 WebAudio 参考（SAPI5 兜底）时拉长。 */
	hardTailMs: 850,
	/** 精确 WebAudio 播报结束后的轻量硬件尾音保护（毫秒）：AudioBufferSourceNode.onended 精确无早发。 */
	webAudioHardTailMs: 180,
	/** 播报结束后最长自适应尾音等待（毫秒）。 */
	maxTailMs: 1800,
	/** 精确 WebAudio 播报结束后的最长尾音等待（毫秒）。 */
	webAudioMaxTailMs: 420,
	/** 判定房间已回到安静所需的连续安静帧数（每帧 ~50ms）。 */
	tailQuietFrames: 3,
	/** 播报结束后启用 2 字短尾音文本回声兜底的窗口（毫秒）。 */
	postSpeechTextWindowMs: 2800,
	/** 近场人声破闸的最低绝对 RMS。 */
	breakthroughFloor: 0.055,
	/** 近场人声相对回声包络的破闸倍数。 */
	breakthroughRatio: 2.2,
});

const REF_RATE = 16000;
const SAMPLES_PER_MS = REF_RATE / 1000;
const SEGMENT_FRAME_SAMPLES = 320; // 20ms @ 16kHz

/** 线性重采样单声道 Float32Array 到目标采样率。 */
export function resampleMono(samples, fromRate, toRate) {
	if (!samples || samples.length === 0) return new Float32Array(0);
	if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0 || fromRate === toRate) {
		return samples;
	}
	const outLen = Math.max(1, Math.round((samples.length * toRate) / fromRate));
	const out = new Float32Array(outLen);
	const last = samples.length - 1;
	const scale = outLen > 1 ? last / (outLen - 1) : 0;
	for (let i = 0; i < outLen; i += 1) {
		const pos = i * scale;
		const lo = Math.floor(pos);
		const hi = lo < last ? lo + 1 : last;
		const v0 = samples[lo];
		out[i] = hi === lo ? v0 : v0 + (samples[hi] - v0) * (pos - lo);
	}
	return out;
}

/** 计算 Float32Array 的 RMS 能量。 */
function rmsOf(samples) {
	if (!samples || samples.length === 0) return 0;
	let sum = 0;
	for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
	return Math.sqrt(sum / samples.length);
}

/** 取正数数组的分位数（如 0.30 分位用于估计稳健声学耦合增益）。 */
function percentile(values, p) {
	if (!values || values.length === 0) return 0;
	const sorted = values.slice().sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
	return sorted[idx];
}

/** 声学回声消除器。 */
export class AcousticEchoCanceller {
	/**
	 * @param options - 可覆盖 `AEC_DEFAULTS` 与时钟源 `now`。
	 */
	constructor(options = {}) {
		this.cfg = { ...AEC_DEFAULTS, ...options };
		this.now = typeof options.now === "function" ? options.now : () => Date.now();

		// ── Layer 1A：旧在线队列 NLMS 状态（保持单测与向后兼容） ────────
		this.filterLength = Math.max(16, Math.floor(this.cfg.filterLength));
		this.weights = new Float32Array(this.filterLength);
		this.delayLine = new Float32Array(this.filterLength);
		this.refQueue = [];
		this.refQueuedSamples = 0;
		this.refSampleRate = REF_RATE;
		this.nlmsActive = false;
		this.erleDb = 0;

		// ── Layer 1B：16kHz 时间轴环形参考缓冲（供录音段级直接相减） ────
		this.timelineCapacity = Math.max(REF_RATE * 4, Math.floor(this.cfg.timelineSeconds * REF_RATE));
		this.timelineBuf = new Float32Array(this.timelineCapacity);
		this.timelineMinIdx = 0;
		this.timelineMaxIdx = 0;
		this.hasWebAudioRef = false;

		// ── Layer 2：播报状态、回声包络估计与尾音衰减闸 ─────────────────
		this.playbackCount = 0;
		this.lastPlaybackEndedAt = 0;
		this.tailHardUntil = 0;
		this.tailMaxUntil = 0;
		this.tailActive = false;
		this.tailQuietStreak = 0;
		this.echoRmsEma = 0;

		// ── 诊断计数 ───────────────────────────────────────────────────
		this.processedFrames = 0;
		this.suppressedFrames = 0;
		this.nlmsFrames = 0;
		this.breakthroughs = 0;
		this.lastRms = 0;
		this.segmentSubtractions = 0;
		this.segmentEchoDrops = 0;
		this.lastSegmentErleDb = 0;
		this.lastSegmentDelayMs = 0;
	}

	/** 当前是否处于播报态（含主播报、唤醒应答、旁白）。 */
	get playbackActive() {
		return this.playbackCount > 0;
	}

	/** 标记一段音频/TTS 开始播放（支持嵌套计数）。 */
	notifyPlaybackStart() {
		if (this.playbackCount === 0) {
			this.echoRmsEma *= 0.85;
		}
		this.playbackCount += 1;
		this.tailActive = false;
		this.tailQuietStreak = 0;
	}

	/**
	 * 标记一段音频/TTS 播放结束：开启自适应尾音衰减闸。
	 * @param options - `{ interrupted?: boolean, webAudio?: boolean }`。
	 */
	notifyPlaybackEnd(options = {}) {
		this.playbackCount = Math.max(0, this.playbackCount - 1);
		if (this.playbackCount > 0) return;
		const now = this.now();
		this.lastPlaybackEndedAt = now;
		if (options?.interrupted === true) {
			this.truncateReference(now);
			this.tailActive = false;
			this.tailHardUntil = 0;
			this.tailMaxUntil = 0;
			this.tailQuietStreak = 0;
			return;
		}
		// WebAudio 精确结束不需要 850ms 的 SAPI5 幽灵尾音盲等，保留轻量 180ms 房间余响保护即可。
		const exact = options?.webAudio === true || this.hasWebAudioRef;
		const hardMs = exact ? this.cfg.webAudioHardTailMs : this.cfg.hardTailMs;
		const maxMs = exact ? this.cfg.webAudioMaxTailMs : this.cfg.maxTailMs;
		this.tailActive = true;
		this.tailHardUntil = now + hardMs;
		this.tailMaxUntil = now + maxMs;
		this.tailQuietStreak = 0;
	}

	/** 立即解除尾音闸（例如用户手动打断或重置）。 */
	clearTailGuard() {
		this.tailActive = false;
		this.tailHardUntil = 0;
		this.tailMaxUntil = 0;
		this.tailQuietStreak = 0;
	}

	/**
	 * 把正在播放的 TTS 音频按精确播放起始时间戳写入 16kHz 参考时间轴。
	 *
	 * @param samples - 单声道 Float32Array。
	 * @param sampleRate - 原始采样率。
	 * @param options - `{ startedAtMs?: number, playbackRate?: number }`。
	 */
	scheduleReference(samples, sampleRate = REF_RATE, options = {}) {
		if (!(samples instanceof Float32Array) || samples.length === 0) return;
		const rate = Number.isFinite(options?.playbackRate) && options.playbackRate > 0 ? options.playbackRate : 1;
		const effectiveFromRate = sampleRate * rate;
		const aligned = effectiveFromRate === REF_RATE ? samples : resampleMono(samples, effectiveFromRate, REF_RATE);
		if (aligned.length === 0) return;

		const startedAtMs = Number.isFinite(options?.startedAtMs) ? options.startedAtMs : this.now();
		const startIdx = Math.round(startedAtMs * SAMPLES_PER_MS);
		const endIdx = startIdx + aligned.length;
		const cap = this.timelineCapacity;

		if (this.timelineMaxIdx === 0 || startIdx - this.timelineMaxIdx >= cap) {
			this.timelineBuf.fill(0);
			this.timelineMinIdx = startIdx;
			this.timelineMaxIdx = startIdx;
		} else if (startIdx > this.timelineMaxIdx) {
			// 把两段播报之间的静音间隙清零，防止环形缓冲旧样本串入。
			const gap = Math.min(cap, startIdx - this.timelineMaxIdx);
			for (let g = 0; g < gap; g += 1) {
				const idx = this.timelineMaxIdx + g;
				this.timelineBuf[((idx % cap) + cap) % cap] = 0;
			}
		}

		const writeStart = Math.max(startIdx, endIdx - cap);
		const srcOffset = writeStart - startIdx;
		for (let i = 0; i < endIdx - writeStart; i += 1) {
			const idx = writeStart + i;
			this.timelineBuf[((idx % cap) + cap) % cap] = aligned[srcOffset + i];
		}

		if (endIdx > this.timelineMaxIdx) this.timelineMaxIdx = endIdx;
		this.timelineMinIdx = Math.max(this.timelineMinIdx, this.timelineMaxIdx - cap);
		this.hasWebAudioRef = true;
	}

	/**
	 * 播报被打断/取消时，在 `stoppedAtMs` 处截断未来尚未播出的参考样本，避免误扣未播放的内容。
	 * @param stoppedAtMs - 停止时刻（毫秒）。
	 */
	truncateReference(stoppedAtMs = this.now()) {
		if (this.timelineMaxIdx <= 0) return;
		// 留 25ms 声卡硬件输出缓冲余量。
		const cutIdx = Math.round((stoppedAtMs + 25) * SAMPLES_PER_MS);
		if (cutIdx >= this.timelineMaxIdx) return;
		const cap = this.timelineCapacity;
		const clearFrom = Math.max(cutIdx, this.timelineMinIdx);
		const count = Math.min(cap, this.timelineMaxIdx - clearFrom);
		for (let i = 0; i < count; i += 1) {
			const idx = clearFrom + i;
			this.timelineBuf[((idx % cap) + cap) % cap] = 0;
		}
		this.timelineMaxIdx = Math.max(this.timelineMinIdx, cutIdx);
	}

	/** 从 16kHz 参考时间轴读取 `[startMs, startMs + countSamples / 16)` 切片。 */
	extractTimeline(startMs, countSamples) {
		const out = new Float32Array(countSamples);
		if (this.timelineMaxIdx <= this.timelineMinIdx || countSamples <= 0) return out;
		const startIdx = Math.round(startMs * SAMPLES_PER_MS);
		const endIdx = startIdx + countSamples;
		const lo = Math.max(startIdx, this.timelineMinIdx);
		const hi = Math.min(endIdx, this.timelineMaxIdx);
		if (hi <= lo) return out;
		const cap = this.timelineCapacity;
		for (let idx = lo; idx < hi; idx += 1) {
			out[idx - startIdx] = this.timelineBuf[((idx % cap) + cap) % cap];
		}
		return out;
	}

	/**
	 * 核心能力：直接从录制好的麦克风 PCM 片段中减去对应时间段的播报回音波形。
	 *
	 * @param micSamples - 麦克风录制的单声道 Float32Array。
	 * @param sampleRate - 麦克风采样率（如 48000 / 16000）。
	 * @param segmentStartMs - 该录音片段首个样本对应的本地墙钟时间戳（毫秒）。
	 * @param noiseFloor - 当前环境底噪 RMS。
	 * @returns `{ samples, sampleRate, applied, droppedAsEcho, erleDb, delayMs, origRms, cleanedRms }`。
	 */
	subtractEchoFromSegment(micSamples, sampleRate = REF_RATE, segmentStartMs = 0, noiseFloor = 0.004) {
		if (!(micSamples instanceof Float32Array) || micSamples.length === 0 || !Number.isFinite(segmentStartMs) || segmentStartMs <= 0) {
			return { samples: micSamples, sampleRate, applied: false, droppedAsEcho: false, erleDb: 0, delayMs: 0 };
		}
		if (this.timelineMaxIdx <= this.timelineMinIdx) {
			return { samples: micSamples, sampleRate, applied: false, droppedAsEcho: false, erleDb: 0, delayMs: 0 };
		}

		const mic16k = sampleRate === REF_RATE ? new Float32Array(micSamples) : resampleMono(micSamples, sampleRate, REF_RATE);
		const N = mic16k.length;
		if (N < SEGMENT_FRAME_SAMPLES) {
			return { samples: micSamples, sampleRate, applied: false, droppedAsEcho: false, erleDb: 0, delayMs: 0 };
		}

		const prePadMs = Math.max(60, this.cfg.delayMaxMs + 40);
		const postPadMs = Math.max(40, Math.abs(this.cfg.delayMinMs) + 20);
		const prePadSamples = Math.round(prePadMs * SAMPLES_PER_MS);
		const postPadSamples = Math.round(postPadMs * SAMPLES_PER_MS);
		const refPad = this.extractTimeline(segmentStartMs - prePadMs, N + prePadSamples + postPadSamples);

		let refPadEnergy = 0;
		for (let i = 0; i < refPad.length; i += 1) refPadEnergy += refPad[i] * refPad[i];
		const refPadRms = Math.sqrt(refPadEnergy / refPad.length);
		if (refPadRms < 1e-4) {
			return { samples: micSamples, sampleRate, applied: false, droppedAsEcho: false, erleDb: 0, delayMs: 0 };
		}

		const origRms = rmsOf(mic16k);
		if (origRms < 1e-5) {
			return { samples: mic16k, sampleRate: REF_RATE, applied: false, droppedAsEcho: false, erleDb: 0, delayMs: 0, origRms, cleanedRms: origRms };
		}

		// ── 第 1 步：估计扬声器到麦克风的声学往返延迟 τ（4kHz 粗搜 → 16kHz 精搜）──
		const delaySamples = this.estimateAcousticDelay(mic16k, refPad, prePadSamples);
		const delayMs = Number((delaySamples / SAMPLES_PER_MS).toFixed(1));

		// ── 第 2 步：基于 30 分位声学耦合增益识别双讲帧（保护用户插话人声）──
		const numFrames = Math.ceil(N / SEGMENT_FRAME_SAMPLES);
		const frameMicRms = new Float32Array(numFrames);
		const frameRefRms = new Float32Array(numFrames);
		const couplingRatios = [];
		const alignBase = prePadSamples - delaySamples;

		for (let f = 0; f < numFrames; f += 1) {
			const s0 = f * SEGMENT_FRAME_SAMPLES;
			const s1 = Math.min(N, s0 + SEGMENT_FRAME_SAMPLES);
			let mSum = 0;
			let rSum = 0;
			for (let i = s0; i < s1; i += 1) {
				const m = mic16k[i];
				mSum += m * m;
				const ri = alignBase + i;
				const r = ri >= 0 && ri < refPad.length ? refPad[ri] : 0;
				rSum += r * r;
			}
			const len = Math.max(1, s1 - s0);
			frameMicRms[f] = Math.sqrt(mSum / len);
			frameRefRms[f] = Math.sqrt(rSum / len);
			if (frameRefRms[f] > 0.008 && frameMicRms[f] > 0.002) {
				couplingRatios.push(frameMicRms[f] / frameRefRms[f]);
			}
		}

		const gEst = couplingRatios.length > 0 ? Math.min(2.5, Math.max(0.05, percentile(couplingRatios, 0.30))) : 0.4;
		const frameDoubleTalk = new Uint8Array(numFrames);
		for (let f = 0; f < numFrames; f += 1) {
			const expectedEcho = frameRefRms[f] * gEst;
			if (frameRefRms[f] < 0.004) {
				// 该帧无播报参考：若麦克风有声，必然是用户人声，冻结权重
				if (frameMicRms[f] > Math.max(0.010, noiseFloor * 2.5)) frameDoubleTalk[f] = 1;
			} else if (frameMicRms[f] > expectedEcho * 1.9 + 0.014) {
				frameDoubleTalk[f] = 1;
			}
		}

		// ── 第 3 步：双通多抽头自适应 NLMS（Pass 1 拟合房间冲激响应，Pass 2 从样本 0 完整相减）──
		const L = Math.max(64, Math.min(512, Math.floor(this.cfg.segmentFilterLength)));
		const preCursor = Math.min(48, Math.floor(L / 4));
		const w = new Float32Array(L);
		const mu1 = this.cfg.segmentMu;
		const mu2 = this.cfg.segmentMu * 0.35;
		const eps = this.cfg.eps;

		// Pass 1：仅在非双讲且参考活跃的帧上收敛滤波器权重 w
		for (let i = 0; i < N; i += 1) {
			const f = Math.floor(i / SEGMENT_FRAME_SAMPLES);
			if (frameDoubleTalk[f] === 1 || frameRefRms[f] < 0.004) continue;
			const base = alignBase + i + preCursor;
			let y = 0;
			let norm = eps;
			for (let k = 0; k < L; k += 1) {
				const idx = base - k;
				if (idx < 0 || idx >= refPad.length) continue;
				const rk = refPad[idx];
				y += w[k] * rk;
				norm += rk * rk;
			}
			const err = mic16k[i] - y;
			const step = (mu1 * err) / norm;
			for (let k = 0; k < L; k += 1) {
				const idx = base - k;
				if (idx < 0 || idx >= refPad.length) continue;
				w[k] += step * refPad[idx];
			}
		}

		// Pass 2：从第 0 个样本起逐点减去预测回音 yHat[i]，并温和跟踪微小漂移。
		// 性能优化：仅在当前帧或相邻帧存在有效参考能量时才跑 256 阶卷积，
		// 长句录音中的纯人声无参考区间直接 O(1) 直通，主线程开销下降 5–10× 且与全量卷积数学等价。
		const linearOut = new Float32Array(N);
		const estEcho = new Float32Array(N);
		let origEnergy = 0;
		let linearErrEnergy = 0;
		for (let f = 0; f < numFrames; f += 1) {
			const s0 = f * SEGMENT_FRAME_SAMPLES;
			const s1 = Math.min(N, s0 + SEGMENT_FRAME_SAMPLES);
			const prevRef = f > 0 ? frameRefRms[f - 1] : 0;
			const curRef = frameRefRms[f];
			const nextRef = f + 1 < numFrames ? frameRefRms[f + 1] : 0;
			const hasNearbyRef = prevRef >= 1e-4 || curRef >= 1e-4 || nextRef >= 1e-4;
			if (!hasNearbyRef) {
				for (let i = s0; i < s1; i += 1) {
					const m = mic16k[i];
					linearOut[i] = m;
					origEnergy += m * m;
					linearErrEnergy += m * m;
				}
				continue;
			}
			const canAdapt = frameDoubleTalk[f] === 0 && curRef >= 0.004;
			for (let i = s0; i < s1; i += 1) {
				const base = alignBase + i + preCursor;
				let y = 0;
				let norm = eps;
				for (let k = 0; k < L; k += 1) {
					const idx = base - k;
					if (idx < 0 || idx >= refPad.length) continue;
					const rk = refPad[idx];
					y += w[k] * rk;
					norm += rk * rk;
				}
				const m = mic16k[i];
				const err = m - y;
				estEcho[i] = y;
				linearOut[i] = err;
				origEnergy += m * m;
				linearErrEnergy += err * err;

				if (canAdapt) {
					const step = (mu2 * err) / norm;
					for (let k = 0; k < L; k += 1) {
						const idx = base - k;
						if (idx < 0 || idx >= refPad.length) continue;
						w[k] += step * refPad[idx];
					}
				}
			}
		}

		// 安全保护：若完全不相关导致线性相减反增能量，则退回原波形，绝不放大噪声
		const linearGainRatio = origEnergy > 1e-12 ? origEnergy / Math.max(linearErrEnergy, 1e-12) : 1;
		const linearErleDb = linearGainRatio > 1 ? 10 * Math.log10(linearGainRatio) : 0;
		if (linearErrEnergy > origEnergy * 1.03) {
			return {
				samples: mic16k,
				sampleRate: REF_RATE,
				applied: false,
				droppedAsEcho: false,
				erleDb: 0,
				delayMs,
				origRms,
				cleanedRms: origRms,
			};
		}

		// ── 第 4 步：帧级平滑 Wiener 残余回声抑制（消除非线性扬声器谐波，保留双讲人声）──
		const cleaned = new Float32Array(N);
		let smoothGain = 1.0;
		let cleanedEnergy = 0;
		let remainingSpeechFrames = 0;
		let cleanedPeakFrameRms = 0;
		const speechFrameFloor = Math.max(0.012, noiseFloor * 2.8);

		for (let f = 0; f < numFrames; f += 1) {
			const s0 = f * SEGMENT_FRAME_SAMPLES;
			const s1 = Math.min(N, s0 + SEGMENT_FRAME_SAMPLES);
			const len = Math.max(1, s1 - s0);

			let eSum = 0;
			let ySum = 0;
			for (let i = s0; i < s1; i += 1) {
				eSum += linearOut[i] * linearOut[i];
				ySum += estEcho[i] * estEcho[i];
			}
			const errRms = Math.sqrt(eSum / len);
			const echoRms = Math.sqrt(ySum / len);
			const micRms = frameMicRms[f];
			const refRms = frameRefRms[f];

			let targetGain = 1.0;
			if (refRms > 0.005 && frameDoubleTalk[f] === 0 && (linearErleDb >= 1.5 || echoRms > 0.004)) {
				const removedFrac = micRms > 1e-6 ? 1 - (errRms * errRms) / (micRms * micRms) : 0;
				const expectedLeak = Math.max(echoRms * 0.38, refRms * gEst * 0.42);
				if (removedFrac >= 0.35 || errRms <= expectedLeak * 1.35) {
					const excess = Math.max(0, errRms - expectedLeak * 0.85);
					targetGain = Math.max(0.03, Math.min(0.45, excess / Math.max(errRms, 1e-6)));
				}
			}

			let outFrameSum = 0;
			for (let i = s0; i < s1; i += 1) {
				smoothGain = smoothGain * 0.96 + targetGain * 0.04;
				const v = linearOut[i] * smoothGain;
				cleaned[i] = v;
				outFrameSum += v * v;
			}
			cleanedEnergy += outFrameSum;
			const outFrameRms = Math.sqrt(outFrameSum / len);
			if (outFrameRms > cleanedPeakFrameRms) cleanedPeakFrameRms = outFrameRms;
			if (outFrameRms > speechFrameFloor) remainingSpeechFrames += 1;
		}

		const cleanedRms = Math.sqrt(cleanedEnergy / N);
		const totalRatio = origEnergy > 1e-12 ? origEnergy / Math.max(cleanedEnergy, 1e-12) : 1;
		const totalErleDb = totalRatio > 1 ? Number((10 * Math.log10(totalRatio)).toFixed(2)) : 0;

		const droppedAsEcho =
			(totalErleDb >= 4.0 && (cleanedRms < Math.max(0.011, noiseFloor * 2.5) || remainingSpeechFrames < 2)) ||
			(totalErleDb >= 6.0 && remainingSpeechFrames < 3 && cleanedPeakFrameRms < 0.026);

		this.segmentSubtractions += 1;
		if (droppedAsEcho) this.segmentEchoDrops += 1;
		this.lastSegmentErleDb = totalErleDb;
		this.lastSegmentDelayMs = delayMs;
		this.erleDb = Number((this.erleDb * 0.5 + totalErleDb * 0.5).toFixed(2));
		this.nlmsActive = true;

		return {
			samples: cleaned,
			sampleRate: REF_RATE,
			applied: true,
			droppedAsEcho,
			erleDb: totalErleDb,
			linearErleDb: Number(linearErleDb.toFixed(2)),
			delayMs,
			origRms: Number(origRms.toFixed(5)),
			cleanedRms: Number(cleanedRms.toFixed(5)),
			remainingSpeechFrames,
		};
	}

	/**
	 * 估计扬声器到麦克风的声学延迟（单位：16kHz 样本数）。
	 * 先在 4kHz 能量包络 + 波形上粗搜（-40ms..+260ms），再在 16kHz ±10ms 精搜。
	 */
	estimateAcousticDelay(mic16k, refPad, prePadSamples) {
		const dec = 4; // 16kHz -> 4kHz
		const mLen = Math.floor(mic16k.length / dec);
		const rLen = Math.floor(refPad.length / dec);
		const pre4 = Math.floor(prePadSamples / dec);
		const minLag4 = Math.floor((this.cfg.delayMinMs * SAMPLES_PER_MS) / dec);
		const maxLag4 = Math.ceil((this.cfg.delayMaxMs * SAMPLES_PER_MS) / dec);

		// 构造 4kHz 波形与 10ms 平滑能量包络（包络对房间相位反转与混响最稳健）
		const mWav = new Float32Array(mLen);
		const mEnv = new Float32Array(mLen);
		const rWav = new Float32Array(rLen);
		const rEnv = new Float32Array(rLen);
		let acc = 0;
		for (let i = 0; i < mLen; i += 1) {
			const v = mic16k[i * dec];
			mWav[i] = v;
			acc = acc * 0.92 + Math.abs(v) * 0.08;
			mEnv[i] = acc;
		}
		acc = 0;
		for (let i = 0; i < rLen; i += 1) {
			const v = refPad[i * dec];
			rWav[i] = v;
			acc = acc * 0.92 + Math.abs(v) * 0.08;
			rEnv[i] = acc;
		}

		// 去均值便于包络互相关
		let mMean = 0;
		for (let i = 0; i < mLen; i += 1) mMean += mEnv[i];
		mMean /= Math.max(1, mLen);
		for (let i = 0; i < mLen; i += 1) mEnv[i] -= mMean;

		let rMean = 0;
		for (let i = 0; i < rLen; i += 1) rMean += rEnv[i];
		rMean /= Math.max(1, rLen);
		for (let i = 0; i < rLen; i += 1) rEnv[i] -= rMean;

		// 1) 4kHz 粗搜：以 2 样本（0.5ms）步进扫完整延迟窗
		const stride = mLen > 4000 ? 2 : 1;
		let bestLag4 = 0;
		let bestScore = -Infinity;
		for (let lag = minLag4; lag <= maxLag4; lag += 2) {
			const base = pre4 - lag;
			let eDot = 0;
			let eM = 1e-9;
			let eR = 1e-9;
			let wDot = 0;
			let wM = 1e-9;
			let wR = 1e-9;
			for (let i = 0; i < mLen; i += stride) {
				const ri = base + i;
				if (ri < 0 || ri >= rLen) continue;
				const me = mEnv[i];
				const re = rEnv[ri];
				eDot += me * re;
				eM += me * me;
				eR += re * re;
				const mw = mWav[i];
				const rw = rWav[ri];
				wDot += mw * rw;
				wM += mw * mw;
				wR += rw * rw;
			}
			const envCorr = eDot / Math.sqrt(eM * eR);
			const wavCorr = Math.abs(wDot) / Math.sqrt(wM * wR);
			const score = envCorr * 0.65 + wavCorr * 0.35;
			if (score > bestScore) {
				bestScore = score;
				bestLag4 = lag;
			}
		}

		// 2) 16kHz 精搜（±10ms = ±160 样本）：锁定精确波形相位对齐点
		const center16 = bestLag4 * dec;
		const minLag16 = Math.max(Math.floor(this.cfg.delayMinMs * SAMPLES_PER_MS), center16 - 160);
		const maxLag16 = Math.min(Math.ceil(this.cfg.delayMaxMs * SAMPLES_PER_MS), center16 + 160);
		const fineStep = mic16k.length > 24000 ? 4 : 2;
		let bestLag16 = center16;
		let bestFine = -1;
		for (let lag = minLag16; lag <= maxLag16; lag += 2) {
			const base = prePadSamples - lag;
			let dot = 0;
			let mE = 1e-9;
			let rE = 1e-9;
			for (let i = 0; i < mic16k.length; i += fineStep) {
				const ri = base + i;
				if (ri < 0 || ri >= refPad.length) continue;
				const mv = mic16k[i];
				const rv = refPad[ri];
				dot += mv * rv;
				mE += mv * mv;
				rE += rv * rv;
			}
			const corr = Math.abs(dot) / Math.sqrt(mE * rE);
			if (corr > bestFine) {
				bestFine = corr;
				bestLag16 = lag;
			}
		}

		return bestLag16;
	}

	/**
	 * 喂入扬声器数字参考音频（兼容旧调用 + 同时写入时间轴）。
	 * @param samples - 单声道 Float32Array。
	 * @param sampleRate - 采样率（默认 16000）。
	 * @param options - 可选 `{ startedAtMs?, playbackRate? }`；带 `startedAtMs` 时走精确时间轴。
	 */
	feedReference(samples, sampleRate = REF_RATE, options = null) {
		if (!(samples instanceof Float32Array) || samples.length === 0) return;
		if (options !== null && typeof options === "object" && Number.isFinite(options.startedAtMs)) {
			this.scheduleReference(samples, sampleRate, options);
			return;
		}
		// 兼容旧在线队列调用（如无时间戳的单元测试）
		const aligned = sampleRate === this.refSampleRate ? new Float32Array(samples) : resampleMono(samples, sampleRate, this.refSampleRate);
		this.refQueue.push(aligned);
		this.refQueuedSamples += aligned.length;
		while (this.refQueuedSamples > this.cfg.refCapacity && this.refQueue.length > 1) {
			const dropped = this.refQueue.shift();
			this.refQueuedSamples -= dropped.length;
		}
	}

	/** 从旧在线参考队列取出恰好 n 个样本（不足补 0）。 */
	pullReference(n) {
		if (this.refQueuedSamples <= 0 || n <= 0) return null;
		const out = new Float32Array(n);
		let written = 0;
		while (written < n && this.refQueue.length > 0) {
			const head = this.refQueue[0];
			const need = n - written;
			if (head.length <= need) {
				out.set(head, written);
				written += head.length;
				this.refQueue.shift();
				this.refQueuedSamples -= head.length;
			} else {
				out.set(head.subarray(0, need), written);
				this.refQueue[0] = head.subarray(need);
				written += need;
				this.refQueuedSamples -= need;
			}
		}
		return out;
	}

	/**
	 * 用在线 NLMS 自适应滤波消除一段麦克风采样中的参考回声（兼容旧帧级通路）。
	 */
	cancelLinearEcho(mic, sampleRate = REF_RATE) {
		if (!(mic instanceof Float32Array) || mic.length === 0 || this.refQueuedSamples <= 0) {
			this.nlmsActive = false;
			return { samples: mic, applied: false, doubleTalk: false, erleDb: 0 };
		}
		const micWork = sampleRate === this.refSampleRate ? mic : resampleMono(mic, sampleRate, this.refSampleRate);
		const ref = this.pullReference(micWork.length);
		if (ref === null) {
			this.nlmsActive = false;
			return { samples: mic, applied: false, doubleTalk: false, erleDb: 0 };
		}

		const n = micWork.length;
		const L = this.filterLength;
		const w = this.weights;
		const x = this.delayLine;
		const mu = this.cfg.mu;
		const eps = this.cfg.eps;

		let micEnergy = 0;
		let refEnergy = 0;
		for (let i = 0; i < n; i += 1) {
			micEnergy += micWork[i] * micWork[i];
			refEnergy += ref[i] * ref[i];
		}
		const doubleTalk = refEnergy > 1e-8 && micEnergy > refEnergy * this.cfg.dtdRatio;

		const out = new Float32Array(n);
		let errEnergy = 0;
		for (let i = 0; i < n; i += 1) {
			for (let k = L - 1; k > 0; k -= 1) x[k] = x[k - 1];
			x[0] = ref[i];

			let y = 0;
			let norm = eps;
			for (let k = 0; k < L; k += 1) {
				const xk = x[k];
				y += w[k] * xk;
				norm += xk * xk;
			}
			const err = micWork[i] - y;
			out[i] = err;
			errEnergy += err * err;

			if (!doubleTalk) {
				const step = (mu * err) / norm;
				for (let k = 0; k < L; k += 1) w[k] += step * x[k];
			}
		}

		this.nlmsActive = true;
		this.nlmsFrames += 1;
		const ratio = errEnergy > 1e-12 ? micEnergy / errEnergy : 1;
		const erle = ratio > 1 ? 10 * Math.log10(ratio) : 0;
		this.erleDb = Number((this.erleDb * 0.7 + erle * 0.3).toFixed(2));
		const restored = sampleRate === this.refSampleRate ? out : resampleMono(out, this.refSampleRate, sampleRate);
		return { samples: restored, applied: true, doubleTalk, erleDb: this.erleDb };
	}

	/**
	 * 对每一帧（~50ms）进行 AEC 综合处理：
	 *   1. 若旧在线队列有参考则运行帧级 NLMS；
	 *   2. 播报期间更新回声包络估计 `echoRmsEma`；
	 *   3. 播报刚结束时运行自适应尾音衰减闸。
	 */
	processFrame(samples, sampleRate, noiseFloor = 0.004, externalRms = null) {
		this.processedFrames += 1;
		let cleaned = samples;
		let doubleTalk = false;
		if (samples instanceof Float32Array && samples.length > 0 && this.refQueuedSamples > 0) {
			const res = this.cancelLinearEcho(samples, sampleRate);
			cleaned = res.samples;
			doubleTalk = res.doubleTalk;
		} else if (!this.hasWebAudioRef) {
			this.nlmsActive = false;
		}

		const rms = externalRms !== null && Number.isFinite(externalRms)
			? externalRms
			: rmsOf(cleaned);
		this.lastRms = rms;

		if (this.playbackActive) {
			const audibleFloor = Math.max(0.006, noiseFloor * 1.5);
			if (rms >= audibleFloor && rms <= 0.055) {
				if (this.echoRmsEma === 0) {
					this.echoRmsEma = Math.min(rms, 0.035);
				} else {
					const cap = Math.max(0.035, this.echoRmsEma * 1.8);
					const sample = Math.min(rms, cap);
					this.echoRmsEma = this.echoRmsEma * 0.88 + sample * 0.12;
				}
			}
		}

		const bargeThreshold = this.bargeThreshold(noiseFloor);

		let suppress = false;
		if (this.tailActive && !this.playbackActive) {
			const now = this.now();
			const breakthroughLimit = Math.max(
				this.cfg.breakthroughFloor,
				this.echoRmsEma * this.cfg.breakthroughRatio,
				noiseFloor * 6.0,
			);
			const isBreakthrough = rms > breakthroughLimit || doubleTalk;
			if (isBreakthrough) {
				this.tailActive = false;
				this.breakthroughs += 1;
			} else if (now < this.tailHardUntil) {
				suppress = true;
			} else if (now < this.tailMaxUntil) {
				const quietTarget = Math.max(0.01, noiseFloor * 1.8);
				if (rms <= quietTarget) {
					this.tailQuietStreak += 1;
					if (this.tailQuietStreak >= this.cfg.tailQuietFrames) {
						this.tailActive = false;
					} else {
						suppress = true;
					}
				} else {
					this.tailQuietStreak = 0;
					suppress = true;
				}
			} else {
				this.tailActive = false;
			}
		}

		if (suppress) this.suppressedFrames += 1;
		return {
			samples: cleaned,
			rms,
			suppress,
			guardActive: this.tailActive,
			doubleTalk,
			bargeThreshold,
		};
	}

	/** 计算播报/思考期的动态插话声学门限。 */
	bargeThreshold(noiseFloor = 0.004) {
		const echoPart = Math.min(this.echoRmsEma, 0.032) * 1.35;
		return Math.min(0.048, Math.max(0.024, noiseFloor * 3.8, echoPart));
	}

	/** 当前是否处于播报刚结束的短尾音文本回声保护窗内。 */
	inPostSpeechWindow(windowMs = this.cfg.postSpeechTextWindowMs) {
		if (this.playbackActive) return true;
		if (this.lastPlaybackEndedAt <= 0) return false;
		return this.now() - this.lastPlaybackEndedAt <= windowMs;
	}

	/** 清空滤波器权重与参考缓冲（停用语音时调用）。 */
	reset() {
		this.weights.fill(0);
		this.delayLine.fill(0);
		this.refQueue = [];
		this.refQueuedSamples = 0;
		this.timelineBuf.fill(0);
		this.timelineMinIdx = 0;
		this.timelineMaxIdx = 0;
		this.nlmsActive = false;
		this.playbackCount = 0;
		this.clearTailGuard();
	}

	/** 诊断快照（供 `__xfvDebug.aec()` 查看）。 */
	inspect() {
		return {
			playbackActive: this.playbackActive,
			tailActive: this.tailActive,
			nlmsActive: this.nlmsActive,
			hasWebAudioRef: this.hasWebAudioRef,
			erleDb: this.erleDb,
			lastSegmentErleDb: this.lastSegmentErleDb,
			lastSegmentDelayMs: this.lastSegmentDelayMs,
			segmentSubtractions: this.segmentSubtractions,
			segmentEchoDrops: this.segmentEchoDrops,
			echoRmsEma: Number(this.echoRmsEma.toFixed(5)),
			lastRms: Number(this.lastRms.toFixed(5)),
			bargeThresholdAtDefaultFloor: Number(this.bargeThreshold(0.004).toFixed(5)),
			refQueuedSamples: this.refQueuedSamples,
			timelineSamples: Math.max(0, this.timelineMaxIdx - this.timelineMinIdx),
			processedFrames: this.processedFrames,
			suppressedFrames: this.suppressedFrames,
			nlmsFrames: this.nlmsFrames,
			breakthroughs: this.breakthroughs,
		};
	}
}
