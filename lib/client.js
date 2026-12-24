/**
 * dsh-voice-assistant —— 「壹号」语音助手（客户端 bundle，自动生成，请勿手工编辑）
 * 源码见 src/client/，由 build.mjs 从 39 个模块构建。
 */
window.__ModuleLoader__.load({
	id: "dsh-voice-assistant",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const __factories = new Map();
		const __instances = new Map();
		const __loading = new Set();

		/** 登记一个模块工厂（构建期生成，全部登记完再启动）。 */
		function __def(id, factory) {
			__factories.set(id, factory);
		}

		/**
		 * 取一个模块实例。内部 id 走本表，其余（react 等 seed）透传给 bundle 的
		 * require —— 由 DSH 的模块表负责解析。
		 */
		function __req(id) {
			if (!__factories.has(id)) return require(id);
			const hit = __instances.get(id);
			if (hit !== undefined) return hit.exports;
			if (__loading.has(id)) throw new Error("voice-assistant: 模块循环依赖 " + id);
			__loading.add(id);
			const mod = { exports: {} };
			__instances.set(id, mod);
			try {
				__factories.get(id)((patch) => Object.assign(mod.exports, patch), __req);
			} finally {
				__loading.delete(id);
			}
			return mod.exports;
		}

		__def("core/asr-preference.js", (__exports, __req) => {
			/**
			 * ASR 引擎/语言的用户偏好（UI 选择 → 持久化 → 启动恢复）。
			 *
			 * ## 为什么要独立成模块
			 *
			 * 偏好逻辑要被真机探针直接断言（"选了 sensevoice 后刷新还在不在"），
			 * 塞进 controller 的构造器里就没法脱离 DOM 单测。抽成纯函数 + 一个薄薄的
			 * storage 适配层，既方便单测，也让 localStorage 不可用时能优雅降级。
			 *
			 * ## 存储不可用时怎么办
			 *
			 * `localStorage` 在隐私模式 / 配额满 / window 代理下都可能抛。和
			 * `ledger.js` / `drag.js` 一样：读写全程 try/catch，失败就用内存兜底 ——
			 * 选择仍能在本会话内生效，只是刷新后不保留。绝不让存储故障打断语音。
			 */

			/** localStorage key（与 `xfv:v1:` 同族，便于统一管理）。 */
			const ASR_PREFERENCE_KEY = "xfv:v1:asr-preference";

			/** 用户可选引擎。与 `config.asr.engine` 白名单一致 + `auto`。 */
			const ENGINE_CHOICES = ["auto", "webspeech", "ears", "sensevoice", "http"];

			/** SenseVoice 可选语言（`engines/speech.js` 的同名常量，这里再列一份避免环）。 */
			const LANGUAGE_CHOICES = ["auto", "zh", "en", "yue", "ja", "ko"];

			/**
			 * 取存储对象；不可用返回 null。
			 * @returns localStorage 或 null。
			 */
			function storage() {
				try {
					if (typeof localStorage === "undefined" || localStorage === null) return null;
					return localStorage;
				} catch {
					return null;
				}
			}

			/**
			 * 归一化一条偏好记录（容错：非法值一律回落到默认）。
			 *
			 * @param raw - 原始对象。
			 * @returns `{ engine, language, manual }`：`manual` 表示用户是否做过明确选择。
			 */
			function normalizePreference(raw) {
				const source = raw !== null && typeof raw === "object" ? raw : {};
				const engine = ENGINE_CHOICES.includes(source.engine) ? source.engine : "auto";
				const language = LANGUAGE_CHOICES.includes(source.language) ? source.language : "auto";
				return { engine, language, manual: source.manual === true };
			}

			/** 默认偏好（未做过选择）。 */
			function defaultPreference() {
				return { engine: "auto", language: "auto", manual: false };
			}

			/**
			 * 读偏好。读不到 / 坏数据一律返回默认。
			 * @param store - 可选存储适配（便于单测注入）；省略则用 localStorage。
			 * @returns 偏好对象。
			 */
			function readPreference(store) {
				const target = store === undefined ? storage() : store;
				if (target === null) return defaultPreference();
				try {
					const text = target.getItem(ASR_PREFERENCE_KEY);
					if (typeof text !== "string" || text === "") return defaultPreference();
					return normalizePreference(JSON.parse(text));
				} catch {
					return defaultPreference();
				}
			}

			/**
			 * 写偏好。写入失败不影响返回（本会话内调用方仍持有该值）。
			 * @param preference - 偏好对象。
			 * @param store - 可选存储适配。
			 * @returns 实际写出的偏好。
			 */
			function writePreference(preference, store) {
				const value = normalizePreference(preference);
				const target = store === undefined ? storage() : store;
				if (target !== null) {
					try {
						target.setItem(ASR_PREFERENCE_KEY, JSON.stringify(value));
					} catch {
						// 存储失败：本会话仍生效，忽略。
					}
				}
				return value;
			}

			/**
			 * 生成 UI 展示用的引擎选项列表（带 label / 可用性）。
			 *
			 * `available` 由调用方按探测结论填；这里只负责固定元数据，便于单测断言
			 * "选项齐全、顺序稳定"。
			 *
			 * @param availability - `{ ears?, sensevoice?, http? }` 各引擎探测结论。
			 * @returns 选项数组 `[{ value, label, available }]`。
			 */
			function engineOptions(availability = {}) {
				const yes = (key) => availability[key] !== false;
				return [
					{ value: "auto", label: "自动（推荐）", available: true },
					{ value: "webspeech", label: "浏览器识别", available: true },
					{ value: "ears", label: "本地 Whisper（内置）", available: yes("ears") },
					{ value: "sensevoice", label: "本地 SenseVoice（内置）", available: yes("sensevoice") },
					{ value: "http", label: "上游转写", available: yes("http") },
				];
			}

			__exports({ ASR_PREFERENCE_KEY, ENGINE_CHOICES, LANGUAGE_CHOICES, normalizePreference, defaultPreference, readPreference, writePreference, engineOptions });
		});

		__def("core/audio/aec.js", (__exports, __req) => {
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

			const AEC_DEFAULTS = Object.freeze({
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
			function resampleMono(samples, fromRate, toRate) {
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
			class AcousticEchoCanceller {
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

			__exports({ AEC_DEFAULTS, resampleMono, AcousticEchoCanceller });
		});

		__def("core/audio/wav.js", (__exports, __req) => {
			/**
			 * 把浏览器录到的音频转成**本地 Whisper 能吃的** 16 kHz 单声道 PCM16 WAV。
			 *
			 * ## 为什么必须有这个文件
			 *
			 * 本地 Whisper 走 whisper.cpp 原生层，它只认一种输入：**16 kHz 单声道
			 * PCM16 WAV**。`dsh-ears` 宿主侧有一道硬校验（`assertPcm16Wav`），
			 * 格式不对直接抛 `asrAudioInvalid`，连推理都不会进。
			 *
			 * 而浏览器 `MediaRecorder` 产出的是 **webm/opus**（压缩容器）。
			 * 两者对不上 —— 于是出现那个最气人的现象：
			 *
			 * > 模型下好了、运行时也正常、设置里选了「本地 Whisper」，
			 * > 一说话却报"音频无效"，且报错文案完全指不到"格式"这件事。
			 *
			 * ## 谁本来该做这件事
			 *
			 * `dsh-ears` **自己的** UI 在做（`prepareRecordedAudioForBackend` →
			 * `normalizeRecordedAudioForLocalWhisper`）。但它只在自己的录音按钮里调，
			 * 远程方法 `transcribe(audioBase64, mimeType)` 收到什么就送什么 ——
			 * 归一化的责任在**调用方**。本插件正是调用方，所以要自己补上。
			 *
			 * ## 实现取舍
			 *
			 * - 用 `AudioContext.decodeAudioData` 解码：浏览器原生、支持 webm/opus，
			 *   不用自己解容器。
			 * - 重采样用**线性插值**（不是丢帧抽取）。丢帧会有混叠噪声，
			 *   Whisper 对这种噪声很敏感，容易编出无关的句子。
			 * - 混单声道走**声道平均**（不是只取左声道）。
			 * - 公式与 `dsh-ears` 的实现保持一致，两边产出逐字节相同 ——
			 *   这样"它自己的录音按钮能用"就能推出"我们的也能用"。
			 */

			/** 本地 Whisper 期望的采样率。 */
			const WHISPER_SAMPLE_RATE = 16000;

			/** 标准 RIFF/WAVE 头长度。 */
			const WAV_HEADER_BYTES = 44;

			/** `data` 块长度字段是 uint32，PCM16 每帧 2 字节 —— 留出头部后的上限。 */
			const MAX_WAV_SAMPLES = Math.floor(4294967251 / 2);

			/** 把有限数以外的样本（NaN/Infinity）当静音。 */
			function finiteSample(value) {
				return Number.isFinite(value) ? value : 0;
			}

			/** 裁到 [-1, 1]，防止溢出的 int16 环绕成刺耳噪声。 */
			function clippedSample(value) {
				if (value <= -1) return -1;
				if (value >= 1) return 1;
				return value;
			}

			/** Float32 样本 → int16。负半轴乘 32768、正半轴乘 32767，与主流实现一致。 */
			function pcm16Sample(value) {
				const clipped = clippedSample(finiteSample(value));
				return clipped < 0 ? Math.round(clipped * 32768) : Math.round(clipped * 32767);
			}

			/**
			 * 把各种"像 AudioBuffer"的输入归一成 `{ sampleRate, channelData, frameCount }`。
			 *
			 * 兼容两种形态：真的 `AudioBuffer`（有 `getChannelData`），以及测试里
			 * 手搓的 `{ sampleRate, channelData }` 对象。这样纯函数可以脱离浏览器测。
			 *
			 * @param input - `AudioBuffer` 或 `{ sampleRate, channelData }`。
			 * @returns 归一化后的音源。
			 */
			function sourceFromInput(input) {
				if (input === null || typeof input !== "object") throw new TypeError("audio-input-invalid");
				const sampleRate = input.sampleRate;
				if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("audio-sample-rate-invalid");
				if (Array.isArray(input.channelData)) {
					const channelData = input.channelData.map((channel) => (channel instanceof Float32Array ? channel : Float32Array.from(channel ?? [])));
					const frameCount = channelData[0]?.length ?? 0;
					for (const channel of channelData) {
						if (channel.length !== frameCount) throw new RangeError("audio-channels-mismatched");
					}
					return { sampleRate, channelData, frameCount };
				}
				const channels = input.numberOfChannels;
				if (!Number.isSafeInteger(channels) || channels < 0) throw new RangeError("audio-channels-invalid");
				const channelData = [];
				for (let channel = 0; channel < channels; channel += 1) {
					const samples = input.getChannelData(channel);
					if (!(samples instanceof Float32Array)) throw new TypeError("audio-channel-data-invalid");
					channelData.push(samples);
				}
				const frameCount = channelData[0]?.length ?? 0;
				for (const channel of channelData) {
					if (channel.length !== frameCount) throw new RangeError("audio-channels-mismatched");
				}
				if (frameCount !== input.length) throw new RangeError("audio-length-mismatched");
				return { sampleRate, channelData, frameCount };
			}

			/** 取某一帧的**单声道**样本（多声道平均）。 */
			function monoSampleAt(source, frame) {
				const { channelData } = source;
				if (channelData.length === 0) return 0;
				let average = 0;
				for (const channel of channelData) average += finiteSample(channel[frame] ?? 0) / channelData.length;
				return clippedSample(average);
			}

			/** 重采样后的总帧数（四舍五入，至少 1 帧以保留极短片段）。 */
			function whisperFrameCount(source) {
				if (source.frameCount === 0) return 0;
				return Math.max(1, Math.round((source.frameCount * WHISPER_SAMPLE_RATE) / source.sampleRate));
			}

			/**
			 * 线性插值取重采样后的第 `outputFrame` 帧。
			 *
			 * 为什么不是 `source[floor(frame * ratio)]`：抽取会引入混叠，
			 * 说话里的高频摩擦音（s/sh）会变成宽频噪声，Whisper 容易听错。
			 */
			function resampledSampleAt(source, outputFrame, outputFrameCount) {
				if (source.frameCount === 0) return 0;
				if (outputFrameCount <= 1) return monoSampleAt(source, 0);
				const position = (outputFrame * (source.frameCount - 1)) / (outputFrameCount - 1);
				const lower = Math.floor(position);
				const upper = Math.min(lower + 1, source.frameCount - 1);
				const fraction = position - lower;
				const lowerValue = monoSampleAt(source, lower);
				if (upper === lower) return lowerValue;
				return lowerValue + (monoSampleAt(source, upper) - lowerValue) * fraction;
			}

			/** 往 DataView 里写 ASCII（避免 `String.fromCharCode` 与编码歧义）。 */
			function writeAscii(view, offset, value) {
				for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
			}

			/** 写 44 字节标准 RIFF/WAVE 头（PCM、单声道、16 bit）。 */
			function writeWavHeader(view, sampleRate, sampleCount) {
				const dataBytes = sampleCount * 2;
				writeAscii(view, 0, "RIFF");
				view.setUint32(4, 36 + dataBytes, true);
				writeAscii(view, 8, "WAVE");
				writeAscii(view, 12, "fmt ");
				view.setUint32(16, 16, true); // fmt 块长度
				view.setUint16(20, 1, true); // 1 = PCM
				view.setUint16(22, 1, true); // 单声道
				view.setUint32(24, sampleRate, true);
				view.setUint32(28, sampleRate * 2, true); // 字节率
				view.setUint16(32, 2, true); // 块对齐
				view.setUint16(34, 16, true); // 位深
				writeAscii(view, 36, "data");
				view.setUint32(40, dataBytes, true);
			}

			/**
			 * `AudioBuffer`（或等价的声道数组）→ 16 kHz 单声道 PCM16 WAV。
			 *
			 * @param input - `AudioBuffer` 或 `{ sampleRate, channelData }`。
			 * @returns WAV 字节。
			 */
			function audioToPcm16Wav(input) {
				const source = sourceFromInput(input);
				const outputFrameCount = whisperFrameCount(source);
				if (!Number.isSafeInteger(outputFrameCount) || outputFrameCount < 0 || outputFrameCount > MAX_WAV_SAMPLES) {
					throw new RangeError("audio-too-large");
				}
				const wav = new Uint8Array(WAV_HEADER_BYTES + outputFrameCount * 2);
				const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
				writeWavHeader(view, WHISPER_SAMPLE_RATE, outputFrameCount);

				// Fast-path: already single-channel 16 kHz (direct PCM capture or 16 kHz buffer).
				if (source.channelData.length === 1 && source.sampleRate === WHISPER_SAMPLE_RATE && outputFrameCount === source.frameCount) {
					const samples = source.channelData[0];
					for (let frame = 0; frame < outputFrameCount; frame += 1) {
						view.setInt16(WAV_HEADER_BYTES + frame * 2, pcm16Sample(samples[frame]), true);
					}
					return wav;
				}

				// Fast-path: single-channel resampling without per-sample array allocations/averages.
				if (source.channelData.length === 1 && outputFrameCount > 1) {
					const samples = source.channelData[0];
					const lastIdx = source.frameCount - 1;
					const scale = lastIdx / (outputFrameCount - 1);
					for (let frame = 0; frame < outputFrameCount; frame += 1) {
						const pos = frame * scale;
						const lower = Math.floor(pos);
						const upper = lower < lastIdx ? lower + 1 : lastIdx;
						const v0 = finiteSample(samples[lower]);
						const sample = upper === lower ? v0 : v0 + (finiteSample(samples[upper]) - v0) * (pos - lower);
						view.setInt16(WAV_HEADER_BYTES + frame * 2, pcm16Sample(sample), true);
					}
					return wav;
				}

				for (let frame = 0; frame < outputFrameCount; frame += 1) {
					view.setInt16(WAV_HEADER_BYTES + frame * 2, pcm16Sample(resampledSampleAt(source, frame, outputFrameCount)), true);
				}
				return wav;
			}

			/**
			 * 校验字节是不是**宿主侧会接受**的那种 WAV。
			 *
			 * 这份判定是 `dsh-ears` 宿主侧 `isPcm16Mono16kWav` 的忠实复刻。
			 * 本地留一份的目的：编码出错时能**在这里**就报出来，
			 * 而不是等一个远程调用回一句看不懂的 `asrAudioInvalid`。
			 *
			 * @param bytes - WAV 字节。
			 * @returns 是否通过。
			 */
			function isPcm16Mono16kWav(bytes) {
				if (!(bytes instanceof Uint8Array) || bytes.byteLength < WAV_HEADER_BYTES) return false;
				if (String.fromCharCode(...bytes.subarray(0, 4)) !== "RIFF") return false;
				if (String.fromCharCode(...bytes.subarray(8, 12)) !== "WAVE") return false;
				const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
				let offset = 12;
				let validFormat = false;
				let hasData = false;
				while (offset + 8 <= bytes.byteLength) {
					const chunk = String.fromCharCode(...bytes.subarray(offset, offset + 4));
					const size = view.getUint32(offset + 4, true);
					const body = offset + 8;
					if (body + size > bytes.byteLength) return false;
					if (chunk === "fmt " && size >= 16) {
						validFormat =
							view.getUint16(body, true) === 1 &&
							view.getUint16(body + 2, true) === 1 &&
							view.getUint32(body + 4, true) === WHISPER_SAMPLE_RATE &&
							view.getUint16(body + 14, true) === 16;
					}
					if (chunk === "data" && size > 0) hasData = true;
					offset = body + size + (size % 2);
				}
				return validFormat && hasData;
			}

			/**
			 * Blob → 16 kHz 单声道 PCM16 WAV Blob。
			 *
			 * @param blob - 浏览器录到的音频（通常是 webm/opus）。
			 * @param options - `{ createAudioContext? }`，测试可注入假上下文。
			 * @returns `{ blob, mimeType }`；`mimeType` 恒为 `audio/wav`。
			 */
			async function blobToPcm16Wav(blob, options = {}) {
				// Fast-path: direct PCM capture already produces a canonical 16 kHz mono PCM16 WAV Blob;
				// skip creating/closing a temporary AudioContext + decodeAudioData on every utterance.
				const rawBuffer = await blob.arrayBuffer();
				const rawBytes = new Uint8Array(rawBuffer);
				if (isPcm16Mono16kWav(rawBytes)) {
					const wavBlob = blob.type === "audio/wav" ? blob : new Blob([rawBytes], { type: "audio/wav" });
					return { blob: wavBlob, mimeType: "audio/wav", bytes: rawBytes };
				}

				const create = options.createAudioContext ?? createBrowserAudioContext;
				const context = create();
				try {
					const decoded = await context.decodeAudioData(rawBuffer);
					const wav = audioToPcm16Wav(decoded);
					return { blob: new Blob([wav], { type: "audio/wav" }), mimeType: "audio/wav", bytes: wav };
				} finally {
					try {
						await context.close?.();
					} catch {
						// 关不掉就算了，不能因此让识别失败。
					}
				}
			}

			/** 造一个浏览器 `AudioContext`（本地解码要用真的）。 */
			function createBrowserAudioContext() {
				const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
				if (Ctor === undefined) throw new Error("audio-decoding-unavailable");
				return new Ctor();
			}

			__exports({ WHISPER_SAMPLE_RATE, audioToPcm16Wav, isPcm16Mono16kWav, blobToPcm16Wav, createBrowserAudioContext });
		});

		__def("core/barge-policy.js", (__exports, __req) => {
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
			const { normalizeForEcho, longestCommonSubstringLen, positionalMatchRatio, phoneticEchoRatio } = __req("core/echo.js");
			const { ECHO_WINDOW_MS } = __req("core/constants.js");

			/**
			 * 打断所需的净字符下限（去标点/空白/符号后的字数）。
			 *
			 * 取 4 而不是 2：真机噪声幻觉的实测家族是「嗯。」「我。」「对。」（1–2 字）
			 * 与「The.」「you」（2–3 个字母），4 字恰好把这一族全挡掉；
			 * 而一句真正的插话（"等一下""我说错了""换成 hg38"）都远超 4 字。
			 */
			const BARGE_MIN_CHARS = 4;

			/**
			 * 与"助手最近说过的话"的字符重叠率上限。
			 *
			 * 达到或超过它即判为回音的变形体（不放行打断）。
			 * 取 0.7：留 30% 的余量给识别噪声与用户新增的字，同时仍能抓住
			 * "整句被同音转写"的回音（那种情况重叠率通常 > 0.85）。
			 */
			const BARGE_OVERLAP_RATIO = 0.7;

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
			const BARGE_CUES = [
				"停", "停下", "停一下", "先停", "等等", "等一下", "等一等", "先别", "打住",
				"别念了", "别说了", "停止播报", "安静", "闭嘴",
			];

			/**
			 * 打断**意图词**：短，但语义明确就是"换个说法 / 重来 / 纠正我"（V2.8）。
			 * 绝不收工单闸确认类词（好/好的/确认/可以/对/是的）。
			 *
			 * @see BARGE_CUES - 叫停类提示词（同一豁免机制的另一半）。
			 */
			const BARGE_INTENTS = [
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
			function bargeMinChars(config) {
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
			function isBargeCue(text) {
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
			function bargeCueKind(text) {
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
			function isBargeWorthy(text, spoken, options = {}) {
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

			__exports({ BARGE_MIN_CHARS, BARGE_OVERLAP_RATIO, BARGE_CUES, BARGE_INTENTS, bargeMinChars, isBargeCue, bargeCueKind, isBargeWorthy });
		});

		__def("core/chime.js", (__exports, __req) => {
			/**
			 * 提示音（WebAudio 合成）。
			 *
			 * ## 为什么不用音频文件
			 *
			 * 三个理由：
			 *   1. 插件包里多两个 wav 就要多两条静态路由，多两层缓存与 404 的可能；
			 *   2. 提示音需要**极短延迟**（唤醒要"喊完就响"），合成比加载快；
			 *   3. 可以按状态微调音高，不必为每种状态备一个文件。
			 *
			 * 合成参数是刻意的：唤醒用**上行**两个音（880→1320Hz，像"叮咚"向上），
			 * 休眠用**下行**（660→440Hz），错误用低音短促。人耳对上行/下行的
			 * 方向感知非常稳定，闭着眼也能分清"被听到了"和"睡过去了"。
			 */

			/** 单例 AudioContext。浏览器限制同时存在的 AudioContext 数量，复用即可。 */
			let context = null;

			/**
			 * 取（或创建）AudioContext。
			 *
			 * 浏览器的自动播放策略要求 AudioContext 在**用户手势**之后才能出声。
			 * 这里只创建不解锁；解锁交给第一次点击（`unlockAudio`）。
			 *
			 * @returns AudioContext 或 `null`（环境不支持时）。
			 */
			function ensureContext() {
				if (context !== null) return context;
				const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
				if (typeof Ctor !== "function") return null;
				try {
					context = new Ctor();
				} catch {
					return null;
				}
				return context;
			}

			/**
			 * 解锁音频（必须在用户手势的同步调用栈里执行）。
			 * @returns 是否成功进入 running 状态。
			 */
			function unlockAudio() {
				const ctx = ensureContext();
				if (ctx === null) return false;
				if (ctx.state === "suspended" && typeof ctx.resume === "function") {
					ctx.resume().catch(() => {
						// 某些浏览器在没有手势时 resume 会 reject，忽略即可。
					});
				}
				return true;
			}

			/**
			 * 播放一个音。
			 *
			 * @param ctx - AudioContext。
			 * @param frequency - 起始频率（Hz）。
			 * @param startAt - 相对当前时间的起始秒数。
			 * @param duration - 持续秒数。
			 * @param peak - 峰值增益（0–1）。
			 * @param endFrequency - 结束频率（用于滑音）。
			 */
			function tone(ctx, frequency, startAt, duration, peak, endFrequency) {
				const oscillator = ctx.createOscillator();
				const gain = ctx.createGain();
				oscillator.type = "sine";
				const t0 = ctx.currentTime + startAt;
				oscillator.frequency.setValueAtTime(frequency, t0);
				if (typeof endFrequency === "number") {
					oscillator.frequency.exponentialRampToValueAtTime(Math.max(40, endFrequency), t0 + duration);
				}
				// 指数包络：起音 15ms、衰减到近似 0，避免爆音（矩形包络会有"咔"声）。
				gain.gain.setValueAtTime(0.0001, t0);
				gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.015);
				gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
				oscillator.connect(gain).connect(ctx.destination);
				oscillator.start(t0);
				oscillator.stop(t0 + duration + 0.02);
			}

			/** 各类提示音的参数表。 */
			const TONES = {
				/** 唤醒：上行两音。 */
				wake: [
					{ frequency: 880, startAt: 0, duration: 0.1, peak: 0.16 },
					{ frequency: 1320, startAt: 0.1, duration: 0.16, peak: 0.14 },
				],
				/** 休眠：下行两音，更轻。 */
				sleep: [
					{ frequency: 660, startAt: 0, duration: 0.12, peak: 0.12 },
					{ frequency: 440, startAt: 0.12, duration: 0.2, peak: 0.1 },
				],
				/** 收到：单音，用于"已进入待机/已提交"。 */
				ack: [{ frequency: 1046, startAt: 0, duration: 0.08, peak: 0.1 }],
				/** 错误：低音短促下滑。 */
				error: [{ frequency: 320, startAt: 0, duration: 0.22, peak: 0.14, endFrequency: 180 }],
			};

			/**
			 * 播放提示音。
			 *
			 * @param kind - `wake` | `sleep` | `ack` | `error`。
			 * @returns 是否真的播了（音频不可用时返回 false，调用方不必处理）。
			 */
			function playChime(kind) {
				const ctx = ensureContext();
				if (ctx === null) return false;
				if (ctx.state === "suspended") {
					ctx.resume().catch(() => {});
				}
				const tones = TONES[kind] ?? TONES.ack;
				try {
					for (const toneSpec of tones) {
						tone(ctx, toneSpec.frequency, toneSpec.startAt, toneSpec.duration, toneSpec.peak, toneSpec.endFrequency);
					}
					return true;
				} catch {
					return false;
				}
			}

			__exports({ unlockAudio, playChime });
		});

		__def("core/constants.js", (__exports, __req) => {
			/**
			 * 常量与状态词表。
			 *
			 * 单独成文件的原因：状态名同时被状态机、UI 文案、日志三处消费。
			 * 散着写字面量，改名时必然漏一处（表现为日志说 `awake`、界面显示 `active`，
			 * 排查时对不上号）。
			 */

			/** 本机 API 前缀，必须与宿主半 `lib/routes.js` 的 `API_PREFIX` 一致。 */
			const API_PREFIX = "/plugins/dsh-voice-assistant/api";

			/** 六态状态机。 */
			const STATES = {
				/** 未启用：没有申请麦克风，没有识别，也不占音频设备。 */
				OFF: "off",
				/** 待机：麦克风常开，只等唤醒词。这是"一直在线"的状态。 */
				STANDBY: "standby",
				/** 已唤醒：正在听这一轮指令。 */
				ACTIVE: "active",
				/** 思考中：指令已进会话，等 agent 回话。 */
				THINKING: "thinking",
				/** 播报中：正在念回答。 */
				SPEAKING: "speaking",
				/** 休眠：麦克风已释放，只能靠点击/提示音/agent 消息唤醒。 */
				SLEEPING: "sleeping",
			};

			/** 界面文案（中文，直接显示）。 */
			const STATE_LABEL = {
				[STATES.OFF]: "未启用",
				[STATES.STANDBY]: "待机中",
				[STATES.ACTIVE]: "正在听",
				[STATES.THINKING]: "思考中",
				[STATES.SPEAKING]: "播报中",
				[STATES.SLEEPING]: "休眠",
			};

			/** 状态 → 语音球主色（与 accent 叠加，不改用户设的强调色）。 */
			const STATE_TONE = {
				[STATES.OFF]: "muted",
				[STATES.STANDBY]: "calm",
				[STATES.ACTIVE]: "live",
				[STATES.THINKING]: "work",
				[STATES.SPEAKING]: "speak",
				[STATES.SLEEPING]: "sleep",
			};

			/**
			 * 事件名。
			 *
			 * 用 `动词` 而不是 `状态` 命名：`wake` 而不是 `awake`、`reply` 而不是 `replied`。
			 * 状态机处理的是"发生了什么"，不是"现在是什么" —— 后者会把推断逻辑
			 * 从状态机里漏到调用方。
			 */
			const EVENTS = {
				START: "start",
				STOP: "stop",
				WAKE: "wake",
				/**
				 * 用户抢话打断播报（V2.6）：与 `WAKE` 分开，便于在流水里区分
				 * 「用户开口打断」与「用户手动唤醒」。两者都落到 `active`，
				 * 但只有 INTERRUPT 会先抓取播报断点。
				 */
				INTERRUPT: "interrupt",
				COMMAND: "command",
				THINKING: "thinking",
				REPLY: "reply",
				SPEAK_END: "speak-end",
				AGENT_MESSAGE: "agent-message",
				IDLE: "idle",
				SLEEP: "sleep",
				ERROR: "error",
				RESUME: "resume",
			};

			/**
			 * 识别器把连续语音切成**片段**所需的静音时长（毫秒）。
			 *
			 * 注意这是**引擎内部的切段粒度**，不是"一轮说完了"的判据 ——
			 * 片段会被上层（`controller`）累加成整轮，见 `SILENCE_SUBMIT_MS`。
			 *
			 * 为什么引擎还要切：Web Speech 会因静默自动结束会话、VAD 段太长会拉高
			 * 转写延迟；切成小段可以让字幕实时出现、让转写尽早开始。
			 * 这个值**越小**，"一轮结束"的判定越贴近 `SILENCE_SUBMIT_MS`
			 * （总延迟 ≈ 本值 + `SILENCE_SUBMIT_MS`），所以保持得比较短。
			 */
			const UTTERANCE_SETTLE_MS = 900;

			/**
			 * 判定"这一轮说完了"所需的静音时长（毫秒），默认 **500ms**（V2.6 双工架构）。
			 *
			 * ## 为什么不能贴着引擎的切段粒度
			 *
			 * 旧设计把"引擎切段"直接当成了"一轮说完了"：900ms（网页识别）/ 700ms（VAD）
			 * 静音就提交。这对**打字**够用，对**说话**完全不够 —— 人表达一段完整意图时，
			 * 句中的停顿（想词、换气、列举）轻松超过 1 秒。结果助手在用户说到一半时
			 * 就把半句话提交上去，用户看到的是"它只回了我前半句"。
			 *
			 * ## V2.6 改回 500ms：为什么这次不怕截半句
			 *
			 * 上面的顾虑本身没错，它是 3 秒档存在的全部理由。V2.6 之所以敢收到 500ms，
			 * 是因为**补上了当时没有的那个机制**：全双工打断。
			 *
			 *   - 旧行为：截了半句 → 模型只能答前半句 → 用户必须重说一遍（纯损失）。
			 *   - 新行为：截了半句 → 助手开始答 → **用户继续说就被听出来** →
			 *     打断（播报态）/ 丢弃重来（思考态）→ 用户零成本接着说下去。
			 *
			 * 也就是说，"快速提交"的代价从"用户必须重说"降级成了"用户接着说完即可"，
			 * 于是延迟收益（每轮少等 2.5 秒）第一次真正超过截断代价。
			 *
			 * ## ⚠️ 感知延迟不是 500ms（务必读这段）
			 *
			 * 本值只是**上层轮次门槛的静音判据**。片段到达之前这个计时**根本不会开始**，
			 * 而片段由引擎 VAD 切出，常规档要静音 **700ms** 才收尾（见 `lib/asr` 的
			 * `vadSilenceFrameCount` 一档），网页识别另有 `UTTERANCE_SETTLE_MS = 900ms`
			 * 的切段粒度。所以**实际感知延迟 ≈ VAD 收尾（700–900ms）+ 本值**，
			 * 量级在 **1.2 秒左右**，不是 500ms。
			 *
			 * 本次需求只下改提交层（用户明确选择"只改提交阈值"）。要真把感知延迟压到
			 * 500ms 量级，必须连 VAD 收尾帧数一起下调 —— 那会同时拉低识别精度、
			 * 并让片段更碎（多几次提交），是另一笔账，未做。
			 *
			 * ## 为什么不干脆做成 0（听到就提交）
			 *
			 * 0 会把**同一句话的每个片段都提交一次**，一个意图被拆成多轮，且每轮都
			 * 触发一次润色 + 路由（两次 LLM 往返）。500ms 是"能区分片段边界"的最小值：
			 * 引擎自身切段就要 700ms 静音，人若真在两段之间停了这么久，那本来就
			 * 接近一次换气停顿，提交是可接受的。
			 *
			 * ## 逃生口
			 *
			 * 不必干等：单击语音球（`controller.primaryAction`）＝「我说完了，现在提交」。
			 * 反过来，若发现"话说到一半被提交"太频繁，可在设置面板把「停止时长」调大，
			 * 或调大 `cordis.patch.yml` 的 `turn.silenceMs`（夹取范围 500ms–10min）。
			 *
			 * 唤醒词判定**不受**它影响：走的是中间结果（`handlePartial`），
			 * 喊「壹号」依旧实时响应，否则用户会以为喊不动。
			 */
			const SILENCE_SUBMIT_MS = 500;

			/**
			 * 播报结束后，重新打开麦克风前的保护间隔（毫秒）。
			 *
			 * `speechSynthesis` / `HTMLAudio` 的 `onend` 可能在**音频真正放完**之前就触发
			 * （外放设备还有余响）。若此时立刻重开麦克风，助手会把自己刚念的尾音录回去、
			 * 当成用户的新指令提交 —— 这正是"自说自话"闭环的声学入口。
			 * 留一段静默再开麦，从物理上切断这条回路。
			 *
			 * 取值权衡：太短挡不住余响，太长会吃掉用户抢答的第一个词。
			 * 700ms 约等于典型房间混响 + 一句短词的时长。
			 */
			const ECHO_GUARD_MS = 700;

			/**
			 * "回声"比对的回溯窗口（毫秒）。
			 *
			 * 只把手动/播报说过的文本在近一段时间内视为可能的回声来源；
			 * 太久以前说过的话不该再挡住用户的新指令（用户完全可能重复同一个词）。
			 */
			const ECHO_WINDOW_MS = 30000;

			/**
			 * 单轮累积的硬上限（毫秒）。
			 *
			 * 判据是"静音满 `SILENCE_SUBMIT_MS` 才算说完"，那么**连续不断**说话就永远
			 * 不会触发提交：用户唠 10 分钟，累积文本会无限膨胀，最后把模型的上下文撑爆。
			 * 这是纯逻辑上的缺陷，不是用户意图，所以加一道安全阀：到点无论如何提交一次。
			 * 取 5 分钟 —— 长到不会打断任何正常表达，短到能兜住极端情况。
			 */
			const MAX_TURN_MS = 300000;

			/** 唤醒后，如果一句话都没听到，多久回到待机（避免一直"正在听"却不回应）。 */
			const WAKE_GRACE_MS = 12000;

			/**
			 * 两次唤醒应答之间的最小间隔（毫秒，V2.4.7）。
			 *
			 * 同一句「壹号」可能被判两次：内置 ASR 的 VAD 把它切成两段（各段都识别出
			 * 唤醒词），或流式引擎的中间结果与最终结果各命中一次。不去重的话用户会听到
			 * **两遍**应答，听起来像助手卡住了在重复自己。
			 *
			 * 取 3 秒：短到"用户隔几秒再喊一次"仍会应答，长到能吃掉同一句的重复判定。
			 */
			const WAKE_ACK_DEDUPE_MS = 3000;

			/**
			 * 唤醒应答的兜底文案。
			 *
			 * 归一化后的配置一定带 `wake.ackText`（宿主侧 `text()` 有兜底），但**单测**里
			 * 的 `config` 是手搓的、可能没有这一项；缺了就会念出一句 `undefined`。
			 * 与 `lib/config.js` 的默认值保持同口径。
			 *
			 * 为什么不能短：文本级回声防线（`echo.js`）有 **4 字**下限，太短的应答被
			 * 麦克风录回来时够不到下限，会被当成用户的新指令而提交。当前 6 字留有余量。
			 */
			const WAKE_ACK_FALLBACK = "嗯，我在，您请说。";

			/** 播报分句长度上限：过长的句子会一次性占满 TTS 队列，打断响应变慢。 */
			const SPEECH_CHUNK_MAX = 80;

			/**
			 * 进入播报态后多久才承认"用户的插话"（毫秒，V2.6 阶段 1）。
			 *
			 * 刚切到 `speaking` 时引擎里可能还残着上一段识别结果；并且 TTS 刚出声、
			 * 房间余响最强。500ms 后再把非回声文本当作打断，能挡住绝大多数误触发，
			 * 用户体感上仍然是"一张嘴就停"（识别本身还有约 1 秒片段延迟）。
			 * 这只管**自动打断**；手动点球打断不受影响。
			 */
			const BARGE_ARM_MS = 500;

			__exports({ API_PREFIX, STATES, STATE_LABEL, STATE_TONE, EVENTS, UTTERANCE_SETTLE_MS, SILENCE_SUBMIT_MS, ECHO_GUARD_MS, ECHO_WINDOW_MS, MAX_TURN_MS, WAKE_GRACE_MS, WAKE_ACK_DEDUPE_MS, WAKE_ACK_FALLBACK, SPEECH_CHUNK_MAX, BARGE_ARM_MS });
		});

		__def("core/controller.js", (__exports, __req) => {
			/**
			 * 语音控制器：把状态机、识别引擎、播报器、会话桥接成一条闭环。
			 *
			 * ## 一条指令的完整生命周期
			 *
			 * ```
			 * 待机 ──「壹号」──▶ 已唤醒（提示音）
			 *                     │
			 *                     ├─ 听到指令 ─▶ 润色(宿主) ─▶ 写入会话 ─▶ 思考中
			 *                     │                                        │
			 *                     └─ 12s 无话 ─▶ 待机                       ▼
			 *                                                          播报中（麦克风关闭）
			 *                                                              │
			 *                                            播完 ─▶ 正在听（接着能说，不必再唤醒）
			 *                                                              │
			 *                                                    60s 无语音 ─▶ 休眠
			 * ```
			 *
			 * 注意**播报不归"思考"**：`thinking` 是"指令已进会话、等 agent 回话"，
			 * 一旦有回答落地就转 `speaking`。播完落到 `active` —— 助手说完就直接进入
			 * 可续话的听写态，用户接着说话即可（含"不对，我是说…"这类纠正）。
			 * 收尾交给 `active` 里的**休眠计时**（默认 60s 无语音）：这样"播报完没有
			 * 语音输入 60 秒才休眠"这条需求才成立。
			 *
			 * 历史：播完曾经落到 `standby`，而 `standby` **不参与**休眠计时 ——
			 * 于是每答完一轮都得重新喊「壹号」，多轮对话被硬切成一句一唤醒。
			 * 见 `machine.js` 顶部对这一格的长注释。
			 *
			 * 休眠期间唯一的入向信号是**会话事件**：agent 跑完一轮（`turn/end`）就播报，
			 * 实现需求 5 的"被 agent 消息唤醒后播报"。这一点不依赖麦克风，
			 * 所以休眠真的可以关掉音频设备。
			 *
			 * V1.3 起多一条入向信号：**worker 汇报**。壹号路由到专家后留在根会话，只把
			 * 任务交给 `/delegate`；专家完成后由宿主汇总要点入队，客户端经 `/reports`
			 * 按完成先后逐条播报。全过程不切会话、不旁听中间输出。
			 *
			 * ## 三个必须守住的约束
			 *
			 * 1. **播报时关麦**。不关的话，TTS 的声音会被自己识别回去，
			 *    形成"自问自答"的死循环 —— 这是语音助手最经典的翻车方式。
			 * 2. **每次开口都重置休眠计时**。否则用户连续对话到第 59 秒，
			 *    助手会在对方说到一半时睡过去。
			 * 3. **late result 必须丢弃**。识别是流式的，回调可能在状态已切换
			 *    （例如已进入 thinking）之后才到达；用 `epoch` 计数丢弃跨代结果，
			 *    否则会出现"上一句被当成新指令又发一遍"。
			 */
			const { EVENTS, STATES, STATE_LABEL, WAKE_GRACE_MS, WAKE_ACK_DEDUPE_MS, WAKE_ACK_FALLBACK, ECHO_GUARD_MS, SILENCE_SUBMIT_MS, BARGE_ARM_MS } = __req("core/constants.js");
			const { VoiceMachine } = __req("core/machine.js");
			const { findWake } = __req("core/wakeword.js");
			const { Speaker } = __req("core/tts.js");
			const { VoiceSession } = __req("core/session.js");
			const { TurnGate } = __req("core/turn.js");
			const { EchoGuard, detectEcho, stripMixedEcho } = __req("core/echo.js");
			const { AcousticEchoCanceller } = __req("core/audio/aec.js");
			const { QuestionBridge, matchAnswer, speakQuestion } = __req("core/questions.js");
			const { playChime, unlockAudio } = __req("core/chime.js");
			const { createPlaybackLedger, createSeqWatermark, withinCatchup } = __req("core/ledger.js");
			const { polish, route, polishAndRoute, delegate, reports: fetchReports, interactions: fetchInteractions, taskAnnounce, taskReply, taskRef, taskAppend, listExperts, addExpert, removeExpert, listSessions, createSession, switchSession, closeSession, setSessionStatus, renameSession, asrWarm, log, warn } = __req("core/runtime.js");
			const { parseExpertCommand, formatCommandSpeech, parseSessionCommand, formatSessionSpeech } = __req("core/expert-commands.js");
			const { WebSpeechEngine, isAvailable: webSpeechAvailable } = __req("core/engines/webspeech.js");
			const { HttpAsrEngine, isAvailable: httpAsrAvailable } = __req("core/engines/http.js");
			const { makeEarsRecognizer, probeEars } = __req("core/engines/ears.js");
			const { makeSpeechRecognizer, probeSpeech, SPEECH_LANGUAGES } = __req("core/engines/speech.js");
			const { readPreference, writePreference, normalizePreference } = __req("core/asr-preference.js");
			const { readWakePreference, writeWakePreference } = __req("core/wake-preference.js");
			const { readSilencePreference, writeSilencePreference } = __req("core/silence-preference.js");
			const { listeningPolicy, applyListeningPolicy } = __req("core/listen-policy.js");
			const { createThreadMemory, browserStorage, isResumeIntent, makeResumeHint } = __req("core/thread-memory.js");
			const { classifyOrderReply, renderOrderSpeech, isOrderLive, requiresWorkOrder, ORDER_EXPIRED_TEXT, ORDER_CANCELLED_TEXT } = __req("core/work-order.js");
			const { classifySmallTalk } = __req("core/small-talk.js");
			const { isBargeWorthy, isBargeCue, bargeCueKind, bargeMinChars } = __req("core/barge-policy.js");

			/** 通知在界面上停留的时长（毫秒）。 */
			const NOTICE_TTL_MS = 4200;

			/**
			 * 结果确认窗口的兜底时长（毫秒，10 分钟）。
			 *
			 * 只有 `config.tasks.confirmWindowMs` 整块缺失时才用它（例如宿主太老、
			 * 或浏览器里手工搓了一个 config）。**不是**"默认值"—— 默认值在
			 * `lib/config.js` 里，这里只是"连配置都没有"时的最后一道防线。
			 */
			const TASK_CONFIRM_WINDOW_FALLBACK_MS = 600000;

			/**
			 * 「无 turn 号兜底闸」的有效期（毫秒，5 秒）。
			 *
			 * 只在宿主**没给 turn 号**时才走这条退路（真机给号，走集合精确匹配；
			 * 主要给测试缝与老宿主兜底）。设时限的理由：那是一个**一次性布尔**，
			 * 它必须自己会过期 —— 否则一旦"被丢弃那一轮的 `turn/end` 始终没来"
			 * （例如 cancel 干脆掐掉了它），标记就会一直挂着，把用户**之后某一轮
			 * 正常回答**当成"被丢弃的那一轮"静默吞掉。静默吞回答是最坏的一类失败
			 * （话对上了、界面却没反应），所以宁可让它到点自废。
			 *
			 * ## 为什么是 5 秒（这个数不是拍的）
			 *
			 * 两个事件的**到达时间量级差得很远**，窗口取在两者之间：
			 *
			 *   - 被 cancel 的那一轮：`session.cancel()` 直接掐断 agent loop，
			 *     它的 `turn/end` 在**毫秒到一两秒**内到。
			 *   - 用户的**新一轮**：要先攒够静音（500ms）→ 润色（LLM，最长 8s）
			 *     → 路由（最长 10s）→ 才提交进会话 → agent 跑完才有 `turn/end`。
			 *     整条链路是**秒到十几秒**级。
			 *
			 * 所以 5 秒足以覆盖"被丢弃那轮的收尾"，又远短于"新一轮的回答落地"，
			 * 兜底闸不会跨到下一轮去误吞它。
			 */
			const DISCARD_FALLBACK_MS = 5000;

			/** 语音历史保留条数（HUD 只显示最近几条）。 */
			const HISTORY_LIMIT = 4;

			/** V2.4：会话状态 → 中文（与宿主 `SESSION_STATUS_LABEL` 同口径）。 */
			function statusWord(session) {
				if (session?.status === "active" || session?.active === true) return "活跃";
				if (session?.status === "finished") return "完结";
				if (session?.status === "suspended") return "挂起";
				// 老宿主没有 status 字段：按 active 布尔反推，不谎报"挂起"。
				return session?.active === true ? "活跃" : "挂起";
			}

			/** 语音控制器。 */
			class VoiceController {
				/**
				 * @param options - `{ ctx, config, fromHost }`。
				 */
				constructor(options) {
					this.ctx = options.ctx;
					this.config = options.config;
					this.fromHost = options.fromHost === true;
					/**
					 * 宿主 IO 的可注入替身（默认用真实的 HTTP 封装）。
					 *
					 * ## 为什么需要这条缝
					 *
					 * 工单闸的核心断言是**「到用户确认之前，`/delegate` 一次都没被调」**
					 * —— 而 `delegate` 是有副作用的那一步。单测里不能真发 HTTP，也不能
					 * 用"界面上出现了工单文案"来代替（那是假绿：文案出现不代表派单被拦）。
					 *
					 * `runtime.js` 导出的是 ESM 绑定，**导入方无法重新赋值**，所以只能由
					 * 控制器自己持有一层可替换的引用。这与 `createSensevoiceTranscriber
					 * (config, sherpa)` 可注入 sherpa 是同一条既有惯例。
					 *
					 * 只有 `route` / `delegate` 两个入缝 —— 它们正是本需求要拦的那条边，
					 * 其余 IO 替身测试照旧直接覆盖控制器上的方法（`speaker` / `notice`）。
					 *
					 * @param options.io - `{ route?, delegate? }`。
					 */
					this.routeFn = options.io?.route ?? route;
					this.delegateFn = options.io?.delegate ?? delegate;
					/**
					 * V2.5 结果确认的两个 IO 缝。
					 *
					 * 与 `routeFn` / `delegateFn` 同一条理由，而且更必要：这条链路的
					 * 核心断言是「**念完汇报之后**才置 `announced`」与「用户的否定
					 * 绝不能被判成点头」—— 前者要靠观察"宿主到底收没收到那次回调"，
					 * 后者要靠观察"宿主回的 action 是什么"。两条都过不了 HTTP 替身。
					 *
					 * @param options.io - `{ taskAnnounce?, taskReply?, taskRef?, taskAppend? }`。
					 */
					this.taskAnnounceFn = options.io?.taskAnnounce ?? taskAnnounce;
					this.taskReplyFn = options.io?.taskReply ?? taskReply;
					/**
					 * 需求变更：点名任务的判定与追加（走宿主，判据只有一份）。
					 *
					 * 两个都必须可注入 —— 单测要能观察"到底有没有把用户原话送上去"
					 * 以及"宿主回 `none` 时有没有继续走普通链路"。用 HTTP 替身测不了
					 * 这两条（那正是"假绿"的典型形态）。
					 */
					this.taskRefFn = options.io?.taskRef ?? taskRef;
					this.taskAppendFn = options.io?.taskAppend ?? taskAppend;

					/**
					 * 用户在 UI 里选的 ASR 偏好（`{ engine, language, manual }`）。
					 *
					 * `manual=true` 表示用户明确选过 —— 这一选择**优先于配置文件**，
					 * 刷新后从 localStorage 恢复。但"自动降级链"仍在：手动选的引擎若
					 * 运行时失败，照样按死名单回退到其它可用引擎（见 fail()）。
					 *
					 * ⚠️ 必须在 `createEngine()` 之前读：配置若强制 `sensevoice`，
					 * 引擎构造时就要取 `asrPreference.language`。曾在 V2.1 把它放在
					 * 构造函数末尾，结果首帧 `this.asrPreference` 还是 undefined，
					 * `Cannot read properties of undefined (reading 'language')`
					 * 直接让整个语音球装配失败（界面上看就是"卡通不见了"）。
					 */
					this.asrPreference = readPreference();
					if (this.asrPreference.manual === true) {
						// 用户选过 sensevoice 时语言一并带过来；其它引擎语言不影响。
						this.config = { ...this.config, asr: { ...this.config.asr, engine: this.asrPreference.engine } };
					}

					// V2.4.2：休眠常听开关。用户在设置面板选过就覆盖配置值（刷新保留），
					// 没选过用配置的默认值（true）。必须在 machine/engine 之前读好。
					const savedKeepWake = readWakePreference();
					if (savedKeepWake !== null) {
						this.config = { ...this.config, sleep: { ...this.config.sleep, keepWakeWord: savedKeepWake } };
					}

					// 「停止时长」（静音提交阈值）：宿主值先留底，「跟随配置」要能原样退回去。
					// 用户偏好在 TurnGate 构造前覆盖，避免首轮就用错阈值。
					this.baseSilenceMs = Number.isFinite(this.config.turn?.silenceMs)
						? this.config.turn.silenceMs
						: SILENCE_SUBMIT_MS;
					this.stopSilencePreference = readSilencePreference();
					if (this.stopSilencePreference !== null) {
						this.config = { ...this.config, turn: { ...this.config.turn, silenceMs: this.stopSilencePreference } };
					}

					this.machine = new VoiceMachine(STATES.OFF);
					this.listeners = new Set();
					this.generation = 0;

					this.snapshot = {
						status: STATES.OFF,
						label: STATE_LABEL[STATES.OFF],
						partial: "",
						heard: "",
						answer: "",
						/** V2.6：续话时注入润色的断点提示（读一次即清）。 */
						resumeHint: "",
						notice: "",
						noticeKind: "info",
						history: [],
						powered: false,
						engine: this.pickEngineName(),
						sessionId: null,
						polishVia: "",
						/** 两层架构：本条指令路由给了哪位 worker（空 = 未路由/路由失败）。 */
						routedWorker: "",
						routeVia: "",
						/**
						 * V1.3 委托汇报 / 需求④互动：当前已派给 worker、还在后台执行的任务数（界面显示"处理中"）。
						 */
						pendingDelegations: 0,
						/** 最近一条互动播报（HUD 显示用；三类共用这一条摘要）。 */
						lastReport: "",
						/** 最近一条互动的类型（`approval` / `question` / `report`；空 = 还没有）。 */
						lastInteractionKind: "",
						error: "",
						/** 已攒下、尚未提交的整轮发言（界面显示"听到（待提交）"）。 */
						pending: "",
						/** 本次静音计时的截止时刻（毫秒时间戳），`null` = 没有在计。 */
						pendingDueAt: null,
						/** 「停止时长」变更时间戳：面板靠它重渲染（纯 config 变更不会推快照）。 */
						stopDurationAt: 0,
						/**
						 * 语音指令当前会进哪个会话（跨会话功能的唯一关键信息）。
						 *
						 * 为什么入快照而不是让 UI 现算：`describe()` 要读会话投影并做
						 * 标题查找，每次渲染都调一遍纯属浪费；而且切换后必须**主动**
						 * 推一次，UI 才知道要重渲染。跟着 `patch()` 走天然有这两点。
						 */
						sessionTarget: { mode: "", label: "尚未建立", id: null },
						/**
						 * V2.4 需求④：每位专家名下的会话清单（含 `status`）。
						 *
						 * 形状 `{ [workerId]: {sessions:[{sessionId,label,status,active}], activeSessionId} }`。
						 * 为什么入快照治：面板里的状态按钮要"当前是什么状态"才点得明白，
						 * 而这个数据来自宿主（每次改完都要重拉），必须由 controller 主动推。
						 */
						expertSessions: {},
						/**
						 * 当前正等着用户语音作答的问题（没有则为 `null`）。
						 *
						 * 形状 `{ callId, state, spoken, questions }`：
						 *   - `state` 为 `open` / `continued`；只有 `continued` 能语音作答
						 *     （`open` 期界面问题卡还在，用户能直接点）；
						 *   - `spoken` 是念出来的那句原文，界面显示用（用户不一定听清）。
						 *
						 * 为什么入快照而不是让 UI 现算：问答桥是**回调驱动**的，
						 * UI 只有拿到一次推送才知道"现在有条问题在等答"。
						 */
						question: null,
						/**
						 * V2.4.8：正等用户语音确认的工单（没有则为 `null`）。
						 *
						 * 形状 `{ id, task, workerId, workerLabel, speech, createdAt, timeoutMs }`。
						 *
					 * 为什么入快照：界面上必须**看得到**"它听到了什么、准备派给谁" ——
					 * 工单的整个价值就是让用户能核对；只留在控制器的私有字段里，
					 * 用户就只能靠耳朵听一遍，听漏一个字就核不出来。
					 */
						pendingWorkOrder: null,
						/**
						 * V2.5 正等用户确认的**任务结果**（没有则为 `null`）。
						 *
						 * 形状 `{ id, label, task, speech, deadline }`。
						 *
						 * 为什么入快照：界面上必须看得到"它刚才报的是哪件事、还在等谁点头"。
						 * 确认窗口长（10 分钟），用户中途很可能去干别的了 —— 回来时
						 * 面板上还留着那行字，他才知道"哦，还有一个在等我确认"。
						 * 这与工单（20 秒、就在嘴边）的取舍不同：那个来不及看屏幕，
						 * 这个恰恰是靠屏幕才能想起。
						 */
						pendingTaskConfirm: null,
						/**
						 * 需求变更：正等用户点头的**追加**（没有则为 `null`）。
						 *
						 * ## 为什么单独一张、不复用工单闸或结果确认
						 *
						 * 三者的**判据完全不同**，混用一张会让"确认"指错东西：
						 * - 工单闸：判"要不要派这单新的"（`classifyOrderReply`）；
						 * - 结果确认：判"这个结果行不行"（`classifyTaskReply`）；
						 * - 追加：判"这条补充要求对不对"（走 `classifyOrderReply` 同一套
						 *   确认/取消词，但**动作**是改同一 id 的正文并重跑）。
						 *
						 * 合成一张的后果是用户说"确认"时，系统要在三种语义里猜一种 ——
						 * 而猜错是**不可逆**的（追加会真的改掉任务正文并重跑）。
						 *
						 * ## 生命周期
						 *
						 * 与工单闸同档：**每个状态迁走时都丢掉**（进播报态会关麦、休眠
						 * 等于助手哑了）。它比结果确认更紧，因为结果确认不拦任何东西，
						 * 而这张挂起正等着用户的一句话。
						 */
						pendingAppend: null,
					};

					/**
					 * 播报账本（需求②）：持久化"已播到哪个时间点" + "哪些内容播过了"。
					 *
					 * ## 为什么必须有它
					 *
					 * 刷新页面会把内存里的水位全部清零，而服务端队列活在宿主进程里
					 * 不受刷新影响 —— 两条合起来就是"用户每刷新一次，就再听一遍旧汇报"。
					 *
					 * 账本做两件事：
					 *   1. 记住毫秒水位（`cursor`），刷新后从它续上，不再靠 `latest` 猜；
					 *   2. 记住已播内容的身份（`kind:key`），同一条**无论走哪条通道、
					 *      被投递几次，一辈子只播一次**（这是兜底，比水位更硬）。
					 *
					 * 作用域按常驻会话 id 隔离：多个 DSH 实例共用同一个 origin 时，
					 * 各自的账本不会互相污染。
					 *
					 * **必须在 `questions` / `session` 之前建好**：提问旁听桥要拿它做
					 * "这个问题念过没有"的跨刷新判定。晚一步就是 `undefined`。
					 */
					this.ledger = createPlaybackLedger({ scope: this.config.agent?.sessionId ?? "default" });
					/**
					 * 会话 `seq` 水位（需求②的另一半）。
					 *
					 * 会话事件的去重靠 `seq`，而 `seq` 原先只在内存。刷新时代价是
					 * "窗口为空 → 水位 −1 → 历史整批灌入"，只剩时间地板兜着；
					 * 而时间地板对**没有 `time` 字段的事件**是放行的。
					 * `seq` 是单调整数、天生跨刷新可比，比时间戳硬得多。
					 */
					this.seqWatermark = createSeqWatermark();

					// ── V2.6 阶段 1：文本级打断 + 话头快照 ──────────────────────────
					//
					// 没有 AEC（阶段 2 才做）：播报期间麦克风**保持开着**，回声靠
					// `echoGuard` 的文本比对挡掉。用户真开口后先 `speaker.cancel()`，
					// 再按"继续"意图把断点作为上下文交给润色环节重组续话。
					this.threadMemory = createThreadMemory({ storage: browserStorage() });
					/** 当前播报已开始念的分句（含 index），用于断点快照。 */
					this.spokenChunks = [];
					/** 当前播报的完整文本（`onStart` 给），比已念前缀长。 */
					this.currentSpeechFullText = "";
					/**
					 * 自动打断的武装时刻：进入 speaking 后 BARGE_ARM_MS 内的转写
					 * 视作上一段残留 / 外放余响，不触发打断。手动打断不受此限。
					 */
					this.bargeArmUntil = 0;
					/**
					 * 思考期打断的武装时刻（V2.6）。
					 *
					 * 与 `bargeArmUntil` 同理但**分开计时**：两者武装的时刻完全不同
					 * （一个在进 speaking、一个在进 thinking），共用一个变量会让先到的
					 * 那次把后到的窗口吃掉。刚切到 THINKING 时引擎里可能还残着用户
					 * 提交那句话的尾部片段 —— 不挡的话，每次提交都会立刻被自己的尾巴
					 * "打断"一次（表现：一句话刚说完，助手还没开口就被判打断）。
					 */
					this.thinkArmUntil = 0;
					/** 打断诊断流水（最近 12 条），真机探针据此判定"到底打没打断"。 */
					this.bargeLog = [];
					/** 最近一次打断触发时刻（避免提前探针秒停 TTS 后，同一句纯叫停词又落进 ACTIVE 当指令提交）。 */
					this.lastBargeAt = 0;
					/** 播报期段内提前探针听到的非叫停正文：若整段收尾被回声/空文本丢弃，靠它兜底入队不丢话头。 */
					this.pendingPeekBarge = null;

					/**
					 * 被打断资格挡下的片段（最近 12 条，V2.7）。
					 *
					 * ## 为什么必须单独记一条（而不是并进 `bargeLog`）
					 *
					 * 这两条流水回答的是**相反**的问题：`bargeLog` 记"真的打断了"，
					 * 这里记"本该打断却被挡了"。合并成一条会让"环境噪声频繁打断"
					 * 与"真插话被门槛挡住"两种完全相反的故障在看流水时**长得一样**。
					 *
					 * 而"被挡"这件事在界面上**完全不可观测** —— 用户只知道自己说了句话、
					 * 助手没反应，看不出是被判成噪声了、还是识别压根没送到。没有这条
					 * 流水，调门槛就只能靠猜（`reason` 会直说是 `too-short` 还是
					 * `echo-ish`）。
					 */
					this.bargeRejectedLog = [];

					/**
					 * 本地规则库命中流水（最近 12 条，V2.7）。
					 *
					 * 必须留痕：规则库命中时**完全不走 LLM**，而界面上看到的回复与
					 * "模型答的"长得一样。没有这条流水，用户（和排障者）无从判断
					 * "那句话为什么答得这么快"、也无从发现"某句真指令被规则库吞了"。
					 */
					this.smallTalkLog = [];

					/**
					 * 识别子进程预热流水（最近 10 条，V2.8）。
					 *
					 * 必须留痕：预热失败与"预热了但首句还是慢"在用户侧**完全同感** ——
					 * 都是"没感觉出差别"。没有这条流水，就无法回答"到底预热发出去了没有、
					 * 成功没有、花了多久"（`tools/cdp-v28-probe.mjs` 据此断言接线）。
					 */
					this.asrWarmLog = [];

					// ── V2.6「丢弃代数」闸：被打断丢弃的那一轮，回答不许再念 ──────────
					//
					// ## 要挡的是什么（一个真缺陷，不是防御性冗余）
					//
					// 思考期打断的语义是「**丢弃该思考**」。客户端的动作是
					// `cancelTurn()`：取消播报 + `session.cancel()`。但 cancel 只是
					// 「叫停」，它**不保证宿主不再吐 `turn/end`** —— agent 那一轮可能
					// 已经跑到了收尾，事件照样会顺着订阅流回来。
					//
					// 于是出现最坏的一种假象：用户明确说了"别想了，我说的是…"，
					// 界面也显示"已停下，请讲"，**半秒后助手把被丢弃的答案念了出来**。
					// 用户听到的是"它没听我的"。这不是延迟问题，是语义没落地。
					//
					// ## 为什么 `generation` 挡不住它（关键）
					//
					// `handleTurnEnd` 内部确有 `generation` 比对，但它取的是**进入函数时**
					// 的代号，且比对点在 `AGENT_MESSAGE` / `patch` / `echoGuard.remember`
					// **之后** —— 也就是说：状态已经被拨到 `SPEAKING`、回答已经写进界面、
					// 回声也已登记，才发现"这轮过期了"。对"丢弃"这个语义来说太晚了；
					// 反过来，若 `turn/end` 是在 cancel 之后**新到**的，它读到的 generation
					// 是**当前值**，比对必然相等 —— 这道闸对它形同不存在。
					//
					// 所以需要一道**在动作前面**的闸：进来先问"这一轮是不是已被丢弃"，
					// 是就直接返回、一个副作用都不做。
					//
					/** 最近一条 `turn/start` 的 turn 号（宿主事件里带的）。 */
					this.currentTurn = null;
					/** 已判定"被用户打断丢弃"的 turn 号（判中即一次性消费）。 */
					this.discardedTurns = new Set();
					/**
					 * 无 turn 号时的兜底闸。
					 *
					 * 真机上 `turn/end` 带 turn 号，走集合精确匹配；但**测试缝**
					 * （`__xfvDebug.turnEnd()`）传的是 `turn: null`，且若宿主某天
					 * 不再下发 turn 号也得有退路 —— 那时用这个**一次性**布尔：
					 * 丢弃发生后的**下一个**无号 `turn/end` 判为被丢弃那一轮。
					 *
					 * ⚠️ 它必须能被清掉。留着不清，用户的**新一轮正常回答**会被
					 * 它吞掉（"问答对上了、界面却没反应"这类静默失败）。所以有两道
					 * 保险：① 来了**带号**的 `turn/end`（那就不属于无号那一类，兜底
					 * 到此结束）；② 下面那个 `discardPendingAt` 时限 —— 陈旧标记
					 * 自己过期，不靠"下一次事件一定会来"这种假设。
					 */
					this.discardPending = false;
					/** `discardPending` 的设立时刻，用于超时自废（配合 `DISCARD_FALLBACK_MS`）。 */
					this.discardPendingAt = 0;

					// ── 轮次门槛与回声抑制 ──────────────────────────────────────────
					//
					// 必须在 `engine` / `speaker` / `session` **之前**建好：它们注册的
					// 回调（识别结果、播报结束、会话事件）都可能同步触发状态迁移，
					// 而迁移处理里会用到这两个对象。晚建一步就是"偶发未定义"。
					//
					// 识别引擎给的是**片段**（900ms / 700ms 静音就切一段），片段不等于
					// "用户说完了"。要求是「声音停止足够久才算一轮」，所以中间加一道
					// 门槛：片段先攒着，静音到点（或手动 / 硬上限）才提交一次。
					// 中途文本照常显示在界面上，只是不提交。
					const turn = this.config.turn ?? {};
					this.turnGate = new TurnGate({
						silenceMs: Number.isFinite(turn.silenceMs) ? turn.silenceMs : SILENCE_SUBMIT_MS,
						maxTurnMs: turn.maxTurnMs,
						shouldDefer: () => this.isUserStillSpeaking(),
						onCommit: (payload) => this.handleTurnCommit(payload),
					});

					// 播报时关麦只覆盖"播报期间"，而回声常出现在 `onend` 之后的那几百
					// 毫秒里。再补一道文本级防线：识别到的话若就是助手刚说的，丢掉。
					this.echoGuard = new EchoGuard();
					// 声学回声消除 + 自适应尾音衰减闸（涵盖 WebAudio NLMS 参考与 SAPI5 尾音抑制）。
					this.aec = new AcousticEchoCanceller();

					/**
					 * 内置识别的接线选择（`local` = 项目自有实现，`remote` = 旧插件兜底）。
					 *
					 * ⚠️ 必须在 `createEngine()` **之前**初始化：引擎里的 recognizer 会在
					 * 识别时读这两个字段。曾在 V2.1 把它们放在构造函数末尾，首帧
					 * `createEngine()` 时还是 undefined → recognizer 快照成 `remote`
					 * → 即使探测异步改成 `local` 也不生效 → 说话时报 speech-unavailable。
					 * 默认 `local`：V2.1 内置优先，remote 只在旧装配兜底时才用。
					 */
					this.earsVia = "local";
					this.speechVia = "local";

					this.engine = this.createEngine();
					this.speaker = new Speaker({
						getConfig: () => this.config,
						onStart: (text) => {
							this.currentSpeechFullText = String(text ?? "");
							this.spokenChunks = [];
						},
						onChunk: (chunk, index) => {
							// 播报中的当前句显示在 HUD 上，用户能对上"现在念到哪"。
							this.patch({ partial: chunk });
							this.recordSpokenChunk(chunk, index);
							// 逐句刷新回声窗口时间戳与单句粒度：长播报尾句永不过期，且无标点尾音剥离更精准。
							this.echoGuard.remember(chunk);
						},
						onPlaybackStart: () => {
							this.aec.notifyPlaybackStart();
						},
						onPlaybackEnd: (info) => {
							this.aec.notifyPlaybackEnd(info);
							// 自然播完且未在录制人声段时，清掉预录缓冲中的尾音残片（覆盖 wakeAck/speakAside/主播报）。
							if (info?.interrupted !== true && this.engine?.inSpeech !== true) {
								this.engine?.clearPreRoll?.();
							}
						},
						onAudioReference: (samples, sampleRate, meta) => {
							this.aec.feedReference(samples, sampleRate, meta);
						},
						onAudioReferenceStop: (stoppedAtMs) => {
							this.aec.truncateReference(stoppedAtMs);
						},
					});

					// ── 提问旁听（只做「模型提问」，不碰「工具审批」）─────────────────
					//
					// 必须在 `session` **之前**建好：`VoiceSession` 绑定成功后会在
					// `onStatus` 里回调，而那里要把 binding 交给问答桥接投影；同时
					// 会话桥的事件回调（`onQuestionCall`）也直接打到桥上。
					//
					// 为什么不注册应答者：DSH 的 `approval/request` / `user-questions/request`
					// 是 waterfall，官方 README 明说「同级监听器顺序**不是**策略优先级机制」
					// —— 并列注册无法保证排在官方 UI 之后，一旦提前就会把本该显示在界面上的
					// 问题抢走。详见 questions.js 顶部的长注释。
					//
					// 所以这里只**旁听**：主路径是原始事件流的 `tool/call`（不受 `timed`
					// 闸门限制），辅以 `userQuestions` 投影拿权威 state；作答走
					// `remote.userQuestions.answer` 的 `continued` 通道。
					this.questions = new QuestionBridge({
						ctx: this.ctx,
						// 需求②：提问播报也走同一份持久账本，否则「刷新后投影重放同一个
						// active 问题」会再念一遍（`announced` 是内存态）。共用一份账本
						// 还有个好处：身份空间按下述前缀区分（`question:` / `report:` /
						// 审批 id），不会互相顶掉。
						ledger: this.ledger,
						onQuestion: (payload) => this.handleQuestion(payload),
						onResolved: () => this.patch({ question: null }),
						log: (message) => log(message),
						warn: (message, detail) => warn(message, detail),
					});

					this.session = new VoiceSession({
						ctx: this.ctx,
						config: this.config,
						// 需求②：把会话 seq 水位也落持久化（刷新后不再靠时间戳猜历史）。
						seqWatermark: this.seqWatermark,
						onTurnStart: (payload) => this.handleTurnStart(payload),
						onTurnEnd: (payload) => this.handleTurnEnd(payload),
						// 提问旁听**主路径**：原始事件流的 `tool/call`。
						// 之所以从这里接而不是只订阅投影：投影对 legacy 模式恒空
						// （`projection.js` 的 `if (!fold.timed) return fold`），
						// 而本机默认就是 legacy。详见 questions.js 顶部。
						onQuestionCall: (event) => this.questions.observeEvent(event),
						onStatus: (event) => {
							if (event?.kind === "session-ready") this.patch({ sessionId: event.sessionId });
							// 会话换绑（切换/新建/回常驻）都要刷新"现在说的话进哪儿"。
							// 放在 onStatus 里而不是各调用点：`session.js` 是所有换绑路径的
							// 唯一出口，在这里同步一次就不会漏（漏了的表现是面板显示的还是
							// 上一个会话，用户照着界面判断就会搞错目标）。
							if (
								event?.kind === "session-ready" ||
								event?.kind === "session-switched" ||
								event?.kind === "session-created"
							) {
								this.patch({ sessionTarget: this.session.describe() });
								// 问答桥的投影是**按会话**的：换会话必须换绑定，否则会念出
								// 上一个会话的问题（那个会话的用户根本没在等这条）。
								this.attachQuestions();
							}
						},
						onError: (error) => this.fail(error),
					});

					this.idleTimer = null;
					this.noticeTimer = null;
					this.echoTimer = null;
					this.disposed = false;
					/**
					 * 需求④统一互动流：审批 / 提问 / 汇报按 `at`（发生时间）排队，逐条播报。
					 *
					 * `interactionCursor` 是服务端的 monotonic 时间戳游标：首帧传
					 * `"latest"` 只同步不重放；之后只取 `at > cursor` 的新条目。
					 */
					this.interactionCursor = undefined;
					this.interactionQueue = [];
					this.interactionDraining = false;
					/**
					 * 统一互动流是否可用。
					 *
					 * 初始 `false`：`pollReports` 据此决定要不要走**旧的 `/reports` 口径**
					 * （老宿主没有 `/interactions`）。第一次成功拉到互动流就置真，此后
					 * `/reports` 完全不再播报 —— 否则宿主同时写两条流会造成同一条念两遍。
					 */
					this.interactionsAvailable = false;
					/** 旧的 `/reports` 游标（仅在统一流不可用时使用）。 */
					this.reportCursor = undefined;
					this.reportTimer = null;
					this.lastReportText = "";
					/**
					 * 是否已经跟服务端对齐过水位（首帧 `latest`）。
					 *
					 * 只对齐一次：之后靠**持久化账本**续上（见下），而不是每次启动
					 * 都退回到 `latest` —— 那正是"重开又播一遍"的成因之一。
					 */
					this.cursorSeeded = false;
					/**
					 * 在这台机器上**已确认不可用**的引擎名。
					 *
					 * 为什么需要这个集合：`engineUsable()` 只能测"浏览器有没有这个 API /
					 * 有没有填端点"，测不出"服务端到底通不通"。浏览器识别恰恰是"API 在、
					 * 服务不通"的典型（它依赖境外云端）。踩过一次的坑不该踩第二次 ——
					 * 记录在案，回退时跳过。
					 */
					this.deadEngines = new Set();
					/**
					 * `detectEars()` 的探测结论（`null` = 还没探过）。
					 *
					 * 记下来是因为回退时需要一个**确定的**答案：`ears` 能不能用无法靠
					 * 本地判据得出（要打一次远程），而"未探过"与"探过、不可用"必须分开 ——
					 * 前者可以试，后者不该再试。
					 */
					this.earsAvailable = null;
					// `earsVia` 已在 createEngine() 之前初始化（见构造函数开头），此处不再重复赋值。
					/**
					 * dsh-ears 当前后端是否要求**浏览器归一化后的 16 kHz PCM16 WAV**。
					 *
					 * 本地 Whisper 与腾讯/小米/火山三家的"录音文件识别"只吃 WAV，
					 * 而 `MediaRecorder` 产出的是 webm/opus。归一化的责任在**调用方**
					 * （`dsh-ears` 只在自己的录音按钮里做），所以本插件必须自己补。
					 * 具体判定见 `engines/ears.js` 的 `needsWavForEars()`。
					 *
					 * 存成字段而不是每次问远程：探测只跑一次，录音却每段都发生。
					 */
					this.earsNeedsWav = false;
					/** `detectEars()` 探到的后端清单（只读证据，供真机断言"哪家可用"）。 */
					this.earsBackends = [];
					/**
					 * `dsh-ears` 命名空间各条取法的命中情况（只读排障证据）。
					 *
					 * 为什么必须留：命名空间取不到时，`available:false` 这一个布尔
					 * **完全指不出方向** —— 是没装插件？还是装了但注册名不同？
					 * 还是被 cordis 的 inject 代理拦了？本项目反复栽在
					 * "状态快照查不出方向"上，所以把每条路径的命中情况摊开。
					 */
					this.earsPaths = [];
					/** ctx 的能力清单（排障"取不到命名空间"到底是没口、还是服务没上来"）。 */
					this.earsShape = null;

					/**
					 * DSH 官方 speech 识别（SenseVoice）的探测结论与语言清单。
					 *
					 * 与 dsh-ears 同为可选依赖：探测失败就标不可用，不影响其它引擎。
					 */
					this.speechAvailable = null;
					// `speechVia` 已在 createEngine() 之前初始化（见构造函数开头），此处不再重复赋值。
					this.speechLanguages = SPEECH_LANGUAGES.slice();
					this.speechPaths = [];

					/**
					 * 是否处于"刚唤醒、还没听到第一句话"。
					 *
					 * 决定 `armIdle()` 用哪个时限：等第一句用 `WAKE_GRACE_MS`（短），
					 * 对话中途用 `sleep.idleTimeoutMs`（长）。不能用"上一轮听到过什么"
					 * 来判断 —— 那个字段在上一轮结束时不清理，会把新唤醒误判成对话中途。
					 */
					this.awaitingFirstUtterance = false;
					/**
					 * 上一次「唤醒应答」出声的时刻（V2.4.7，毫秒时间戳；0 = 还没念过）。
					 *
					 * 用来吃掉**同一句唤醒的重复判定**：内置 ASR 的 VAD 可能把「壹号」
					 * 切成两段（两段都识别出唤醒词），流式引擎的中间结果与最终结果也各
					 * 命中一次。不去重的话用户会听到**两遍**应答，像助手卡在重复自己。
					 */
					this.lastWakeAckAt = 0;
					/** 唤醒应答是否正在念（用户抢先说话时要把它掐掉，V2.4.7）。 */
					this.wakeAckSpeaking = false;
					/**
					 * 唤醒应答流水（V2.4.7，只读诊断线，最多 20 条）。
					 *
					 * 为什么必须有：本次报障的表现是「界面有字、耳朵没声」—— 而
					 * `speaker.speak()` 是**异步且可能静默失败**的（无 `speechSynthesis`、
					 * 系统 TTS 被占用、音量归零），只看界面永远区分不出
					 * 「没调播报器」「调了但被去重吃掉」「调了但抛错」。真机探针靠这条
					 * 断言"确实走到了播报器"，而不是"状态看起来对"。
					 *
					 * 每条：`{ at, ack, action }`，`action` ∈
					 *   - `spoken`：真的调了 `speaker.speak()` 并正常返回；
					 *   - `deduped`：距上次应答不足 `WAKE_ACK_DEDUPE_MS`，跳过；
					 *   - `disabled`：`wake.ackEnabled=false`，只留界面提示；
					 *   - `off`：用户已停用语音；
					 *   - `error`：播报器抛错（带 `message`）。
					 */
					this.wakeAckLog = [];
					/** 最近几次错误的调用来源（排障"念出来了却又报错"这种矛盾态）。 */
					this.failLog = [];
					/**
					 * 每段音频的识别流水（V2.4.4，只读诊断线，最多 20 条）。
					 *
					 * 待机时的识别结果**完全不显示**：没命中唤醒词就等于"什么都没发生"，
					 * 用户只能反馈"唤不醒"，而排查要区分三种完全不同的原因 ——
					 * ① 这段根本没录到（没有条目）；② 录到了但被字节下限丢掉（dropped）；
					 * ③ 送出去识别了，但听到的是「易号」「一」之类（text 有值但没命中）。
					 * 三者修法完全不同，所以必须在同一条线上可分辨。
					 */
					this.asrLog = [];
					/** 最近一次「唤醒自检」的结果（面板可见，也是排障入口）。 */
					this.selfCheck = null;
					/**
					 * 最近一次"把识别文本当回答"的判定（排障"为什么没答上"）。
					 *
					 * `tryAnswerQuestion()` 只返回布尔，于是**"没匹配上"与"匹配了但提交被拒"
					 * 在真机上看起来一模一样** —— 本项目反复踩这个坑（状态快照查不出方向）。
					 * 把判定摊成只读字段，真机冒烟就能断言到底断在哪一层。
					 */
					this.lastAnswerAttempt = null;
					/**
					 * 待确认的工单（V2.4.8）。`null` = 没有工单在等确认。
					 *
					 * 形状 `{ id, task, workerId, workerLabel, speech, createdAt, timeoutMs, state }`，
					 * `state ∈ pending | dispatched | cancelled | expired | superseded`。
					 *
					 * ## 为什么工单只留一张（后面的顶掉前面的）
					 *
					 * 语音场景下用户不可能同时核对两张工单（"确认"指哪一张？）。新工单
					 * 产生时把旧的标成 `superseded` 并**不出声**作废 —— 用户正在说新指令，
					 * 插一句"旧工单作废"只会挡在他自己的话前面。
					 *
					 * ## 为什么要 `task` 原文而不是只留 `speech`
					 *
					 * `speech` 是**按 `maxTaskChars` 截断过**的朗读文案（长指令念全，
					 * 用户听不完就错过确认窗口）。派单必须用**未截断的原文**，否则
					 * 短文案派出去的就是残缺任务。两者分开存是刻意的。
					 */
					this.pendingWorkOrder = null;
					/** 工单超时计时器（念完工单开始计时，到点作废）。 */
					this.orderTimer = null;
					/**
					 * 工单流水（V2.4.8，只读诊断线，最多 20 条）。
					 *
					 * 为什么必须有：工单链路的失败方向**全是"静默"的** —— 念了工单却
					 * 一直没派（用户以为确认了）、确认了却没派（派单被拒）、或工单
					 * 超时作废而用户还在等。只看界面（面板上那行文字）区分不出
					 * 「没生成工单」「生成了但没念」「念了但超时」「确认了但派失败」。
					 * 每条 `{ at, action, ...}`，`action` ∈
					 *   - `asked`：生成了工单并念出（带 `task` / `workerLabel` / `speech`）；
					 *   - `dispatched`：用户确认后真的派单（带 `workerId` / `via`）；
					 *   - `cancelled`：用户明确取消；
					 *   - `expired`：超时作废；
					 *   - `superseded`：被新工单顶掉（用户改主意）；
					 *   - `disabled`：`confirm.enabled=false`，直接派单不等确认；
					 *   - `error`：派单链路抛错（带 `message`）。
					 */
					this.workOrderLog = [];
					/** 工单序号（只用于生成可读 id，让流水里的两张工单区分得开）。 */
					this.workOrderSeq = 0;
					/**
					 * 是否正在念一句「不关麦的旁白」（V2.4.8）。
					 *
					 * 与 `wakeAckSpeaking` 用途相同而**刻意分开**：工单朗读、超时作废、
					 * 取消回执都属于"说完就继续听"的话，不能进 `SPEAKING`（进播报态会关麦，
					 * 用户紧接着的那半句就被吞掉 —— 这是 V2.4.7 已经付过学费的取舍）。
					 * 分开存是为了不污染唤醒应答那条诊断流水的语义。
					 */
					this.asideSpeaking = false;
					this.asideInterruptible = false;

					/**
					 * 正在等用户确认的**任务结果**（V2.5 需求 3）。`null` = 没有在等。
					 *
					 * 形状 `{ id, label, task, speech, createdAt, windowMs }`。
					 *
					 * ## 与 `pendingWorkOrder` 是两件完全不同的事
					 *
					 * | | 工单闸（V2.4.8） | 结果确认（V2.5） |
					 * |---|---|---|
					 * | 问的是 | 「**要不要**把这个活派出去」 | 「这个活**干得对不对**」 |
					 * | 同意后的后果 | 派单（有副作用，但可再取消/重做） | `user_confirmed`（**终态**） |
					 * | 时限 | 20 秒（短，就在嘴边） | 10 分钟（长，用户可能走开再回来） |
					 *
					 * 所以两者各自计时、各自判据，绝不复用一张表 —— 混在一起会让
					 * "20 秒"和"10 分钟"互相打架，而两边都直接对着不可逆动作。
					 *
					 * ## 为什么只留一张（后面的顶掉前面的）
					 *
					 * 与工单闸同一条理由，但更硬：用户嘴里只有**一句**"可以了"，
					 * 而它可能对应两件已播报的结果（两个专家几乎同时跑完）。一对多
					 * 去确认必然错一个，而 `user_confirmed` 是**没有出口的终态** ——
					 * 错一次就把一件其实没做完的事永久结掉了。
					 *
					 * 所以新结果播报时**静默顶掉**旧的那张：旧任务留在 `announced`
					 * （这是诚实的 —— 它确实只走到"播报完"），用户还能问进度看到它。
					 *
				 * ## 已知边界（诚实记录）
				 *
				 * 顶掉之后，用户**没有办法再用语音确认那条旧结果**（语音里没有
				 * "确认第二个"这种说法）。这是刻意接受的代价：宁可让他再问一次
				 * 进度、或者干脆不确认，也不能让一句含糊的"可以了"结掉两件事。
				 *
				 * ## 生命周期规则（与工单闸**刻意不同**，别照抄那份处置）
				 *
				 * 工单在**每一个**状态迁走时都被丢掉（`sleep`/`off`/`standby`/
				 * `speaking` 四处），结果确认**只在 `OFF` 时丢**。
				 *
				 * 为什么不能照抄：工单拦着"下一句指令"，它的答案必须在**几秒内**
				 * 到达才有意义（20 秒窗口）；而结果确认**不拦任何东西** ——
				 * 用户完全可以听完播报先去干别的，几分钟后回来再说"可以了"。
				 * 而 `sleep.idleTimeoutMs` 默认只有 60 秒：若在休眠时丢掉，
				 * 那个 `confirmWindowMs`（默认 10 分钟）就**根本兑现不了**，
				 * 实际有效期永远被压到 60 秒，用户走开一次就再也确认不了。
				 *
				 * 不丢也不会漏：休眠态麦克风本来就是开着的（`keepWakeWord` 默认
				 * 开），用户喊一声"壹号"就能接着说；而**过期这件事交给窗口本身**
				 * —— `armTaskConfirmTimer` 一直在跑（休眠只清 `idleTimer`/
				 * `echoTimer`，不动这个），`tryResolveTaskConfirm` 里还会再核一次
				 * 时限。所以"睡了一觉的旧确认"活不过 `confirmWindowMs`。
				 *
				 * 唯一真丢的情形是 `OFF`（用户停用了语音）：助手已经哑了、听不见
				 * 任何回答，留着只会在下次启用时把一句"可以了"错配到一条旧结果上。
				 */
				this.pendingTaskConfirm = null;
					/** 结果确认窗口的计时器（到点静默放弃，不催用户）。 */
					this.taskConfirmTimer = null;
					/**
					 * 结果确认链路的流水（V2.5，只读诊断线，最多 20 条）。
					 *
					 * 与 `workOrderLog` 同一条理由：这条链路的失败方向**全是静默的**
					 * —— 汇报念了却没追问（`announce` 没接上）、追问了但用户的话
					 * 没被认出来（判据把"可以了"判成 unclear）、认出来了但宿主拒绝
					 * （状态不允许）、或者 `announce` 直接 404（老宿主）。界面文字
					 * 一种都区分不出来。
					 *
					 * 每条 `{ at, action, id, ... }`，`action` ∈
					 *   - `announced`：结果已播报，宿主回了一句追问（带 `speech`）；
					 *   - `accepted`：用户确认完成（落到 `user_confirmed`）；
					 *   - `reopened`：用户不满意，宿主已重新派单；
					 *   - `unclear`：没认出表态，**不消费这一轮**，继续等；
					 *   - `superseded`：被新播报的结果顶掉；
					 *   - `expired`：窗口到点，静默放弃；
					 *   - `dropped`：状态迁走 / 停用语音；
					 *   - `error`：链路抛错（带 `message`）。
					 */
					this.taskConfirmLog = [];

					/**
					 * 需求变更：正等用户点头的**追加**（`{id,short,task,addition,speech,…}`）。
					 *
					 * ## 生命周期与工单闸同档（比结果确认紧）
					 *
					 * 结果确认不拦任何东西，所以它连休眠都不丢；而这张挂起**正等着用户的
					 * 一句话**（"确认吗？"问了还没答）。助手一旦听不见（进播报态关麦、
					 * 休眠、停用），这句话就永远等不到了 —— 必须丢掉，否则下次唤醒时
					 * 一句"确认"会被错配到一条十几分钟前的追加上（工单闸当初踩过这个坑）。
					 */
					this.pendingAppend = null;
					/** 追加核对窗口的计时器（到点**出声**作废，见 `armAppendTimer`）。 */
					this.appendTimer = null;
					/**
					 * 点名/追加链路的流水（需求变更，只读诊断线，最多 20 条）。
					 *
					 * 与 `workOrderLog` 同一条理由：这条链路的失败方向**全是静默的** ——
					 * 用户说了"任务 7 追加…"而宿主回了 `none`（判据没认出来）、认出来了
					 * 但编号不存在、挂起了却没人点头、点头了但宿主拒绝重派。界面上
					 * 一种都区分不出来（用户只知道自己说了一句话，然后什么也没发生）。
					 *
					 * 每条 `{ at, action, ... }`，`action` ∈
					 *   - `query`：点名问进度（带 `short` / `found`）；
					 *   - `append-asked`：念了核对句，挂起等确认（带 `short` / `addition`）；
					 *   - `append-rejected`：拒绝（编号不存在 / 已完成）；
					 *   - `append-incomplete`：宿主回的载荷缺 id 或正文（版本不匹配）；
					 *   - `append-expired`：窗口到点作废；
					 *   - `append-dropped`：被顶掉 / 状态迁走；
					 *   - `unknown`：宿主回了没见过的 `kind`（版本不匹配）；
					 *   - `submitted`：用户点头，追加已提交（带 `ok`）；
					 *   - `error`：链路抛错。
					 */
					this.taskRefLog = [];

					this.machine.subscribe((to, from, event) => this.onTransition(to, from, event));

					// 异步探测 dsh-ears：可用就把识别后端交给它（复用本地 Whisper /
					// Groq / 阿里云 / 腾讯云等 8 个后端），不可用就保持浏览器识别。
					// 不 await：首帧必须立刻可渲染。
					this.detectEars().catch((error) => warn("dsh-ears 探测异常", error?.message ?? error));
					// 首探**极可能太早**（本插件 apply 早于 dsh-ears 挂服务，见 `watchEars`），
					// 所以必须挂一条"服务就位就接上"的路，否则本地 Whisper 配了也用不上。
					this.watchEars().catch((error) => warn("dsh-ears 就位等待异常", error?.message ?? error));
					// 官方 speech 识别同理（仅当 auto / 用户选了 sensevoice 时探测）。
					this.detectSpeech().catch((error) => warn("speech 探测异常", error?.message ?? error));
					this.watchSpeech().catch((error) => warn("speech 就位等待异常", error?.message ?? error));
				}

				/** ── 对外只读状态 ─────────────────────────────────────────────── */

				/** 取当前快照（供 `useSyncExternalStore` 使用，引用稳定）。 */
				getSnapshot() {
					return this.snapshot;
				}

				/**
				 * 订阅状态变化。
				 * @param listener - 无参回调。
				 * @returns 取消订阅。
				 */
				subscribe(listener) {
					this.listeners.add(listener);
					return () => this.listeners.delete(listener);
				}

				/**
				 * 合并补丁到快照并广播。
				 * @param patch - 局部字段。
				 */
				patch(patch) {
					let changed = false;
					for (const key of Object.keys(patch)) {
						if (this.snapshot[key] !== patch[key]) {
							changed = true;
							break;
						}
					}
					if (!changed) return;
					this.snapshot = { ...this.snapshot, ...patch };
					for (const listener of this.listeners) {
						try {
							listener();
						} catch (error) {
							console.error("[壹号] 订阅者异常", error);
						}
					}
				}

				/** ── 引擎选择 ─────────────────────────────────────────────────── */

				/**
				 * 决定用哪条识别引擎（同步初判）。
				 *
				 * `auto` 的初判先给浏览器识别：它不需要任何异步探测，首帧就能报出
				 * 一个确定的名字。真正的"能不能用 dsh-ears"要等一次远程调用，
				 * 由 `detectEars()` 异步升级 —— 界面先显示"浏览器识别"再变
				 * "dsh-ears 转写"，比先显示"未就绪"再跳变自然得多。
				 */
				pickEngineName() {
					const preferred = this.config.asr.engine;
					if (preferred === "sensevoice") {
						// 官方 SenseVoice 是可选依赖，可用性靠异步探测。首帧先标 sensevoice，
						// 探测失败由 detectSpeech() 回退（同 ears 的处理）。
						return "sensevoice";
					}
					if (preferred === "ears") return "ears";
					if (preferred === "http") {
						if (this.config.asr.httpReady && httpAsrAvailable()) return "http";
						if (webSpeechAvailable()) return "webspeech-fallback";
						return "none";
					}
					if (preferred === "webspeech") return webSpeechAvailable() ? "webspeech" : "none";
					// auto
					if (webSpeechAvailable()) return "webspeech";
					if (this.config.asr.httpReady && httpAsrAvailable()) return "http-fallback";
					// 浏览器没有 Web Speech 但 dsh-ears 可能可用：先标 ears，探测失败再降级。
					return "ears";
				}

				/**
				 * 异步探测 dsh-ears，可用则把引擎升级为它。
				 *
				 * 这是本插件与 dsh-ears 的**唯一耦合点**：识别后端交给它，
				 * 唤醒/编排/播报留在本插件。探测失败静默降级，不打扰用户。
				 */
				/**
				 * 异步探测 dsh-ears，可用则把引擎升级为它。
				 *
				 * 这是本插件与 dsh-ears 的**唯一耦合点**：识别后端交给它，
				 * 唤醒/编排/播报留在本插件。探测失败静默降级，不打扰用户。
				 *
				 * @param options - `{ silent? }`：`silent` 为真时连"显式 ears 失败"
				 *   的提示也不发（重试路径用 —— 第一次已经提示过，重试再提示就是刷屏）。
				 */
				async detectEars(options = {}) {
					if (this.disposed) return;
					const preferred = this.config.asr.engine;
					// V2.1：两个后端都已内置，探测成本只是一次本地 GET，且 UI 的
					// Whisper 选项可用性**必须**如实显示（用户要能自主切换）。
					// 旧版这里按 `preferred` 门控，配置固定 sensevoice 时 Whisper
					// 永远探不到 → UI 标「未检测到」，明明模型就在项目里。
					// 探测与"是否切过去"是两件事：下面的 forced/webspeech 判据负责
					// 不抢引擎，这里只管把可用性查清楚。
					const probe = await probeEars(this.ctx);
					if (this.disposed) return;
					this.earsAvailable = probe.available === true;
					this.earsVia = probe.via === "local" ? "local" : "remote";
					this.earsNeedsWav = probe.needsWav === true;
					this.earsBackends = Array.isArray(probe.backends) ? probe.backends : [];
					this.earsPaths = Array.isArray(probe.paths) ? probe.paths : [];
					this.earsShape = probe.shape ?? null;
					if (!probe.available) {
						if (this.snapshot.engine === "ears") {
							// 回退要**跳过已确认不可用的引擎**。老写法是
							// `webSpeechAvailable() ? "webspeech" : …` —— 只看浏览器有没有
							// 这个 API，不看它能不能真的工作。受限网络下浏览器识别连不上
							// 云端，于是"从 ears 退回 webspeech"等于退回一个已知坏掉的引擎，
							// 用户再说话又是同一条报错。
							//
							// 判据统一交给 `engineUsable()`（它内部按**族**比对死名单，
							// 顺带覆盖 `webspeech-fallback` 这类别名）。
							const candidates = ["http", "http-fallback", "webspeech", "webspeech-fallback"];
							this.swapEngine(candidates.find((name) => this.engineUsable(name)) ?? "none");
						}
						if (preferred === "ears" && options.silent !== true) {
							// 提示必须**在回退之后**发、并按**实际落点**措辞。
							// 老写法写死"已退回浏览器识别"，而回退目标可能是 `http` 或
							// `none`（浏览器识别不可用时）—— 那就成了一句假话，
							// 而且用户会照着它去排查一个根本不存在的引擎。
							const actual = this.snapshot.engine;
							this.notice(
								actual === "none"
									? "没有检测到可用的本地 Whisper 识别后端，且没有其它可用引擎。请在设置里配置 ASR。"
									: `没有检测到可用的本地 Whisper 识别后端，已退回「${this.engineLabel(actual)}」。`,
								"warn",
							);
						}
						return;
					}

					// ── 什么时候才把识别交给 dsh-ears ───────────────────────────────
					//
					// ⚠️ 这里曾是无条件 `swapEngine("ears")`。后果是**识别质量大幅下降**：
					// 本机 dsh-ears 的后端是本地 Whisper，而缓存里只有 6 档中最弱的
					// `ggml-tiny.bin`，且 `localWhisper.language` 默认空（自动检测对
					// 短片段极不可靠）⇒ 中文常被识别成英文/西语，并伴随 Whisper 专有幻觉
					// （`[BLANK_AUDIO]`、`（滋滋声）`、`（音乐）`、`[Subscribe]` 等）。
					//
					// 加"无条件"三个字是关键：`pickEngineName()` 明明**已经**选了
					// `webspeech`，但这一步只要探测到 dsh-ears 就把它顶掉 —— 于是浏览器
					// 识别**永远拿不到麦克风**，更新、更准的那条路被一条从没被验证过
					// 质量的路盖掉。
					//
					// 判据改为**只有浏览器识别不可用时才升级**：
					//   * `engine: 'ears'` —— 用户显式指定，那是他的选择，照办；
					//   * `engine: 'auto'` —— 浏览器识别优先（零配置，中文识别质量在
					//     网络可用时明显更好）。只有它被确认不可用（`deadEngines`）或
					//     浏览器根本没有这个 API 时，才轮到 dsh-ears。
					//
					// 这样两条都不丢：**网络可用时用更准的浏览器识别；受限网络下仍会
					// 自动退到本地 Whisper**（`asr-unreachable` → 死名单 → 回退）。
					const forced = preferred === "ears";
					// 探测无条件做（UI 要如实标注可用性），但**切换**必须尊重偏好：
					// 用户选了 sensevoice / webspeech / http 时，本地 Whisper 再可用
					// 也只记 availability，绝不顶掉他选的引擎。
					if (preferred !== "auto" && !forced) {
						log(`当前偏好 ${preferred}，只记录 Whisper 可用性，不切换引擎`);
						return;
					}
					if (!forced && this.snapshot.engine !== "ears" && this.engineUsable("webspeech")) {
						log("浏览器识别可用（auto 模式优先），不切到 dsh-ears");
						return;
					}
					this.swapEngine("ears");
				}

				/**
				 * 探测 DSH 官方 speech 识别（SenseVoice）。
				 *
				 * 与 dsh-ears 一样是可选依赖。职责边界：
				 *   - 只记录可用性 / 语言清单，供 UI 展示与回退判定；
				 *   - 仅当当前引擎是 `sensevoice` **且探测确认不可用**时，才回退到别的引擎；
				 *   - 绝不主动把别的引擎顶掉（用户没选就不抢麦克风）。
				 *
				 * @param options - `{ silent? }`：为真时连失败提示也不发（重试路径用）。
				 */
				async detectSpeech(options = {}) {
					if (this.disposed) return;
					const preferred = this.config.asr.engine;
					// 与 detectEars 同理（V2.1）：内置后端的可用性必须无条件探测，
					// UI 才能如实标注两个选项；切引擎仍由下面的回退判据与
					// selectAsr() 决定，探测本身不会抢麦克风。
					const probe = await probeSpeech(this.ctx);
					if (this.disposed) return;
					this.speechAvailable = probe.available === true;
					this.speechVia = probe.via === "local" ? "local" : "remote";
					if (Array.isArray(probe.languages) && probe.languages.length > 0) this.speechLanguages = probe.languages.slice();
					this.speechPaths = Array.isArray(probe.paths) ? probe.paths : [];
					// 广播一次，让设置面板的可用性标记 / 语言下拉刷新（纯字段变更不会重渲染）。
					this.patch({ speechProbeAt: Date.now() });

					if (!probe.available) {
						if (this.snapshot.engine === "sensevoice") {
							const candidates = ["ears", "http", "http-fallback", "webspeech", "webspeech-fallback"];
							this.swapEngine(candidates.find((name) => this.engineUsable(name)) ?? "none");
						}
						if (preferred === "sensevoice" && options.silent !== true) {
							const actual = this.snapshot.engine;
							this.notice(
								actual === "none"
									? "没有检测到内置 SenseVoice 识别，且没有其它可用引擎。"
									: `没有检测到内置 SenseVoice 识别，已退回「${this.engineLabel(actual)}」。`,
								"warn",
							);
						}
					}
				}

				/**
				 * 等服务就位后再探一次 speech（与 watchEars 同样的时序竞争问题）。
				 */
				async watchSpeech() {
					if (this.disposed) return;
					// V2.1：内置 API 无外部服务依赖，任何偏好下都允许重探，
					// 避免首探过早失败后 UI 永久标「未检测到」。切换由 detectSpeech 守门。
					if (this.speechAvailable === true) return;

					try {
						await this.ctx?.inject?.(["remote.speech"], () => {
							if (this.disposed || this.speechAvailable === true) return;
							log("speech 识别服务已就位，重新探测");
							this.detectSpeech({ silent: true }).catch((error) => warn("speech 重探异常", error?.message ?? error));
						});
					} catch (error) {
						warn("等待 speech 服务就位失败（改用重试兜底）", error?.message ?? error);
					}
					for (let attempt = 0; attempt < 2; attempt += 1) {
						if (this.disposed || this.speechAvailable === true) return;
						await new Promise((resolve) => setTimeout(resolve, 1500));
						if (this.disposed || this.speechAvailable === true) return;
						await this.detectSpeech({ silent: true });
					}
				}

				/**
				 * 用户在 UI 里选择识别引擎 / 语言。**即时切换 + 持久化**。
				 *
				 * 这是 UI 选择器唯一应该调用的入口：它同时更新偏好、落盘、切引擎，
				 * 保证"界面显示"与"实际生效"永远一致（分开做就会漂移）。
				 *
				 * @param engine - 引擎名（`auto` / `webspeech` / `ears` / `sensevoice` / `http`）。
				 * @param language - SenseVoice 语言提示（可选）。
				 * @returns 结果 `{ ok, engine, language, notice }`。
				 */
				selectAsr(engine, language) {
					const next = normalizePreference({
						engine,
						language: language ?? this.asrPreference.language,
						manual: true,
					});
					this.asrPreference = writePreference(next);
					// 让 config 也反映用户选择，detectEars/detectSpeech 的 preferred 判据才对。
					this.config = { ...this.config, asr: { ...this.config.asr, engine: next.engine } };

					const target = this.pickEngineName();
					this.swapEngine(target);
					// 新引擎可能是异步探测的可选依赖，立刻补一次探测（silent：选择场景
					// 不弹"没检测到"的警告，面板上的可用性标记已经足够表达）。
					if (target === "ears") this.detectEars({ silent: true }).catch(() => {});
					if (target === "sensevoice") this.detectSpeech({ silent: true }).catch(() => {});

					return { ok: true, engine: target, language: this.asrPreference.language };
				}

				/**
				 * 等服务就位后自动接上 dsh-ears（**事件驱动**，不是轮询）。
				 *
				 * ## 为什么必须有这一步
				 *
				 * 真机证据（tools/probe-local-ears.mjs）：本插件 `apply` 时探测
				 * `remote.dshEars` **取不到**，而 6 秒后重探**能取到** ——
				 * 是**时序竞争**：`dsh-ears` 的客户端 `apply` 是 `async`，
				 * 里面要 `await ctx.remote.$mount(TYPERT_REMOTE)` 才把服务挂上去，
				 * 而本插件的 `apply` 跑在它前面。
				 *
				 * 症状极具误导性：`ctx.get("remote.dshEars")` 返回 `undefined`，
				 * 看起来像"注册名写错了"，于是会去反复试各种名字（**我第一版就这么
				 * 白忙了一场**）。真实原因是"问得太早"。
				 *
				 * ## 为什么用 `ctx.inject` 而不是 `setTimeout` 重试
				 *
				 * `ctx.inject([name], cb)` 是 cordis 给的**就绪回调**：服务一旦注册，
				 * `cb` 立刻被调用；没装就永远不调用（不报错、不卡住）。
				 * 这正是 `dsh-ears` 自己的接法：
				 *
				 *     await ctx.inject(["slots", "locale", "remote.dshEars"], (c) => {
				 *         const earsRemote = c.remote.dshEars;
				 *     });
				 *
				 * 相比之下"定时重试"有三个坏处：慢（要么定得短、要么让用户干等）、
				 * 白跑（服务永远不会来时还一直试）、以及**无法区分**"还没来"与
				 * "根本没有"。就绪回调把这三件事一次说清。
				 *
				 * ## 为什么还要留一次重试
				 *
				 * `inject` 只保证"注册的那一刻"回调。若本插件加载时服务**早已**
				 * 注册好（热重载、或 dsh-ears 恰好先 apply），`inject` 会立即回调 ——
				 * 那是正常路径。真正需要兜底的是：某些 profile 里 `inject` 的
				 * 声明式等待**不触发**（本项目在精简 profile 上见过静默不回调）。
				 * 所以补一次短延迟重探，两条路取先到者。
				 */
				async watchEars() {
					if (this.disposed) return;
					// V2.1：同上——任何偏好下都允许重探 Whisper 可用性（UI 要如实标注）。
					// 是否切到 ears 由 detectEars 里的 preferred 判据守住，这里只催探测。
					if (this.snapshot.engine === "ears") return;
					const started = Date.now();

					// ① 就绪回调（正路）。
					try {
						await this.ctx?.inject?.(["remote.dshEars"], () => {
							if (this.disposed || this.earsAvailable === true) return;
							log(`local Whisper 服务已就位（等待 ${Date.now() - started} ms），重新探测`);
							this.detectEars({ silent: true }).catch((error) => warn("Whisper 重探异常", error?.message ?? error));
						});
					} catch (error) {
						// `inject` 在精简 profile 上可能不支持或抛错，不当致命。
						warn("等待 Whisper 服务就位失败（改用重试兜底）", error?.message ?? error);
					}

					// ② 重试兜底：等在途的 `apply` 收敛。
					//
					//    2 次、间隔 1.5s —— 够覆盖"应用还没 await 完"。V2.1 起终止条件
					//    改成 `earsAvailable === true`（可用性探到即可，不必等到切引擎），
					//    否则 preferred=sensevoice 时引擎永远不会变成 ears，循环白跑满。
					for (let attempt = 0; attempt < 2; attempt += 1) {
						if (this.disposed || this.earsAvailable === true) return;
						await new Promise((resolve) => setTimeout(resolve, 1500));
						if (this.disposed || this.earsAvailable === true) return;
						await this.detectEars({ silent: true });
						if (this.earsAvailable === true) return;
					}
				}

				/**
				 * 换引擎：保留"是否正在听"，换完立刻恢复监听。
				 * @param name - 引擎名。
				 */
				swapEngine(name) {
					if (this.snapshot.engine === name) return;
					this.engine.stop();
					this.patch({ engine: name });
					this.engine = this.createEngine();
					// V2.4.4：**必须重新下发监听策略**，不能只恢复"之前是否在听"。
					//
					// 新引擎的 VAD 是构造时的常规档（700ms 收尾 / 2000 字节下限），
					// 而唤醒短档只在**状态迁移**时下发过一次。换引擎却几乎总发生在待机中：
					// 异步探测完成（`speech.available` 首帧是 false，几秒后才 true），
					// 或者用户就在面板里选了「本地 SenseVoice」。
					// 结果：新引擎拿常规档听「壹号」→ 短片段被 2000 字节下限丢掉 →
					// 一声不响。Web Speech 不走这套 VAD，所以表现为
					// 「浏览器能唤醒、本地 SenseVoice 不行」——看着像识别不准，其实是
					// 音频根本没送到识别后端。详见 `listen-policy.js` 顶部。
					this.syncEngineListening();
					log(`识别引擎切换为 ${name}`);
				}

				/**
				 * 把「当前状态要求的监听策略」重新下发到现有引擎（幂等）。
				 *
				 * 状态迁移与换引擎共用同一份判据，避免两边各写一遍 —— 上一版就是
				 * 迁移路径写了、换引擎路径漏了。
				 * @returns `{ listen, wake }` 实际下发的策略（真机探针据此断言）。
				 */
				/**
				 * 播报期间是否保持开麦、允许文本级打断（V2.6 阶段 1）。
				 *
				 * 默认开；只认显式 `false` 为关 —— 与 `echoGuard` 同款判据，
				 * 避免"配置块缺失时 `x !== false` 静默成立"之外的另一种坑：
				 * 老宿主下发的 config 没有这个字段时，功能应当可用而不是死掉。
				 */
				bargeEnabled() {
					return this.config.turn?.barge !== false;
				}

				syncEngineListening() {
					const policy = listeningPolicy({
						status: this.machine.get(),
						keepWakeWord: this.keepWakeWord,
						// ⚠️ 这里传 `thinkListeningEnabled()` 而不是内联判据：数组里若还
						// 挂着 `agent.steer !== false`，`steer=false`（打断丢弃模式）时
						// 思考期就不会开麦 —— 那就**永远听不到**要用来打断的那句话，
						// 需求 3 的"思考打断"整条失效。开麦只由 steerWhileThinking 决定；
						// `agent.steer` 决定的是"听到之后注入还是丢弃"（见 handleFinal）。
						steer: this.thinkListeningEnabled(),
						barge: this.bargeEnabled(),
					});
					const status = this.machine.get();
					applyListeningPolicy(this.engine, policy, {
						echoGuardPending: this.echoTimer !== null,
						barge:
							(status === STATES.SPEAKING && this.bargeEnabled()) ||
							(status === STATES.THINKING && this.thinkListeningEnabled()),
					});
					return policy;
				}

				/** 按 `engine` 字段构造识别引擎。 */
				createEngine() {
					const name = this.snapshot?.engine ?? this.pickEngineName();
					const handlers = () => ({
						language: this.config.language,
						maxSegmentMs: this.config.asr.maxSegmentMs ?? 15000,
						aec: this.aec,
						onPartial: (text) => this.handlePartial(text),
						onFinal: (text, meta) => this.handleFinal(text, meta),
						onBargeCheck: (blob, meta) => this.handleBargeCheck(blob, meta),
						onSpeechStart: () => {
							// 用户开始说下半句时立刻重置静音提交倒计时，避免前半句在说话中途被抢先提交。
							if (this.machine.get() === STATES.ACTIVE && this.turnGate.pending) {
								this.turnGate.arm(0);
								this.patch({ pendingDueAt: this.turnGate.deadline });
							}
						},
						// V2.4.4：每段音频的识别流水（字节数/耗时/原文/是否唤醒段）都留一条，
						// 排障时能一眼区分「没录到」「被下限丢掉」「识别成别的字」。
						onSegment: (info) => this.recordSegment(info),
						onError: (error) => this.fail(error),
						onClose: () => {},
					});
					if (name === "ears") {
						// 复用 dsh-ears 的远程 transcribe：VAD 采集在本插件，识别在它那边。
						// `needsWav` 传函数而不是布尔值 —— 用户可能在会话中途去
						// dsh-ears 设置页换后端（例如从云端换成本地 Whisper）。
						return new HttpAsrEngine({
							...handlers(),
							recognize: makeEarsRecognizer(this.ctx, { needsWav: () => this.earsNeedsWav, via: () => this.earsVia }),
						});
					}
					if (name === "sensevoice") {
						// DSH 官方语音输入：remote `speech` → SenseVoice 本地识别。
						// 宿主侧 validateWave 只收 WAV，识别器内部会做归一化。
						// `wakeWord` 供识别器判断"短唤醒片段该钉哪个语言"（见 speech.js）。
						return new HttpAsrEngine({
							...handlers(),
							recognize: makeSpeechRecognizer(this.ctx, {
								language: () => this.asrPreference.language,
								via: () => this.speechVia,
								wakeWord: () => this.config.wake.word,
							}),
						});
					}
					if (name === "http" || name === "http-fallback") return new HttpAsrEngine(handlers());
					return new WebSpeechEngine(handlers());
				}

				/** ── 生命周期 ─────────────────────────────────────────────────── */

				/**
				 * 启用语音（必须在用户手势的调用栈里被调用，否则浏览器不给麦克风、也不给出声）。
				 * @returns 是否成功进入待机。
				 */
				start() {
					unlockAudio();
					this.speaker.unlock?.();
					if (this.snapshot.engine === "none") {
						this.notice("当前浏览器既没有 Web Speech，也没有配置上游 ASR，无法启用语音。", "error");
						return false;
					}
					if (this.machine.get() !== STATES.OFF) return true;
					this.patch({ powered: true, error: "" });
					this.machine.send(EVENTS.START);
					// V2.8（用户反馈②：语音接收慢、前几句会漏）：把识别子进程的冷启动
					// **提前到这一刻**。子进程首次要加载几百 MB 模型（fp32 实测约 2.8s），
					// 而它是按需 fork 的 —— 默认就会顶在"用户说的第一句"上。
					// 从启用到开口之间通常有几秒，足够预热完；而这个代价整个进程只付一次。
					//
					// 只在**本地内置识别**下预热：走 ears（远程 transcribe）时没有本地
					// 子进程可预热，调它只是白跑一趟（宿主会按配置推断成 sensevoice，
					// 那反而把不该起的子进程拉起来了）。
					if (this.snapshot.engine === "sensevoice" || this.snapshot.engine === "http") {
						void this.warmAsr();
					}
					// 若启用了专家路由或已有委托在途（含宿主侧根助手通过 delegate_task 投递的任务），
					// 尽早拉起互动/汇报轮询并锚定游标，确保专家完成汇报与权限审批不会漏播。
					if (
						this.config.routing?.enabled === true ||
						this.interactionQueue.length > 0 ||
						this.snapshot.pendingDelegations > 0
					) {
						this.startReportPolling();
						this.pollReports();
						this.pollInteractions();
					}
					return true;
				}

				/**
				 * 预热本地识别子进程（V2.8）。
				 *
				 * 与 `start()` 分开是为了**能在探针里单独验证**："启用语音 → 预热发出去了
				 * 没有"这件事，混在 `start()` 里只能靠时序推断。返回值也留痕（`asrWarmLog`），
				 * 因为预热失败在界面上与"预热了但首句还是慢"完全一样 —— 都是"用户没感觉
				 * 差别"，没有流水就只能猜（铁律 10：任何 `.catch(()=>{})` 必须留可见结论）。
				 *
				 * @returns 预热结果；链路不通时为 `null`。
				 */
				async warmAsr() {
					const engine = this.snapshot.engine === "http" ? "sensevoice" : this.snapshot.engine;
					const result = await asrWarm(engine === "sensevoice" ? "sensevoice" : "");
					this.asrWarmLog.push({
						at: Date.now(),
						engine: result?.engine ?? engine,
						ok: result?.ok === true,
						ms: Number.isFinite(result?.ms) ? result.ms : null,
						already: result?.already === true,
						pid: result?.pid ?? null,
						error: String(result?.error ?? ""),
					});
					if (this.asrWarmLog.length > 10) this.asrWarmLog.shift();
					return result;
				}

				/** 停用语音：释放麦克风与音频（已在途的后台委托保留，重新启用后继续取汇报）。 */
				stop() {
					this.stopReportPolling();
					this.machine.send(EVENTS.STOP);
					this.patch({ powered: false, partial: "", heard: "", answer: "" });
				}

				/** 在启用/停用之间切换（给按钮用）。 */
				toggle() {
					if (this.machine.get() === STATES.OFF) this.start();
					else this.stop();
				}

				/**
				 * 手动唤醒（点击语音球 / 快捷键 / 提示音唤醒）。
				 *
				 * 休眠中走 `RESUME`（先回待机，再进听），未启用则先启用。
				 * 唤醒时播一声提示音 —— 这是"我听到了"的即时反馈，没有它用户会怀疑。
				 */
				wake() {
					unlockAudio();
					this.speaker.unlock?.();
					const status = this.machine.get();
					if (status === STATES.OFF) {
						this.start();
						return;
					}
					if (status === STATES.SLEEPING) {
						this.chime("wake");
						this.machine.send(EVENTS.RESUME);
						// 休眠唤醒后直接进入"听指令"，省掉用户再喊一次唤醒词。
						this.machine.send(EVENTS.WAKE);
						return;
					}
					if (status === STATES.STANDBY) {
						this.chime("wake");
						this.machine.send(EVENTS.WAKE);
						return;
					}
					// 已唤醒/思考/播报：再点一次表示"我要说话"，打断播报。
					this.speaker.cancel();
					this.machine.send(EVENTS.WAKE);
				}

				/** 进入休眠（用户手动 / 计时到点）。 */
				sleep() {
					if (this.machine.get() === STATES.SLEEPING) return;
					this.speaker.cancel();
					this.machine.send(EVENTS.SLEEP);
				}

				/** ── 状态迁移副作用 ───────────────────────────────────────────── */

				/**
				 * 状态迁移时统一处理音频设备与计时器。
				 * @param to - 新状态。
				 * @param from - 旧状态。
				 * @param event - 触发事件。
				 */
				onTransition(to, from, event) {
					this.patch({ status: to, label: STATE_LABEL[to] });
					// 每迁一次就换代：在途的识别/播报回调据此自废，避免跨代串台。
					this.generation += 1;

					// V2.4.2：待机与「常听唤醒词的休眠」都用短档 VAD（300ms 收尾 /
					// 600 字节下限），让两个字的「壹号」尽快成段、不被当噪声丢掉；
					// active / thinking / speaking 恢复常规档，避免把整句指令切碎。
					// Web Speech 引擎没有这个方法，用可选调用兼容。
					//
					// V2.4.4：判据与 `syncEngineListening()` 对齐（休眠一律标短档，
					// 关麦与否由下面那道 `keepWakeWord` 分支决定），这样换引擎时
					// 重新下发的结果与迁移时完全一致。
					const wakeListening = to === STATES.STANDBY || to === STATES.SLEEPING;
					this.engine.setWakeMode?.(wakeListening);
					this.engine.setBargeMode?.(
						(to === STATES.SPEAKING && this.bargeEnabled()) ||
						(to === STATES.THINKING && this.thinkListeningEnabled()),
					);
					// 任何状态迁移都强制解除残留的旁白标记与软静音，杜绝麦克风被旧旁白锁死。
					this.asideSpeaking = false;
					this.asideInterruptible = false;
					this.engine.setSoftMuted?.(false);
					if (to !== STATES.ACTIVE && this.engine) this.engine.mutedUntil = 0;

					if (to === STATES.SLEEPING) {
						clearTimeout(this.idleTimer);
						this.idleTimer = null;
						clearTimeout(this.echoTimer);
						this.echoTimer = null;
						if (this.keepWakeWord) {
							// 常听唤醒词：麦克风保持开启，只是继续以短档 VAD 监听。
							// 唤醒判定在 handleFinal 的 SLEEPING 分支里（SLEEPING + WAKE → ACTIVE）。
							if (!this.engine.wanted) this.engine.start();
						} else {
							this.engine.stop();
						}
						// 休眠时丢弃未提交的片段：用户已经离开了，攒着的话下次唤醒
						// 会被当成新指令一起提交（"你十分钟前说的话又发了一遍"）。
						this.turnGate.reset();
						// V2.4.8：工单一并丢掉。睡着的助手不可能再等确认，留着的话
						// 下次唤醒时"确认"会被拿去答一张十几分钟前的旧工单。
						this.discardWorkOrder("dropped", "sleep");
						// 需求变更：追加挂起同档丢掉（它正等着用户的一句话；睡着的助手
						// 听不到，留着只会让下次唤醒时一句"确认"错配到一条旧追加上）。
						this.dropPendingAppend("sleep");
						this.echoGuard.reset();
						this.patch({ partial: "", pending: "", pendingDueAt: null });
						if (to !== from) this.chime("sleep");
						return;
					}

					if (to === STATES.OFF) {
						clearTimeout(this.idleTimer);
						this.idleTimer = null;
						clearTimeout(this.echoTimer);
						this.echoTimer = null;
						this.turnGate.reset();
						this.echoGuard.reset();
						this.aec.reset();
						// V2.4.8：工单一起丢 —— 助手已经哑了，留着只会
						// 在下次启用时把一句"确认"错配到一张旧工单上。
						this.discardWorkOrder("dropped", "off");
						// V2.5：结果确认是**唯一**跟它一起丢的状态迁移（理由见
						// `pendingTaskConfirm` 的"生命周期规则"：休眠不丢、待机不丢，
						// 因为窗口本来就是给"走开再回来"用的）。`OFF` 是例外 ——
						// 停用期间听不见任何回答，留着必然错配。
						this.dropTaskConfirm("off");
						// 需求变更：追加挂起与工单同档 —— 停用期间听不见任何回答。
						this.dropPendingAppend("off");
						this.engine.stop();
						this.speaker.cancel();
						this.patch({ pending: "", pendingDueAt: null });
						return;
					}

					if (to === STATES.STANDBY) {
						clearTimeout(this.idleTimer);
						this.idleTimer = null;
						// 回待机的成因之一是"唤醒后 12s 没听到话"（ACTIVE + IDLE）——
						// 这时若还攒着内容必须丢掉，否则会静静地留着，等下一次唤醒
						// 时和新的指令拼成一句莫名其妙的话。
						this.turnGate.reset();
						// V2.4.8：工单同理 —— 停下等确认的助手不该留着上一轮的"确认"。
						this.discardWorkOrder("dropped", "standby");
						// 需求变更：追加挂起同档丢掉（见 `pendingAppend` 的注释）。
						this.dropPendingAppend("standby");
						this.patch({ partial: "", pending: "", pendingDueAt: null });
						// 这里的 `from === SPEAKING` 在当前迁移表下**已不可达**
						// （`SPEAKING` 的 `SPEAK_END` / `WAKE` 都指向 `ACTIVE`，见 `machine.js`）
						// —— 保留它是防御性的：回声静默期本质上属于"从播报里出来"这个
						// 成因，将来若有人加回一条 `speaking → standby` 的迁移，这里必须
						// 跟着走 700ms 静默，否则外放余响会被当成唤醒词或新指令。
						if (from === STATES.SPEAKING) this.armEchoGuard();
						// 休眠时若配置了保留唤醒词，麦克风不关；否则这里重新开。
						else if (!this.engine.wanted) this.engine.start();
						return;
					}

					if (to === STATES.ACTIVE) {
						// 只有"重新开始听"时才清掉上一条回答；从**播报**过来不算 ——
						// 那是"刚念完、接着能听"，用户可能还在看/回味刚念的那句，
						// 清掉会让界面（与 `answer` 诊断线）在说完的瞬间把它抹掉。
						if (from !== STATES.SPEAKING) this.patch({ answer: "" });
						// 从待机/休眠进来 = 刚唤醒，等第一句话（12s 没开口就退回待机）；
						// 从播报/思考进来 = 对话中途，按 `sleep.idleTimeoutMs`（默认 60s）计时。
						//
						// 「播报完不必重新唤醒」正是靠这里：`from === SPEAKING` 落到
						// `false` → 走 60s 那一档，于是"播报完没有语音输入 60 秒才休眠"。
						this.awaitingFirstUtterance = from === STATES.STANDBY || from === STATES.SLEEPING;
						this.armIdle();
						// 从**播报**过来时要留一段静默再开麦：`speechSynthesis` / `HTMLAudio`
						// 的 onend 可能在音频真正放完之前就触发，外放设备还有余响。
						// 立刻开麦就会把自己刚念的尾音录回去、当成新指令提交 ——
						// 这正是"自说自话"的声学入口。留 700ms 从物理上切断这条路。
						if (from === STATES.SPEAKING) {
							// 自然播完（SPEAK_END）时清掉留在预录/段缓冲里的 TTS 尾音，并在 700ms 余响期内静音丢帧，
							// 防止全双工常开麦模式下把助手自己刚念完的尾音当成用户新指令。
							// 用户插话（INTERRUPT）时不清空，让插话的后半句无缝录全。
							if (event === EVENTS.SPEAK_END) {
								this.engine.reset?.();
								this.engine.muteFor?.(ECHO_GUARD_MS);
							}
							this.armEchoGuard();
						} else if (!this.engine.wanted) this.engine.start();
						return;
					}

					if (to === STATES.THINKING) {
						clearTimeout(this.idleTimer);
						this.idleTimer = null;
						this.patch({ partial: "", notice: "" });
						// 思考期开麦与否（V2.6 全双工：默认**开**）。
						//
						// 历史：默认曾经是**关**，理由是"常驻 agent 跑长任务时，环境里
						// 任何人声都会被当成插话注入正在跑的 turn，是自说自话的另一入口"。
						// 那条顾虑仍然成立，但它的两个代价在 V2.6 被重新计算了：
						//   1. 关麦时用户插话**完全没反应**，用户以为助手坏了（比噪声更常见）；
						//   2. 误入的环境噪声由 `echo.js` 文本级回声比对 + `asr.speechGate`
						//      语音有效性闸拦一道，剩下的最坏后果只是"重来一轮"。
						// 所以默认改开，但仍留 `steerWhileThinking: false` 退回旧行为。
						//
						// 判据与 `syncEngineListening()` 同源（`thinkListeningEnabled()`），
						// 不能在这里再写一份 —— 两处漂移会出"麦开了、分支没接"的静默丢弃。
						if (this.thinkListeningEnabled()) {
							// 这里不需要回声延迟：刚才是用户在说话，没有 TTS 余响；
							// 且思考期没有播报，`armEchoGuard` 也不会被武装。
							if (!this.engine.wanted) this.engine.start();
							// 清掉上一代残留的识别缓冲，避免把 ACTIVE 期最后那半句
							// 带进思考期、被当成打断（那会让用户"什么都没说就被打断"）。
							this.engine.reset?.();
							// 与播报期抢话同款的武装延迟：刚切到 THINKING 的一瞬，
							// 引擎里可能还残着用户提交那句话的尾部片段。不挡的话，
							// 每次提交都会立刻被自己的尾巴"打断"一次。
							this.thinkArmUntil = Date.now() + BARGE_ARM_MS;
						} else {
							this.engine.stop();
						}
						return;
					}

					if (to === STATES.SPEAKING) {
						// 无论开不开麦，攒下的旧片段都要丢：那是上一代识别器的残留，
						// 留着会在下一轮被一起提交（"你上次说的话又发了一遍"）。
						this.turnGate.reset();
						this.patch({ pending: "", pendingDueAt: null });
						if (this.bargeEnabled()) {
							// V2.6 阶段 1：播报期间保持开麦，用户能抢话。
							// 回声靠 `echoGuard` 文本比对 + 500ms 武装延迟挡掉；
							// 真正的安全 AEC 属于阶段 2。
							if (!this.engine.wanted) this.engine.start();
							this.engine.reset?.();
							this.bargeArmUntil = Date.now() + BARGE_ARM_MS;
							// 麦没关，工单/追加上的"确认"仍然听得到，不能再按旧理由作废。
							return;
						}
						this.engine.stop();
						// 关麦时用户不可能听到"确认"，旧逻辑照旧：立刻作废并留流水。
						this.discardWorkOrder("dropped", "speaking");
						this.dropPendingAppend("speaking");
						return;
					}
					// 其他情况不额外处理（event 仅用于诊断时打印）。
					void event;
				}

				/**
				 * 播报结束后延迟重开麦克风（切断声学回环）。
				 *
				 * 用 `generation` 做守卫：延迟期间用户可能又点了播报/休眠，
				 * 那时不该把这个旧定时器兑现成一次"擅自开麦"。
				 */
				armEchoGuard() {
					clearTimeout(this.echoTimer);
					const generation = this.generation;
					this.echoTimer = setTimeout(() => {
						this.echoTimer = null;
						if (this.disposed || generation !== this.generation) return;
						if (!this.engine.wanted) this.engine.start();
					}, ECHO_GUARD_MS);
				}

				/**
				 * 重置并武装"本轮结束"计时器。
				 *
				 * ## 三个截止点，取最早的那个
				 *
				 * | 情形 | 到点做什么 | 时限 |
				 * |---|---|---|
				 * | 唤醒后一直没开口 | 回待机继续等唤醒词 | `WAKE_GRACE_MS`（12s）|
				 * | 已攒下内容、静音了 | **提交这一轮**（`TurnGate` 自己管） | `turn.silenceMs` |
				 * | 彻底没动静了 | 休眠、释放麦克风 | `sleep.idleTimeoutMs` |
				 *
				 * ## 为什么休眠下限要随静音阈值抬高
				 *
				 * 两者都长在"静音"上，很容易撞在一起：默认休眠 60s、静音提交 60s，
				 * 若同时到点，休眠先执行 → 状态离开 `active` → 整轮发言被丢掉，
				 * 用户说了半天什么也没发生。这是最隐蔽的一类"说了没反应"。
				 *
				 * 所以本轮已有内容时，休眠下限抬到 `silenceMs + 5s`，保证提交一定
				 * 发生在休眠之前。（`TurnGate` 是唯一提交入口，它自己保证会提交。）
				 */
				armIdle() {
					clearTimeout(this.idleTimer);

					/**
					 * V2.4.8：有工单在等确认时，休眠必须**排在它后面**。
					 *
					 * 与上面"静音提交 vs 休眠"是同一类撞车：工单时限上限（60s）正好
					 * 等于 `sleep.idleTimeoutMs` 默认值（60s），两者同时到点时休眠先执行
					 * → 状态离开 `ACTIVE` → 工单被 `onTransition` 当作废丢掉 →
					 * 用户明明还在核对，工单却消失了。
					 *
					 * 抬到"工单剩余 + 5s"还有第二层好处：工单超时**自己会出声**说明
					 * （`ORDER_EXPIRED_TEXT`），比用户以为助手睡过去了清楚得多。
					 */
					const order = this.pendingWorkOrder;
					if (order !== null && order !== undefined && order.state === "pending") {
						const deadline = (order.createdAt ?? Date.now()) + order.timeoutMs;
						const need = deadline - Date.now() + 5000;
						this.idleTimer = setTimeout(() => {
							if (this.machine.get() === STATES.ACTIVE) this.sleep();
						}, Math.max(this.config.sleep.idleTimeoutMs, need));
						return;
					}

					// 注意：**结果确认（V2.5）刻意不在这里抬休眠下限**。
					//
					// 工单要抬，是因为休眠会把它丢掉（`onTransition` 里 `sleep` →
					// `discardWorkOrder`），抬＝救它。结果确认休眠**不丢**（见
					// `pendingTaskConfirm` 的"生命周期规则"），所以没必要抬。反过来说
					// 若在这里也加一条同款分支：用户听完播报就走开了，助手会为了一个
					// `confirmWindowMs`（默认 10 分钟）**一直不睡**、界面一直亮着"正在听"
					// —— 把一件"完全可以慢慢来"的事做成了对用户的打扰。
					//
					// 唯一要保证的是**过期判据别退化**：`taskConfirmTimer` 不受休眠影响
					// （休眠只清 `idleTimer`/`echoTimer`），`tryResolveTaskConfirm` 里
					// 还会对比对一次时限，所以睡着的确认照样会按时失效。

					// 已攒下内容：等门槛提交，休眠要排在它后面。
					if (this.turnGate.pending) {
						const need = (this.turnGate.silenceMs ?? SILENCE_SUBMIT_MS) + 5000;
						this.idleTimer = setTimeout(() => {
							if (this.machine.get() === STATES.ACTIVE) this.sleep();
						}, Math.max(this.config.sleep.idleTimeoutMs, need));
						return;
					}

					// 刚唤醒、一句话还没听到：用短时限回待机 —— 避免界面一直显示
					// "正在听"却什么都不发生，用户会以为功能坏了。
					if (this.awaitingFirstUtterance) {
						const grace = Math.min(WAKE_GRACE_MS, this.config.sleep.idleTimeoutMs);
						this.idleTimer = setTimeout(() => {
							if (this.machine.get() !== STATES.ACTIVE) return;
							// 期间用户开口了：改按"已攒下内容"那档，别把内容丢了。
							if (this.turnGate.pending) {
								this.armIdle();
								return;
							}
							this.machine.send(EVENTS.IDLE);
						}, grace);
						return;
					}

					// 已经聊过：等休眠静默时长。每次开口都会重新调用本方法，计时重排。
					this.idleTimer = setTimeout(() => {
						if (this.machine.get() === STATES.ACTIVE) this.sleep();
					}, this.config.sleep.idleTimeoutMs);
				}

				/** 播放提示音（受配置开关控制）。 */
				chime(kind) {
					if (this.config.sleep.chime === false) return;
					playChime(kind);
				}

				/** ── 识别事件 ─────────────────────────────────────────────────── */

				/**
				 * 记一条识别流水（只读诊断线，有界 20 条）。
				 * @param info - 引擎上报的 `{ bytes, ms, text, wake, dropped?, error? }`。
				 */
				recordSegment(info) {
					const entry = { at: Date.now(), status: this.machine.get(), ...(info ?? {}) };
					// 顺手把"是否命中唤醒词"算进去：待机/休眠外不算（那边不判唤醒）。
					if (entry.dropped !== true && typeof entry.text === "string" && entry.text !== "") {
						const hit = findWake(entry.text, { ...this.wakeOptions(), fuzzy: true });
						entry.hit = hit.hit;
						if (hit.hit) entry.via = hit.via;
					}
					this.asrLog.push(entry);
					if (this.asrLog.length > 20) this.asrLog.shift();
					// 播报期段内提前探针已录到真实插话，若完整段收尾为空/被丢，兜底把探针正文送进 TurnGate，避免丢失话头。
					if (
						this.pendingPeekBarge !== null &&
						this.machine.get() === STATES.ACTIVE &&
						!this.turnGate.pending &&
						(entry.dropped === true || !entry.text) &&
						Date.now() - this.pendingPeekBarge.at < 4500
					) {
						const rescued = this.pendingPeekBarge.text;
						this.pendingPeekBarge = null;
						this.pushFragment(rescued);
					}
					return entry;
				}

				/**
				 * 记一条"打断被挡"的诊断（V2.7）。
				 *
				 * @param from - `"thinking"` / `"speaking"`。
				 * @param text - 被挡下的片段原文。
				 * @param verdict - `isBargeWorthy()` 的返回值 `{ reason, chars, ratio }`。
				 */
				recordBargeRejected(from, text, verdict) {
					this.bargeRejectedLog.push({
						at: Date.now(),
						from,
						reason: String(verdict?.reason ?? ""),
						chars: Number(verdict?.chars ?? 0),
						ratio: Number(verdict?.ratio ?? 0),
						text: String(text ?? "").slice(0, 60),
					});
					if (this.bargeRejectedLog.length > 12) this.bargeRejectedLog.shift();
				}

				/**
				 * 唤醒自检：录一小段、走**当前引擎**的识别、报告"到底听到了什么"。
				 *
				 * ## 为什么需要它
				 *
				 * 待机态不显示识别结果，所以"唤不醒"在界面上永远只有一个表现：没反应。
				 * 但真实原因至少三种 —— 音频没录到、被字节下限丢掉、识别成别的字。
				 * 这个自检绕过 VAD（直接录 3 秒整段送去识别），把①③两类一次问清：
				 * 录到的音频能不能被识别成「壹号」，以及模型实际吐出的原文。
				 *
				 * 它不替代真机链路（VAD 部分不在内），但能把"模型听成什么"这个
				 * 一直是黑洞的环节摊开。
				 *
				 * @param ms - 录音时长，默认 3000ms。
				 * @returns `{ ok, text, hit, matched, via, bytes, ms }` 或 `{ ok:false, error }`。
				 */
				async selfCheckWake(ms = 3000) {
					const duration = Math.min(Math.max(Number(ms) || 3000, 800), 10000);
					const fail = (error) => {
						const result = { ok: false, error: String(error?.message ?? error) };
						this.selfCheck = result;
						this.patch({ selfCheckAt: Date.now() });
						return result;
					};
					if (typeof this.engine.recognize !== "function") return fail("当前引擎不支持自检（浏览器识别请直接用嘴测）");
					const devices = globalThis.navigator?.mediaDevices;
					if (typeof devices?.getUserMedia !== "function" || typeof globalThis.MediaRecorder !== "function") {
						return fail("这个浏览器没有录音能力");
					}

					let stream = null;
					try {
						stream = await devices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
						const chunks = [];
						const recorder = new globalThis.MediaRecorder(stream);
						recorder.ondataavailable = (event) => {
							if (event.data && event.data.size > 0) chunks.push(event.data);
						};
						const blob = await new Promise((resolve, reject) => {
							recorder.onerror = (event) => reject(event?.error ?? new Error("recorder-failed"));
							recorder.onstop = () => resolve(new Blob(chunks, { type: chunks[0]?.type || "audio/webm" }));
							recorder.start();
							setTimeout(() => {
								try {
									recorder.stop();
								} catch {
									// 已经停了。
								}
							}, duration);
						});

						const started = Date.now();
						const text = await this.engine.recognize(blob, this.config.language, { wake: true });
						const heard = String(text ?? "").trim();
						const hit = findWake(heard, { ...this.wakeOptions(), fuzzy: true });
						const result = {
							ok: true,
							text: heard,
							hit: hit.hit,
							matched: hit.hit ? hit.matched : "",
							via: hit.hit ? hit.via : "",
							bytes: blob.size,
							ms: Date.now() - started,
							audioMs: duration,
						};
						this.selfCheck = result;
						this.recordSegment({ bytes: blob.size, ms: result.ms, text: heard, wake: true, selfCheck: true });
						this.patch({ selfCheckAt: Date.now() });
						return result;
					} catch (error) {
						return fail(error);
					} finally {
						for (const track of stream?.getTracks?.() ?? []) track.stop();
					}
				}

				/**
				 * 中间结果：用于快速唤醒与实时字幕。
				 *
				 * 唤醒必须吃中间结果 —— 等最终结果要 900ms 静默，用户会觉得"喊完半天没反应"。
				 * @param text - 中间文本。
				 */
				handlePartial(text) {
					const status = this.machine.get();
					const text_ = String(text ?? "");
					// 回声过滤必须放在最前：待机时的回声虽然不提交，但它可能**含唤醒词**
					// （助手念"壹号…"时），会把机器从待机唤醒 —— 那就等于自己喊自己。
					if (this.config.turn?.echoGuard !== false && this.echoGuard.check(text_).echo) return;
					if (status === STATES.STANDBY || status === STATES.SLEEPING) {
						// 休眠常听唤醒词时（keepWakeWord），中间结果与待机同样处理。
						// 注意：内置 ASR 的「中间结果」目前只是「（识别中…）」占位符，
						// 不会命中；这条分支主要为 Web Speech 这类真·流式引擎留着。
						const hit = findWake(text_, this.wakeOptions());
						if (hit.hit) {
							this.chime("wake");
							this.machine.send(EVENTS.WAKE);
							this.engine.reset?.();
							this.patch({ partial: hit.rest });
						}
						return;
					}
					if (status === STATES.ACTIVE && !this.isInterruptibleSpeaking()) {
						// 唤醒词在已唤醒状态下仅剥离句首前缀（"壹号，帮我…"），不误伤句中「5月1号」「1号样本」。
						const hit = findWake(text_, { ...this.wakeOptions(), inline: false });
						this.patch({ partial: hit.hit ? hit.rest : text_ });
						this.armIdle();
					}
				}

				/**
				 * 最终结果：唤醒判定，或**攒进本轮**。
				 *
				 * ## 为什么这里不再直接提交
				 *
				 * 识别引擎的"最终结果"是**片段**（900ms / 700ms 静音就切一段），
				 * 不是**一轮发言**。直接把片段当指令提交会出两个真实故障：
				 * 用户说到一半（想词、换气）就被提交上半句；一个意图被拆成好几轮对话。
				 *
				 * 所以片段一律先经 `TurnGate` 攒着，只有
				 *   - 静音满 `turn.silenceMs`（默认 3 秒，面板可调），或
				 *   - 用户单击语音球（手动「我说完了」），或
				 *   - 触到单轮硬上限（连续不断说话的安全阀）
				 * 才真正走 `runCommand` 提交一次。
				 *
				 * @param text - 一段识别文本。
				 */
				/** 当前是否处于可语音打断的播报态（常规 SPEAKING 或可打断的规则/查询旁白）。 */
				isInterruptibleSpeaking() {
					const status = this.machine.get();
					if (status === STATES.SPEAKING) return true;
					return status === STATES.ACTIVE && this.asideSpeaking === true && this.asideInterruptible === true;
				}

				/**
				 * 执行播报期打断动作：抓话头、记流水、停 TTS、切回 ACTIVE 并按需推入本轮门槛。
				 * @param fragment - 已剥唤醒词的打断正文。
				 * @param options - `{ from, pushToTurnGate, meta }`。
				 */
				commitBargeInterrupt(fragment, { from = "asr", pushToTurnGate = true, meta = null } = {}) {
					this.captureThread(fragment);
					this.bargeLog.push({ at: Date.now(), from, text: fragment.slice(0, 60) });
					if (this.bargeLog.length > 12) this.bargeLog.shift();
					this.lastBargeAt = Date.now();
					if (this.asideSpeaking) {
						this.asideSpeaking = false;
						this.asideInterruptible = false;
						this.engine.setBargeMode?.(false);
					}
					this.speaker.cancel();
					if (this.machine.get() !== STATES.ACTIVE) this.machine.send(EVENTS.INTERRUPT);
					const pureCue = bargeCueKind(fragment) === "cue";
					// 纯叫停提示词（「停」「停一下」「等一下」「别说了」等）：停播报并提示「已停下，请讲」，不送 LLM；
					// 改口意图词（「换一个」「讲正事」等）与带实质内容的插话直接显示/推入话头。
					if (pureCue) {
						this.pendingPeekBarge = null;
						// 纯叫停词（如「停」「停一下」）停掉 TTS 后，立刻清掉段缓冲并短暂静默 380ms，
						// 截断 Windows SAPI5 音频硬件缓冲里还没排空的最后几个字，防止尾音落进 ACTIVE 当用户话录入。
						this.engine.reset?.();
						this.engine.muteFor?.(380);
						this.notice("已停下，请讲。", "info");
						if (!this.turnGate.pending) this.patch({ partial: "" });
						return;
					}
					if (pushToTurnGate) {
						this.pendingPeekBarge = null;
						// 整段插话已完整入队：清掉预录并短暂排空 SAPI5 取消尾音，防止紧跟一段尾音回声。
						this.engine.clearPreRoll?.();
						this.engine.muteFor?.(350);
						this.pushFragment(fragment, meta);
					} else {
						this.pendingPeekBarge = { text: fragment, at: Date.now(), epoch: meta?.epoch ?? this.engine?.epoch };
						this.patch({ partial: fragment });
					}
				}

				/**
				 * 播报期段内提前探针：用户开口插话未说完时即做轻量转写校验，
				 * 确认不是回声后**立刻停掉 TTS**，但不中断正在录的整句，让后半句在安静环境里录全。
				 */
				async handleBargeCheck(blob, meta) {
					if (!this.isInterruptibleSpeaking() || !this.bargeEnabled() || Date.now() < this.bargeArmUntil) return;
					if (typeof this.engine?.recognize !== "function") return;
					let text = "";
					try {
						text = await this.engine.recognize(blob, this.config.language, meta);
					} catch {
						return;
					}
					if (!this.isInterruptibleSpeaking() || !this.bargeEnabled() || Date.now() < this.bargeArmUntil) return;
					if (this.engine?.epoch !== undefined && meta?.epoch !== undefined && meta.epoch !== this.engine.epoch) return;
					const rawContent = String(text ?? "").trim();
					if (rawContent === "") return;
					const directCue = bargeCueKind(rawContent) === "cue" && rawContent.length >= 2;
					let content = rawContent;
					if (!directCue) {
						const mixed = stripMixedEcho(rawContent, this.echoGuard.spoken, {
							strictTail: true,
							keepShort: (t) => isBargeCue(t),
						});
						if (mixed.stripped && mixed.text === "") return;
						content = mixed.stripped ? mixed.text : rawContent;
						if (this.config.turn?.echoGuard !== false && this.echoGuard.check(content).echo) return;
						if (detectEcho(content, this.echoGuard.spoken, { minLength: 2 }).echo) return;
					}
					const hit = findWake(content, { ...this.wakeOptions(), inline: false });
					const fragment = (hit.hit ? hit.rest : content).trim();
					if (!directCue) {
						const worthy = isBargeWorthy(fragment, this.echoGuard.spoken, {
							minChars: bargeMinChars(this.config),
						});
						if (!worthy.worthy) return;
					}
					// 段内探针不因单字「停」抢停播报（避免环境音半截被误判成单字），等整段收尾再确认。
					if (fragment.length < 2) return;
					this.commitBargeInterrupt(fragment, { from: "asr-peek", pushToTurnGate: false, meta });
				}

				async handleFinal(text, meta = null) {
					const rawContent = String(text ?? "").trim();
					if (rawContent === "") return;
					const status = this.machine.get();

					// 若播报期/刚打断或播报刚结束的窗口内，片段头部/尾部混入了 TTS 回声，先精准剥离回声边沿；
					// 若剥离后无有效用户正文（如「庭亭举头望明月」「我活儿是干不完的」），直接按回声丢弃，避免误打断或误入队。
					let content = rawContent;
					const asideBarge = status === STATES.ACTIVE && this.asideSpeaking === true && this.asideInterruptible === true;
					const inBargeSpeaking = status === STATES.SPEAKING || asideBarge;
					// 独立的明确叫停词（如「停一下」「别说了」）：即便播报文案里碰巧提到了「停一下」
					// （例如使用帮助「播报时说停一下可以随时打断」），播报期也绝不能被当成回声吞掉。
					const directStopCue =
						inBargeSpeaking &&
						this.bargeEnabled() &&
						Date.now() >= this.bargeArmUntil &&
						bargeCueKind(rawContent) === "cue";
					const recentBarge = status === STATES.ACTIVE && !asideBarge && this.lastBargeAt > 0 && Date.now() - this.lastBargeAt < 5000;
					const awaitingShortReply =
						this.pendingWorkOrder !== null ||
						this.pendingAppend !== null ||
						this.pendingTaskConfirm !== null ||
						this.questions?.current !== null;
					const inTailStripWindow =
						inBargeSpeaking ||
						recentBarge ||
						(!awaitingShortReply && status === STATES.ACTIVE && this.aec.inPostSpeechWindow(3500));
					if (this.config.turn?.echoGuard !== false && inTailStripWindow && !directStopCue) {
						const mixed = stripMixedEcho(rawContent, this.echoGuard.spoken, {
							strictTail: recentBarge || inBargeSpeaking,
							keepShort: (t) => isBargeCue(t),
						});
						if (mixed.stripped) {
							if (mixed.text === "") {
								warn("丢弃混入尾音的回声", rawContent);
								if (inBargeSpeaking) {
									this.recordBargeRejected("speaking", rawContent, { reason: "echo-ish", chars: rawContent.length, ratio: 1 });
								}
								this.patch({ partial: "" });
								if (
									status === STATES.ACTIVE &&
									!asideBarge &&
									this.pendingPeekBarge !== null &&
									Date.now() - this.pendingPeekBarge.at < 4500 &&
									!this.turnGate.pending
								) {
									const rescued = this.pendingPeekBarge.text;
									this.pendingPeekBarge = null;
									this.pushFragment(rescued, meta);
								}
								return;
							}
							// 播报态只在剥离后的正文确实够格打断时才采用剥离结果；
							// 若剥离后剩的仍是短回声碎片（如「查寻任务状态正」剩「状态正」），保留原串交给 isBargeWorthy 判 echo-ish。
							if (!inBargeSpeaking || isBargeWorthy(mixed.text, this.echoGuard.spoken, { minChars: bargeMinChars(this.config) }).worthy) {
								content = mixed.text;
							}
						}
					}

					// ── 回声抑制 ──────────────────────────────────────────────────────
					//
					// 助手自己刚念的话被麦克风录回来，绝不能当成用户指令 —— 那是
					// "自说自话"闭环的声学入口。放在状态分支**之前**：任何状态下
					// 识别到的回声都该丢掉（播报余响可能在状态已切走之后才送达）。
					if (this.config.turn?.echoGuard !== false && !directStopCue) {
						const postSpeech =
							!awaitingShortReply &&
							!inBargeSpeaking &&
							status !== STATES.THINKING &&
							(this.aec.inPostSpeechWindow(3500) || recentBarge);
						let echo = this.echoGuard.check(content, {
							fuzzy: !awaitingShortReply && !inBargeSpeaking && status !== STATES.THINKING,
						});
						// 播报刚结束或刚打断的 3.5s 窗口内，收紧到 2 字比对，堵住 SAPI5 早发 onend / cancel 排空漏出的 2–3 字尾音。
						// 若正等用户对工单/追问/提问做简短确认（如「确认」「好的」），不启用 2 字尾音紧闸，避免把用户的「确认」当成「确认吗」的回声吞掉。
						if (!echo.echo && postSpeech) {
							const tailEcho = detectEcho(content, this.echoGuard.spoken, { minLength: 2, fuzzy: false });
							if (tailEcho.echo) echo = tailEcho;
						}
						if (echo.echo) {
							warn("丢弃识别到的回声", echo.matched);
							this.patch({ partial: "" });
							// 若整段因为混了过多回声被拦，但提前探针已可靠听到用户插话，用探针正文兜底入队。
							if (
								status === STATES.ACTIVE &&
								this.pendingPeekBarge !== null &&
								Date.now() - this.pendingPeekBarge.at < 4500 &&
								!this.turnGate.pending
							) {
								const rescued = this.pendingPeekBarge.text;
								this.pendingPeekBarge = null;
								this.pushFragment(rescued, meta);
							}
							return;
						}
					}

					if (status === STATES.STANDBY || status === STATES.SLEEPING) {
						// V2.4.2：休眠默认常听唤醒词（keepWakeWord），所以 sleeping 与
						// standby 走同一条判定。SLEEPING + WAKE → ACTIVE 在状态机里已有。
						//
						// 内置 ASR 没有实时中间结果，唤醒就落在**这一段最终结果**上：
						// VAD 短档（300ms 收尾 / 600 字节下限）保证「壹号」两个字不会
						// 被当作噪声碎片丢掉，也不必等 700ms 才收尾。
						const hit = findWake(content, this.wakeOptions());
						if (!hit.hit) return; // 待机/休眠时的日常说话不理会。
						this.chime("wake");
						this.machine.send(EVENTS.WAKE);
						// 唤醒词后面带的内容同样进轮次门槛：用户可能还要接着说。
						// 带了内容就**不出声应答** —— 用户已经说出来了，再念「我在，请说」
						// 只会挡在他自己的指令前面（应答期间关麦，下一段还会被吞掉）。
						if (hit.rest !== "") this.pushFragment(hit.rest, meta);
						else void this.wakeAck();
						return;
					}

					if (status === STATES.ACTIVE && !asideBarge) {
						this.armIdle();
						// 已唤醒状态只剥句首唤醒词前缀，避免「分析1号切片」「5月1号」句中数字编号被误截。
						const hit = findWake(content, { ...this.wakeOptions(), inline: false });
						const fragment = (hit.hit ? hit.rest : content).trim();
						if (fragment === "") {
							// 已唤醒时又单独喊了一次唤醒词：同样出声应答（V2.4.7）。
							void this.wakeAck();
							return;
						}
						// 刚刚由段内探针触发过打断，完整段收尾若只是纯叫停词（如「停一下」），
						// 不再送进 LLM（否则助手又会念一遍「已停止，请说」）。
						if (
							!this.turnGate.pending &&
							this.lastBargeAt > 0 &&
							Date.now() - this.lastBargeAt < 3500 &&
							bargeCueKind(fragment) === "cue"
						) {
							this.pendingPeekBarge = null;
							this.patch({ partial: "" });
							return;
						}
						this.pendingPeekBarge = null;
						this.pushFragment(fragment, meta);
						return;
					}

					// ── 思考期听到了话（V2.6 全双工）───────────────────────────────────
					//
					// 思考期开麦后有两种语义，由 `agent.steer` 决定（`turn.steerWhileThinking`
					// 只管"开不开麦"，这一层才决定"听到了怎么处置"）：
					//
					//   - `steer === true`（默认）→ **插话纠偏**：把话 steer 进正在跑的 turn，
					//     agent 在下一个 step 边界消费。**不**丢弃思考 —— 用户在给当前任务
					//     补要求（"记得带上 hg38"），杀掉重来反而更差。
					//   - `steer === false`      → **打断丢弃**：cancel 当前 turn、丢掉这一轮
					//     思考，把新话当作**全新一轮**重新提交（需求：思考打断就丢弃该思考）。
					//
					// 两种语义的分界线是"这句话是在补充当前任务，还是换了个话题" —— 机器
					// 判不准，所以交给配置。默认走 steer（更保守：不杀任务）。
					if (status === STATES.THINKING && this.thinkListeningEnabled() && Date.now() >= this.thinkArmUntil) {
						// 先剥句首唤醒词：思考期用户可能又喊了一次（"壹号，不对"）。
						const hit = findWake(content, { ...this.wakeOptions(), inline: false });
						const fragment = (hit.hit ? hit.rest : content).trim();
						if (fragment === "") return;

						// 思考期同样要挡回声：工单朗读、唤醒应答都可能在这时被录回来
						// （它们走 speakAside，不改变状态机，于是在 THINKING 态出声）。
						const thinkEcho = detectEcho(fragment, this.echoGuard.spoken, { minLength: 2, fuzzy: false });
						if (thinkEcho.echo) {
							warn("思考期丢弃回声", thinkEcho.matched);
							this.patch({ partial: "" });
							return;
						}
						// V2.7（需求：容易被环境打断）：回声闸只管"是不是自己刚说的"，
						// 环境里的旁人短促人声、噪声幻觉（「嗯。」「对。」）不是助手说的，
						// 躲得过回声比对，却能一路走到下面两个分支 —— 轻则喂进当前 turn
						// 污染思考，重则直接丢弃整轮。再加一道**资格**判据：太短、
						// 或与播报内容高度重叠（回音的变形体）一律不够格。
						// 判据在纯函数 `barge-policy.js` 里（可离线穷举，见其注释）。
						const thinkWorthy = isBargeWorthy(fragment, this.echoGuard.spoken, {
							minChars: bargeMinChars(this.config),
						});
						if (!thinkWorthy.worthy) {
							this.recordBargeRejected("thinking", fragment, thinkWorthy);
							this.patch({ partial: "" });
							return;
						}

						if (this.steerEnabled()) {
							this.patch({ partial: `插话：${fragment}` });
							const accepted = await this.session.steer(fragment);
							if (accepted) this.notice("已插话纠偏。", "info");
							return;
						}

						// 打断丢弃：与播报期抢话同一套动作（cancel → 换代 → 迁 ACTIVE → 攒新话），
						// 只是这里还多一步"丢掉这一轮思考"。
						this.bargeLog.push({ at: Date.now(), from: "thinking", text: fragment.slice(0, 60) });
						if (this.bargeLog.length > 12) this.bargeLog.shift();
						// 先**作废**再 cancel：作废是"这一轮不许再播报"这个事实，
						// 必须在 cancel 之前立下 —— cancel 会让状态迁移，等它回来再标记
						// 就晚了一步（那一轮的 `turn/end` 可能已在同一 tick 里排队）。
						// 没有这步，"丢弃该思考"只做到了"停"，没做到"丢"。
						this.discardCurrentTurn();
						await this.cancelTurn();
						// cancelTurn 已 cancel 播报 + 会话语义取消；它内部按状态发 ERROR
						// （`THINKING + ERROR → ACTIVE`）。这里显式再发一次 INTERRUPT 是
						// 幂等的（已在 ACTIVE 时不产生迁移），但**语义更准**：流水里能
						// 分清这是"用户打断"而不是"这轮出错了"。
						this.machine.send(EVENTS.INTERRUPT);
						this.pushFragment(fragment);
						this.notice("已停下，请讲。", "info");
						return;
					}
					if (
						inBargeSpeaking &&
						this.bargeEnabled() &&
						Date.now() >= this.bargeArmUntil
					) {
						if (!directStopCue) {
							const tightEcho = detectEcho(content, this.echoGuard.spoken, { minLength: 2, fuzzy: false });
							if (tightEcho.echo) {
								warn("播报期丢弃短回声", tightEcho.matched);
								this.patch({ partial: "" });
								return;
							}
						}
						if (!directStopCue) {
							const bargeHit = findWake(content, { ...this.wakeOptions(), inline: false });
							const bargeProbe = (bargeHit.hit ? bargeHit.rest : content).trim();
							const worthy = isBargeWorthy(bargeProbe, this.echoGuard.spoken, {
								minChars: bargeMinChars(this.config),
							});
							if (!worthy.worthy) {
								this.recordBargeRejected("speaking", content, worthy);
								this.patch({ partial: "" });
								return;
							}
						}
						const hit = findWake(content, { ...this.wakeOptions(), inline: false });
						const fragment = (hit.hit ? hit.rest : content).trim();
						if (fragment.length < 2 && !isBargeCue(fragment)) return;
						this.commitBargeInterrupt(fragment, { from: "asr", pushToTurnGate: true, meta });
						return;
					}
					// speaking 期间的非打断结果一律丢弃：那是上一代识别器的残留，
					// 处理它会造成重复提交。（sleeping 已在上面单独处理唤醒词。）
				}

				/**
				 * 思考期是否开麦听（`turn.steerWhileThinking`，V2.6 默认开）。
				 *
				 * 判据与 `listen-policy.js` 的 `steer` 入参**必须同源**：那边控制"引擎开不开"，
				 * 这边控制"听到了接到哪条分支"。两处写不一致就会出现最糟的组合 ——
				 * 麦开了、分支没接，于是思考期听到的话被静默丢弃（用户以为助手聋了）。
				 *
				 * @returns 是否在思考期听。
				 */
				thinkListeningEnabled() {
					return this.config.turn?.steerWhileThinking === true;
				}

				/**
				 * 思考期听到的话走哪种语义（`agent.steer`，默认 true）。
				 *
				 * `true` = 插话注入当前 turn（不丢弃）；`false` = 打断并丢弃思考、重新提交。
				 * 与 `lib/config.js` 的 `agent.steer`、`routing` 的 steer 下发同源。
				 *
				 * @returns 是否走插话纠偏。
				 */
				steerEnabled() {
					return this.config.agent?.steer !== false;
				}

				/** 当前会话 id（断点按它分桶，切会话不串台）。 */
				threadScope() {
					return this.session?.sessionId ?? this.config.agent?.sessionId ?? "default";
				}

				/**
				 * 记下播报已经**开始念**的分句。
				 * @param chunk - 分句文本。
				 * @param index - 从 0 起的分句序号。
				 */
				recordSpokenChunk(chunk, index) {
					const text = String(chunk ?? "");
					const at = Date.now();
					if (!Number.isFinite(index) || index === 0 || this.spokenChunks.length === 0) {
						this.spokenChunks = [{ text, index: 0, at }];
						return;
					}
					if (index < this.spokenChunks.length) return; // 重复回调，幂等。
					this.spokenChunks.push({ text, index, at });
				}

				/**
				 * 抓一份话头快照（只在确有已念内容时写盘）。
				 * @param userText - 打断用户的话（仅用于诊断，不进快照正文）。
				 * @returns 是否写入成功。
				 */
				captureThread(userText = "") {
					const spokenText = this.spokenChunks.map((row) => row.text).join("");
					const ok = this.threadMemory.capture({
						sessionId: this.threadScope(),
						answer: this.currentSpeechFullText,
						spokenText,
						cutText: this.spokenChunks.at(-1)?.text ?? "",
						cutChunkIndex: this.spokenChunks.at(-1)?.index ?? -1,
						at: Date.now(),
					});
					if (ok) {
						log(`话头已存（${spokenText.length} 字，打断句：${String(userText).slice(0, 12)}）`);
					}
					return ok;
				}

				/**
				 * 取并消费续话提示：只有"继续/接着说"这类短句才吃断点。
				 * @param text - 用户这一轮发言。
				 * @returns 提示文本；没有断点或不是续话意图时返回空串。
				 */
				takeResumeHint(text) {
					if (!isResumeIntent(text)) return "";
					const thread = this.threadMemory.consume(this.threadScope());
					if (thread === null) return "";
					this.patch({ resumeHint: makeResumeHint(thread, text) });
					return this.snapshot.resumeHint;
				}

				/**
				 * 把一个识别片段攒进本轮发言（不提交）。
				 *
				 * 重复片段会被门槛丢掉（引擎 `onend` 重启时可能把同一句再送一遍）。
				 * @param fragment - 片段文本。
				 */
				/** 用户此刻是否仍在开口或还有语音段在途识别（TurnGate 顺延提交判据，防只听半句话就抢答）。 */
				isUserStillSpeaking() {
					if (this.machine.get() !== STATES.ACTIVE) return false;
					const engine = this.engine;
					if (!engine) return false;
					return engine.inSpeech === true || (engine.loudFrames ?? 0) > 0 || (engine.pendingCount ?? 0) > 0;
				}

				/**
				 * 判断当前已攒文本是否像「未说完的半句话」（如「分析专家。」「帮我…」「然后…」）：
				 * 命中的短小/悬空片段多给 450ms 停顿宽限，避免句中换气或想词被截成半句；
				 * 已知的完整短回复（闲聊、工单确认/取消、叫停/续话词、问句）不加宽限，保持秒回。
				 */
				isLikelyIncompleteFragment(text) {
					const raw = String(text ?? "").trim();
					if (raw === "") return false;
					if (/[?？]$/.test(raw)) return false;
					if (classifySmallTalk(raw) !== null) return false;
					if (classifyOrderReply(raw).action !== "unclear") return false;
					if (isBargeCue(raw) || isResumeIntent(raw)) return false;
					const norm = raw.replace(/[\s\p{P}\p{S}]/gu, "");
					if (norm.length === 0) return false;
					if (/(?:然后|但是|不过|而且|并且|所以|如果|因为|关于|就是|那个|帮我|麻烦|请你|让他|让她|叫|让|把|给|想|准备|打算|比如|或者|还有)$/.test(norm)) {
						return true;
					}
					return norm.length <= 5;
				}

				/** 当前是否处于等待用户语音确认的状态（工单 / 追加 / 结果确认）。 */
				isAwaitingConfirm() {
					if (this.pendingWorkOrder !== null && this.pendingWorkOrder !== undefined && this.pendingWorkOrder.state === "pending") {
						return true;
					}
					if (this.pendingAppend !== null && this.pendingAppend !== undefined) return true;
					if (this.pendingTaskConfirm !== null && this.pendingTaskConfirm !== undefined) return true;
					return false;
				}

				/**
				 * 同步确认期的短句快速 VAD 档位：
				 * 等待用户说「确认 / 好的 / 取消」时切到低门限短尾音档（50ms 起音、300ms 收尾），
				 * 解决确认时反应迟钝、需要大声或重复说的问题；确认结束后自动切回常规整句档。
				 */
				syncConfirmVadMode() {
					if (typeof this.engine?.setWakeMode !== "function") return;
					const status = this.machine.get();
					if (status === STATES.ACTIVE) {
						this.engine.setWakeMode(this.isAwaitingConfirm());
					}
				}

				pushFragment(fragment, meta = null) {
					// 用户已经说出来了：把还没念完的唤醒应答掐掉。
					// 应答只有几秒，但它**和用户的指令在抢同一段时间** ——
					// 不掐的话，「壹号」之后紧接的那半句会在应答的尾音里被掩盖。
					if (this.wakeAckSpeaking) {
						this.wakeAckSpeaking = false;
						this.speaker.cancel();
					}
					// V2.4.8：工单朗读同理，而且更紧要 —— 用户听到一半就明白了会直接
					// 抢答「确认」，若不掐，那句抢答会和朗读尾音叠在一起。
					if (this.asideSpeaking) {
						this.asideSpeaking = false;
						this.asideInterruptible = false;
						this.engine.setBargeMode?.(false);
						this.speaker.cancel();
					}

					// 等待确认期间收到明确的确认/取消短词（如「确认」「好的」「算了」）：
					// 立刻提交，不再白等 TurnGate 的 500ms 静音倒计时。
					const awaitingConfirm = this.isAwaitingConfirm();
					const normFrag = String(fragment ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
					const instantConfirmHit =
						awaitingConfirm &&
						this.turnGate.text === "" &&
						normFrag !== "" &&
						(classifyOrderReply(fragment).action !== "unclear" ||
							(this.pendingTaskConfirm !== null &&
								/^(确认|好的?|可以|行|对|是的?|完成了?|满意|没问题|重做|重试|不满意|重新跑|改一版)$/.test(normFrag)));
					if (instantConfirmHit) {
						if (!this.turnGate.push(fragment, { elapsedSilenceMs: 0, extraDelayMs: 0 })) return;
						this.awaitingFirstUtterance = false;
						this.patch({ partial: "", pending: this.turnGate.text, pendingDueAt: this.turnGate.deadline });
						this.turnGate.flush("confirm");
						return;
					}

					// 仅补偿 ASR 推理耗时（且最多扣减 35% 静音阈值，绝不扣掉 VAD hangover 把 500ms 压成 80ms）；
					// 若当前片段明显像半句话（如「分析专家」或以连词/介词结尾），额外给 450ms 换气想词宽限。
					const previewText = `${this.turnGate.text}${fragment}`.trim();
					const likelyIncomplete = this.stopSilenceMs < 1500 && this.isLikelyIncompleteFragment(previewText);
					let elapsedSilenceMs = 0;
					let extraDelayMs = 0;
					if (likelyIncomplete) {
						extraDelayMs = 450;
					} else if (meta?.endedAt && !this.isUserStillSpeaking()) {
						const asrDelay = Math.max(0, Date.now() - meta.endedAt);
						elapsedSilenceMs = Math.min(asrDelay, Math.floor(this.stopSilenceMs * 0.35));
					}
					if (!this.turnGate.push(fragment, { elapsedSilenceMs, extraDelayMs })) return;
					this.awaitingFirstUtterance = false;
					// 先 push 再 armIdle：`armIdle` 要按"本轮在攒"抬高下限，
					// 否则休眠静默会和静音提交撞在同一刻，睡着就把整轮丢了。
					this.armIdle();
					// `partial` 必须清空：引擎的 `onPartial` 给的是"已确认最终文本 +
					// 当前中间结果"的**累计**串，片段入队后那部分已经进了 `pending`，
					// 不清的话界面会把同一句显示两遍（`pending` 一份、`partial` 一份）。
					this.patch({ partial: "", pending: this.turnGate.text, pendingDueAt: this.turnGate.deadline });
				}

				/**
				 * 轮次门槛到点：真正把整轮发言提交进会话。
				 * @param payload - `{ text, reason }`；`reason` 为 `silence` / `cap` / `manual`。
				 */
				async handleTurnCommit(payload) {
					const text = String(payload?.text ?? "").trim();
					this.patch({ pending: "", pendingDueAt: null });
					if (text === "") return;
					// 状态已不是"正在听"（用户打断了、休眠了、或这轮已被提交）就别再发了。
					if (this.machine.get() !== STATES.ACTIVE) return;
					// V2.6 阶段 1：续话意图优先于其它闸。快照消费一次就没了，
					// 同一句"继续"不会在下一轮反复注入旧上下文。放在工单/结果确认之前，
					// 因为用户说"继续"时指的就是助手刚被打断的那句话。
					const resumeHint = this.takeResumeHint(text);
					if (resumeHint !== "") {
						await this.runCommand(text, { resumeHint });
						return;
					}
					if (payload?.reason !== "silence") {
						log(`本轮提交（${payload?.reason}，${text.length} 字）`);
					}
					// 需求变更：**点名任务**（"任务 7 怎么样了" / "给任务 7 追加：换成 hg38"）
					// 排在**最前面**判定，理由与顺序有关：
					//
					// ## 为什么比工单闸还靠前
					//
					// 工单闸等着的是"这句是不是确认"（对助手刚念的工单表态），而点名的
					// 那句话里**明确带着任务编号** —— 它自己就表达了意图，不依赖上下文。
					// 若排在工单闸之后，用户说"任务 7 追加：换成 hg38"会被工单闸先拿去
					// 当"对工单的回答"（它里面可能有"换"字，而工单闸的取消词表收着
					// 改主意类说法）→ 工单被作废，而追加的意图丢了。
					//
					// ## 为什么排在结果确认之前
					//
					// 同理但更直接：结果确认的追问回的是"可以了/重做"，而点名句自带编号。
					// 用户说"任务 7 呢"时若被确认闸拦走，会消费掉这一轮却没答他的问题。
					//
					// 三种去向（判据在宿主 `parseTaskRef`）：
					//   - `none`   → 不是点名，**继续往下走**（很可能是普通指令）；
					//   - `query`  → 念 `speech`，这一轮被消费（用户就是想听进度）；
					//   - `append` → 念核对句，挂起等用户点头（不在这里写库/重派）。
					if (await this.tryResolveTaskRef(text)) return;
					// 需求变更：上一轮点名追加、还等着用户点头时，这一轮先当成对那句
					// **核对句**的回答去判（确认 / 取消 / 未明确）。
					//
					// 排在点名判定之后：用户可能等不及就直接说"确认"（不带编号），
					// 那也要能对上；但若他改口又说了一遍带编号的话，点名判定优先
					// —— 那句自带的新意图比"对旧核对的回答"更明确。
					if (await this.tryResolveAppendConfirm(text)) return;
					// V2.4.8：有工单在等确认时，这一轮发言**先当成对工单的回答**去判
					// （确认 / 取消 / 未明确）。放在最前面是因为工单朗读是助手刚刚说的
					// **最后一句话**，用户接下来的话默认就是在回它。
					//
					// 三种结果的去向（判据全在 `work-order.js` 里，三条入口共用）：
					//   - `confirm` → 派单，这一轮被消费；
					//   - `cancel`  → 作废 + 出声回执，这一轮被消费；
					//   - `unclear` → **当作新指令**：作废旧工单，让这句话继续走正常链路
					//     （用户裁定"没听清就是改主意了"，这样用户想改口最顺手）。
					if (await this.tryResolveWorkOrder(text)) return;
					// V2.5 需求 3：正等结果确认时，这一轮**先当成对那句追问的回答**去判。
					//
					// 为什么排在工单之后、提问之前：工单闸更紧（20 秒窗口、且它拦着
					// "派不派"这个不可逆动作），而结果确认的追问**是助手刚刚说的最后
					// 一句话**，紧接着的回答默认就是在回它 —— 比可能已经挂了几分钟的
					// 提问更"新鲜"。
					//
					// 与工单闸的关键差别：这里 `unclear` **返回 `false`**，让这句话继续
					// 走正常链路（用户可能压根是在问别的事）。判据与取向见
					// `tryResolveTaskConfirm` 的注释。
					if (await this.tryResolveTaskConfirm(text)) return;
					// 有未答问题时，这一轮发言**先当成回答**去匹配。
					//
					// 放在这里而不是 `handleFinal`：回答也是一个"整轮发言"，同样要
					// 等用户说完（静音满阈值）再匹配 —— 否则用户刚说"第一个"就会被
					// 立刻当成答案提交，而他其实还要补充"不是，我是说第三个"。
					//
					// 匹配不上时会返回 `false` 并继续走指令路径（见 `tryAnswerQuestion`
					// 的注释：宁可当新指令，也不能猜一个选项替用户答）。
					if (await this.tryAnswerQuestion(text)) return;
					// 需求：缩短思考时间 —— 常用闲聊/基础控制在**本地**接住，不走
					// `/polish` + `/route` 两次 LLM 往返（实测 0.5s + 1–1.5s，冷启动约 6s）。
					//
					// 为什么排在**所有**上下文判据之后：前面那几个回答的是"用户在回助手
					// 刚说过的话"（工单确认、结果确认、提问作答），语境比"通用闲聊"强
					// 得多。放在它们之前，一句「好的」会被当成打招呼回掉，工单**永远等
					// 不到确认** —— 所以词表也刻意不收工单闸的词表词（见 small-talk.js）。
					if (await this.trySmallTalk(text)) return;
					await this.runCommand(text);
				}

				/**
				 * 本地规则库：常用闲聊与基础控制的**免 LLM** 应答（V2.7）。
				 *
				 * ## 为什么必须"整串命中"
				 *
				 * 判据在纯函数 `small-talk.js` 里（可离线穷举词表，不必起浏览器）。
				 * 这里只负责**执行**动作：
				 *   - `reply` → `speakAside()` 出声回一句，**不动状态机**（与唤醒应答、
				 *     工单朗读同一条取舍：进 `SPEAKING` 会关麦，把用户紧接着的话吞掉）；
				 *   - `stop`  → 先掐掉正在念的播报，再出声确认（不掐的话用户听见的是
				 *     旧的播报尾音，不知道"停止"生效了没有）；
				 *   - `sleep` → 回一句后进休眠（用户明确表示不用了，不该再占着麦克风）。
				 *
				 * ## 界面上也要留痕
				 *
				 * `speakAside()` 内部已经 `notice()` + `pushHistory()`，用户回头看面板
				 * 能看到这句回复与它的来源，不会以为是"模型答的"。
				 *
				 * @param text - 整轮发言原文。
				 * @returns 是否已被规则库消费（`true` 时调用方不得再走普通指令链路）。
				 */
				async trySmallTalk(text) {
					if (this.smallTalkEnabled() !== true) return false;
					const hit = classifySmallTalk(text, {
						now: new Date(),
						lastAnswer: this.snapshot.answer,
						workers: this.config.routing?.workers ?? [],
						pendingDelegations: this.snapshot.pendingDelegations ?? 0,
						wakeWord: this.config.wake?.word,
					});
					if (hit === null) return false;

					this.smallTalkLog.push({ at: Date.now(), id: hit.id, matched: hit.matched, text: String(text).slice(0, 60) });
					if (this.smallTalkLog.length > 12) this.smallTalkLog.shift();

					// `stop`：先掐播报再回话。顺序不能反 —— 反了的话那句确认会跟旧播报
					// 叠在一起念，用户听到的是两句话混着说。
					if (hit.action === "stop") this.speaker.cancel();

					await this.speakAside(hit.reply, { interruptible: true });

					// `sleep`：念完再睡（`sleep()` 会 cancel 播报，先睡就等于没念）。
					// 判据用 `machine.get()` 现读：`speakAside()` 期间用户可能已经打断。
					if (hit.action === "sleep" && this.machine.get() === STATES.ACTIVE) this.sleep();
					return true;
				}

				/** 本地规则库开关（`smallTalk.enabled`，默认开）。 */
				smallTalkEnabled() {
					return this.config.smallTalk?.enabled !== false;
				}

				/**
				 * 手动提交当前这一轮（单击语音球）。
				 *
				 * 等满静音阈值是默认行为，但人总有"我说完了，快答"的时候，所以留这个逃生口。
				 * @returns 是否真的提交了（没有攒下内容时为 `false`）。
				 */
				submitTurn() {
					if (this.asideSpeaking) {
						this.asideSpeaking = false;
						this.asideInterruptible = false;
						this.engine.setBargeMode?.(false);
						this.speaker.cancel();
						this.notice("已停下，请讲。", "info");
						this.patch({ partial: "" });
						return true;
					}
					if (!this.turnGate.pending) return false;
					this.turnGate.flush("manual");
					return true;
				}

				/**
				 * 唤醒匹配参数。
				 *
				 * `fuzzy`（读音等价容错）**只在待机/休眠态开**：那两个状态等的就是
				 * 唤醒词，识别器把「壹号」写成「壹號」「易号」时也该唤醒；而 `active`
				 * 里调 `findWake` 是为了剥掉正文里可能带的前缀，此时若开 fuzzy，
				 * 会把「小缝纫机」这类正常中文当成唤醒词切掉 —— 那是帮倒忙。
				 */
				wakeOptions() {
					const status = this.machine.get();
					return {
						word: this.config.wake.word,
						aliases: this.config.wake.aliases,
						inline: this.config.wake.inlineCommand,
						fuzzy: status === STATES.STANDBY || status === STATES.SLEEPING,
					};
				}

				/**
				 * 唤醒应答（V2.4.7）：喊到唤醒词后**出声**回一句。
				 *
				 * ## 为什么以前只有界面文字
				 *
				 * 唤醒分支自 V1.0 起只调 `notice()`（界面提示）与 `chime()`（提示音），
				 * **从不走 `speaker.speak()`**。于是用户听到的只有一声"叮咚"，界面上写着
				 * 「我在，请说」—— 而语音场景里**界面文字等于没说**（用户不看屏幕）。
				 * 这不是回归，是一处能力缺失：能用耳朵确认"它听到了"才是语音助手的
				 * 基本反馈。修复就是把应答真正接到播报器上。
				 *
				 * ## 为什么不进 `SPEAKING`（本次最关键的取舍）
				 *
				 * 走 `SPEAKING` 会在应答期间关麦（"播报时关麦"那条约束），但唤醒应答
				 * 之后**紧接着**就该是用户的指令：内置 ASR 的唤醒短档只要求 300ms 静默
				 * 就收尾，所以「壹号，帮我打开…」很容易被切成两段，而第二段（用户的
				 * 真正指令）正好落在应答期间 —— 关麦就等于**把用户刚说的话吞掉**，
				 * 比"没有应答"严重得多。
				 *
				 * 所以这里保持麦克风开着，改由**两道既有防线**挡住自回声：
				 *   1. `echoGuard.remember(ack)`：文本级防线（应答 6 字，够得到 4 字下限）；
				 *   2. 麦克风采流本身带 `echoCancellation: true`（见 `engines/http.js`）。
				 * 若用户抢先说话，`pushFragment()` 会取消还没念完的应答（打断取向）。
				 *
				 * 与 `handleTurnEnd` 的播报同一条纪律：**记在前、念在后** —— 记晚了，
				 * 被录回来的那句就永远补不上（播报被打断时更是如此）。
				 */
				async wakeAck() {
					const raw = this.config.wake?.ackText;
					const ack = typeof raw === "string" && raw.trim() !== "" ? raw.trim() : WAKE_ACK_FALLBACK;
					// 界面提示始终保留：应答被关掉（`ackEnabled:false`）时它就是唯一反馈。
					this.notice(ack, "info");
					const record = (action, extra) => {
						this.wakeAckLog.push({ at: Date.now(), ack, action, ...(extra ?? {}) });
						if (this.wakeAckLog.length > 20) this.wakeAckLog.shift();
					};
					if (this.config.wake?.ackEnabled === false) {
						record("disabled");
						return;
					}
					// 用户已停用语音（应答是异步的，中间可能被停掉）就不该突然开口。
					if (this.machine.get() === STATES.OFF) {
						record("off");
						return;
					}
					const now = Date.now();
					// 同一句唤醒可能被判两次（VAD 把「壹号」切成两段、流式引擎的中间结果
					// 与最终结果各命中一次）。不去重就会听到**两遍**应答。
					if (now - this.lastWakeAckAt < WAKE_ACK_DEDUPE_MS) {
						record("deduped");
						return;
					}
					this.lastWakeAckAt = now;
					this.echoGuard.remember(ack);
					this.wakeAckSpeaking = true;
					try {
						await this.speaker.speak(ack);
						record("spoken");
					} catch (error) {
						// 播报器不可用（无 speechSynthesis、上游 TTS 挂掉）不该拖垮唤醒链路 ——
						// 界面提示与之前的提示音已经给过反馈。
						record("error", { message: error?.message ?? String(error) });
						warn("唤醒应答播报失败", error?.message ?? error);
					} finally {
						this.wakeAckSpeaking = false;
					}
				}

				/** 休眠时是否保持唤醒词监听（默认 true，见 config / wake-preference）。 */
				get keepWakeWord() {
					return this.config.sleep?.keepWakeWord !== false;
				}

				/**
				 * 设置面板开关：改「休眠常听唤醒词」并立刻生效。
				 *
				 * 立刻生效是必需的 —— 用户关掉时若正处休眠，麦克风应该**当场**关掉；
				 * 反之打开时当场开麦。只改配置不碰设备的话，要等下一次休眠才生效，
				 * 界面上看着像开关没反应。
				 *
				 * @param value - true/false。
				 * @returns 实际生效的值。
				 */
				setKeepWakeWord(value) {
					const next = writeWakePreference(value === true);
					this.config = { ...this.config, sleep: { ...this.config.sleep, keepWakeWord: next } };
					const status = this.machine.get();
					if (status === STATES.SLEEPING) {
						if (next) {
							this.engine.setWakeMode?.(true);
							if (!this.engine.wanted) this.engine.start();
						} else {
							this.engine.setWakeMode?.(false);
							this.engine.stop();
						}
					} else if (status === STATES.STANDBY) {
						this.engine.setWakeMode?.(true);
					}
					// 广播一次让面板的勾选状态跟着变（纯 config 变更不会触发重渲染）。
					this.patch({ keepWakeWordAt: Date.now() });
					return next;
				}

				/** 当前生效的静音提交阈值（毫秒）。 */
				get stopSilenceMs() {
					return this.turnGate?.silenceMs ?? this.baseSilenceMs ?? SILENCE_SUBMIT_MS;
				}

				/**
				 * 设置面板：改「停止时长」并立刻生效、刷新后保留。
				 *
				 * `null` / `"config"` 是「跟随配置」：回到宿主下发的 `turn.silenceMs`，
				 * 而不是回到某个写死的默认值 —— 否则用户改了 cordis.patch.yml 之后
				 * 点「跟随配置」反而会被客户端默认值顶掉。
				 *
				 * 若此刻已有待提交片段，`TurnGate.setSilenceMs()` 会从切换时刻重新
				 * 起算计时，避免改设置本身触发一次提交。
				 *
				 * @param value - 毫秒档位或「跟随配置」哨兵。
				 * @returns 实际生效的阈值（毫秒）。
				 */
				setStopSilence(value) {
					const next = writeSilencePreference(value);
					const effective = next ?? this.baseSilenceMs;
					this.stopSilencePreference = next;
					this.config = { ...this.config, turn: { ...this.config.turn, silenceMs: effective } };
					this.turnGate?.setSilenceMs(effective);
					// 广播一次让面板的下拉值跟着变（纯 config 变更不会触发重渲染）。
					this.patch({ stopDurationAt: Date.now() });
					return effective;
				}

				/**
				 * 执行一条指令：润色 → 写入会话。
				 * @param raw - 原始转录文本。
				 * @param options - `{ resumeHint }`：续话背景，只进润色上下文，不改用户原话。
				 */
				async runCommand(raw, options = {}) {
					const generation = this.generation;
					this.patch({ heard: raw, partial: raw, error: "" });

					// V1.7：专家管理命令在**润色前**用规则识别（润色会把结构化命令改写成
					// 自然语言，反而丢参数）。命中就执行并口头回报，不再走 LLM 路由。
					const command = parseExpertCommand(raw);
					if (command !== null) {
						await this.runExpertManagement(command, generation);
						return;
					}
					// V1.8：专家会话命令（列/开/切/关会话），同样在润色前用规则识别。
					const sessionCommand = parseSessionCommand(raw);
					if (sessionCommand !== null) {
						await this.runSessionManagement(sessionCommand, generation);
						return;
					}

					let text = raw;
					let via = "off";
					let task = raw;
					let workerId = "";
					let workerLabel = "";
					let routeVia = "";
					const canRoute =
						this.config.routing?.enabled === true &&
						Array.isArray(this.config.routing.workers) &&
						this.config.routing.workers.length > 0 &&
						!(this.session.mode === "switched" && this.session.routerPinned !== true);
					const resumeHint = typeof options.resumeHint === "string" ? options.resumeHint : "";

					if (this.config.polish.enabled && canRoute && this.routeFn === route) {
						// 合并润色 + 路由为一次 LLM 调用，节省整整一跳远程往返（实测省 0.5–2.0s）。
						try {
							const outcome = await polishAndRoute(raw, resumeHint);
							if (generation !== this.generation) return;
							if (typeof outcome?.polished === "string" && outcome.polished.trim() !== "") {
								text = outcome.polished.trim();
								via = typeof outcome.polishVia === "string" ? outcome.polishVia : "llm";
							}
							if (typeof outcome?.task === "string" && outcome.task.trim() !== "") {
								task = outcome.task.trim();
							} else {
								task = text;
							}
							const routedId = typeof outcome?.worker === "string" ? outcome.worker : "general";
							const worker =
								this.config.routing.workers.find((row) => row.id === routedId) ??
								this.config.routing.workers.find((row) => row.id === "general");
							routeVia = typeof outcome?.routeVia === "string" ? outcome.routeVia : typeof outcome?.via === "string" ? outcome.via : "llm";
							if (worker !== undefined) {
								workerId = worker.id;
								workerLabel = worker.label ?? "";
							}
						} catch (error) {
							warn("联合润色路由不可用，回落分步/原话", error);
							this.notice("润色路由服务异常，已按原话发送。", "warn");
							routeVia = "error";
						}
						this.patch({ heard: text, polishVia: via, routedWorker: "", routeVia });
					} else {
						if (this.config.polish.enabled) {
							try {
								const result = await polish(raw, resumeHint);
								if (generation !== this.generation) return;
								if (typeof result?.text === "string" && result.text.trim() !== "") {
									text = result.text.trim();
									via = typeof result.via === "string" ? result.via : "llm";
								}
							} catch (error) {
								// 润色失败不影响主链路：原话照发，但要让用户知道这次没润色。
								warn("润色不可用", error);
								this.notice("润色服务不可用，已按原话发送。", "warn");
							}
						}
						this.patch({ heard: text, polishVia: via });
						task = text;
						if (canRoute) {
							try {
								const outcome = await this.routeFn(text);
								if (generation !== this.generation) return;
								if (typeof outcome?.task === "string" && outcome.task.trim() !== "") task = outcome.task.trim();
								const routedId = typeof outcome?.worker === "string" ? outcome.worker : "general";
								const worker =
									this.config.routing.workers.find((row) => row.id === routedId) ??
									this.config.routing.workers.find((row) => row.id === "general");
								routeVia = typeof outcome.via === "string" ? outcome.via : "llm";
								if (worker !== undefined) {
									workerId = worker.id;
									workerLabel = worker.label ?? "";
								}
							} catch (error) {
								warn("意图路由不可用，按原目标发送", error);
								routeVia = "error";
							}
						}
						this.patch({ routedWorker: "", routeVia });
					}

					// V2.4.8 工单闸：**只对真专家**出工单等二次确认（用户裁定收窄）。
					// 通用（general）与无路由（语音助手自己处理）直接派单 —— 那两条路径
					// 没有"派错人"的风险，而专家派单不可挽回。判据在纯函数
					// `requiresWorkOrder()` 里，与"总开关"正交（见那里的注释）。
					if (requiresWorkOrder(workerId, this.config.confirm?.enabled !== false)) {
						await this.askWorkOrder({ task, workerId, workerLabel, routeVia, generation });
						return;
					}
					// 工单闸关着时保留旧行为（直接派单）。**不往流水里塞 `disabled`**：
					// 关闸后每次指令都记一条会把 20 条的有界流水刷满，反而盖掉真正要看的
					// 记录；"闸到底开没开"由 `__xfvDebug.workOrder().enabled` 直接回答。
					await this.dispatchTarget({ task, workerId, workerLabel, routeVia, generation });
				}

				/** 工单闸的**总开关**（与"目标是不是专家"正交，后者见 `requiresWorkOrder()`）。 */
				get orderGateEnabled() {
					return this.config.confirm?.enabled !== false;
				}

				/** 念完工单等确认的时限（毫秒）。 */
				get orderTimeoutMs() {
					const value = this.config.confirm?.timeoutMs;
					return Number.isFinite(value) && value > 0 ? value : 20000;
				}

				/**
				 * V2.4.8 工单闸：把识别结果念回成一张**工单**，等用户语音确认再派单。
				 *
				 * ## 为什么"念完才开始计时"
				 *
				 * `createdAt` 在朗读**返回之后**才落值。若在生成对象时就落值，一张
				 * 十秒长的工单会自己吃掉十秒确认窗口（念 10 秒 + 等 20 秒 = 实际只剩
				 * 10 秒可答）。而 `isOrderLive()` 对 `createdAt === null` 返回**有效**
				 * —— 用户完全可能听到一半就明白了，直接抢答，那一句要过 3 秒静音门槛
				 * 才提交，提交时文案可能还没念完。
				 *
				 * ## 为什么不进 `SPEAKING`
				 *
				 * 与 `wakeAck()` 同一条取舍（V2.4.7 已付过学费）：进播报态会关麦，
				 * 而工单念完之后**紧接着**就是用户那句「确认」—— 关麦等于把答案吞掉。
				 * 所以工单朗读走 `speakAside()`（不迁状态、不关麦），靠 `echoGuard`
				 * 挡住自回声（工单文案远超 4 字下限，能挡住）。
				 *
				 * @param options - `{ task, workerId, workerLabel, routeVia, generation }`。
				 */
				async askWorkOrder({ task, workerId, workerLabel, routeVia, generation }) {
					// 上一张还在等确认 → 用户改主意了，**静默**作废。出声会挡在用户
					// 自己新指令的前面，而且那句"旧工单作废"还可能被识别成指令的一部分。
					this.discardWorkOrder("superseded", "new-command");
					// 需求变更：追加挂起同理丢掉 —— 它也在等一句返回，而用户此刻说的是
					// 一件**新事**（新指令已走到派单前这一步）。留着它会让紧接着的那句
					// "确认"歧义：既像在答新工单、又像在答旧追加。
					this.dropPendingAppend("new-command");

					const speech = this.orderSpeech(task, workerLabel);
					const order = {
						id: `order-${(this.workOrderSeq += 1)}`,
						task,
						workerId,
						workerLabel,
						routeVia,
						speech,
						createdAt: null,
						timeoutMs: this.orderTimeoutMs,
						grace: 0,
						state: "pending",
					};
					this.pendingWorkOrder = order;
					this.patch({ pendingWorkOrder: this.workOrderView() });
					this.recordWorkOrder("asked", { id: order.id, task, workerId, workerLabel, speech });
					this.pushHistory("assistant", speech);
					// 先抬高休眠下限**再开口**。长工单念十几秒，而 `pushFragment` 那次
					// 武装的休眠计时是「静音阈值 + 5s」（默认约 8s）—— 不抬高的话，
					// 它会赶在朗读中途到点，把刚建好的工单当成"用户离开了"睡掉。
					// （此时 `createdAt` 还是 null，`armIdle` 按"现在 + 时限"算，只会更宽。）
					this.armIdle();

					await this.speakAside(speech);
					if (generation !== this.generation) return;
					// 念的过程中用户已经开口说了新指令 → 这张工单已被顶掉，别再起点。
					if (this.pendingWorkOrder !== order) return;
					order.createdAt = Date.now();
					this.armOrderTimer(order);
					this.armIdle();
					this.syncConfirmVadMode();
				}

				/** 按配置渲染工单朗读文案（同时用作界面文字，保证"看到的等于听到的"）。 */
				orderSpeech(task, workerLabel) {
					const cfg = this.config.confirm ?? {};
					return renderOrderSpeech({ task, workerLabel }, cfg.template, cfg.maxTaskChars);
				}

				/**
				 * 念一句**旁白**：工单、超时作废、取消回执。
				 *
				 * ## 为什么这段期间要**关麦**（与唤醒应答相反，是刻意的分歧）
				 *
				 * 唤醒应答（`wakeAck`）故意**不**关麦：它后面紧接的就是用户的指令，
				 * 关麦会把用户那半句吞掉。这三句旁白的场景完全不同 —— 用户的任务
				 * **早已提交**，接下来唯一该发生的事就是等他听完再回一句确认。
				 *
				 * 而这里不关麦有一个**灾难级**的失败方向：旁白自己就含"确认"「确认吗」
				 * 「先不派」这类词，而回声抑制的最短比对长度是 4 字（`MIN_ECHO_LENGTH`）
				 * —— 「确认吗」只有 3 字，**整段越不过闸门**，会被当成用户说的话
				 * 攒进本轮、3 秒后提交，于是助手**拿自己的问句确认了自己的工单**。
				 * 这不是猜测：旁白长度上限（`maxTaskChars` 60 + 固定句式）远超应答的
				 * 6 字，被切成短碎片的机会大得多。
				 *
				 * 代价显式接受：用户不能在朗读期间抢答。若他真抢答了，那句话会被丢掉，
				 * 但 20 秒确认窗口还在，再说一遍即可 —— 而"助手自我确认并派单"是不可
				 * 挽回的。两个错误的代价不对称，所以选关麦。
				 *
				 * ## 为什么不走 `SPEAKING` 状态
				 *
				 * 三个硬理由：① `onTransition(SPEAKING)` 会作废工单（麦克风都关了，
				 * 还等谁确认）；② 迁移会 `generation += 1`，而 `askWorkOrder` 正要靠
				 * 代号确认"念完之后这张工单还在不在"，一迁就自我作废；
				 * ③ 界面标签会来回闪「播报中」。所以这里做**局部**的引擎控制 ——
				 * 停麦、念、按既有的 `armEchoGuard()` 静默 700ms 后重开（复用
				 * 「播报完不立刻开麦」那条已验证的防线，含 `generation` 守卫）。
				 *
				 * @param text - 朗读文本。
				 */
				async speakAside(text, options = {}) {
					const content = String(text ?? "").trim();
					if (content === "") return;
					// 用户已停用语音就不该突然开口（旁白是异步的，中间可能被停掉）。
					if (this.machine.get() === STATES.OFF) return;
					this.notice(content, "info");
					// 记在前、念在后：记晚了，被自己录回来的那句就永远补不上。
					this.echoGuard.remember(content);
					const micWasOpen = this.machine.get() === STATES.ACTIVE;
					const wantInterruptible = options?.interruptible === true && micWasOpen && this.bargeEnabled();
					// 可打断模式（规则库回复、SQLite 任务列表播报、派单回执等）：
					// 保持麦克风开启并切入播报期插话档（与常规 SPEAKING 同级防回声 + 随时可语音打断）。
					const canLiveBarge = wantInterruptible && this.engine?.wanted === true;
					// 不可打断模式（工单/追加的「确认吗」短问句，防自我确认）：
					// 直采 PCM 引擎采用热静音不拆流；旧引擎则停麦 + armEchoGuard。
					const canSoftMute =
						!canLiveBarge &&
						micWasOpen &&
						this.engine?.wanted === true &&
						typeof this.engine?.setSoftMuted === "function" &&
						typeof this.engine?.reset === "function";

					if (canLiveBarge) {
						this.engine.reset?.();
						this.engine.setSoftMuted?.(false);
						this.engine.setWakeMode?.(false);
						this.engine.setBargeMode?.(true);
						this.bargeArmUntil = Date.now() + 260;
					} else if (canSoftMute) {
						this.engine.reset();
						this.engine.setSoftMuted(true);
					} else if (micWasOpen) {
						this.engine.stop();
					}
					this.asideSpeaking = true;
					this.asideInterruptible = canLiveBarge;
					let speakRes = null;
					try {
						speakRes = await this.speaker.speak(content);
					} catch (error) {
						warn("旁白播报失败", error?.message ?? error);
					} finally {
						const wasInterrupted = !this.asideSpeaking;
						this.asideSpeaking = false;
						this.asideInterruptible = false;
						if (canLiveBarge) {
							this.engine.setBargeMode?.(false);
							if (!wasInterrupted) {
								const exactWebAudio = speakRes?.reason === "local-wav" || speakRes?.reason === "http";
								const guardMs = exactWebAudio ? 120 : 350;
								this.engine.clearPreRoll?.();
								if (typeof this.engine.muteFor === "function") this.engine.muteFor(guardMs);
							}
							this.syncConfirmVadMode();
						} else if (canSoftMute) {
							// WebAudio 精确播完仅留 120ms 房间余响，SAPI5 退路留 450ms；立即切确认短句快档。
							const exactWebAudio = speakRes?.reason === "local-wav" || speakRes?.reason === "http";
							const guardMs = exactWebAudio ? 120 : 450;
							this.engine.reset();
							this.engine.setSoftMuted(false);
							this.engine.muteFor?.(guardMs);
							this.syncConfirmVadMode();
							clearTimeout(this.echoTimer);
							const generation = this.generation;
							this.echoTimer = setTimeout(() => {
								this.echoTimer = null;
								if (this.disposed || generation !== this.generation) return;
								this.engine.muteFor?.(0);
								this.syncConfirmVadMode();
							}, guardMs);
						} else if (micWasOpen) {
							this.armEchoGuard();
						}
					}
				}

				/**
				 * 武装工单超时（`remaining` 按 `createdAt` 现算，不要直接用 `timeoutMs`
				 * —— 宽限过一次之后剩余时间只剩宽限量，拿总时长去等会白等 20 秒）。
				 *
				 * @param order - 工单对象。
				 */
				armOrderTimer(order) {
					clearTimeout(this.orderTimer);
					const deadline = (order.createdAt ?? Date.now()) + order.timeoutMs;
					const remaining = Math.max(1000, deadline - Date.now());
					this.orderTimer = setTimeout(() => {
						this.orderTimer = null;
						if (this.pendingWorkOrder !== order || order.state !== "pending") return;
						// 用户此刻**正在说话**（还有攒着没提交的片段）→ 他就是在回答这张
						// 工单，只是慢半步。宽限一次：否则"第 19 秒开口、第 22 秒提交"
						// 会被判超时，而那句「确认」随后还会被当成新指令派出去 —— 最坏结果。
						if (this.turnGate.pending && order.grace < 1) {
							order.grace += 1;
							order.timeoutMs += this.stopSilenceMs + 1000;
							this.patch({ pendingWorkOrder: this.workOrderView() });
							this.armOrderTimer(order);
							this.armIdle();
							return;
						}
						this.expireWorkOrder(order);
					}, remaining);
				}

				/**
				 * V2.4.8：这一轮是不是对**待确认工单**的回答。
				 *
				 * 判据集中在 `work-order.js` 的纯函数里（三条入口共用），这里只做路由：
				 *   - `confirm` → 派单；`cancel` → 作废并回一句；`unclear` → **当作新指令**
				 *     （用户裁定），作废旧工单后让这句话继续走正常链路。
				 *
				 * @param text - 整轮发言文本。
				 * @returns 是否已被这一轮消费（`true` 时调用方不得再当指令处理）。
				 */
				async tryResolveWorkOrder(text) {
					const order = this.pendingWorkOrder;
					if (order === null || order === undefined || order.state !== "pending") return false;
					if (!isOrderLive(order, Date.now())) {
						// 计时器本该已经作废它；走到这里是被别的事挤掉了（主线程忙）。
						// 补一次作废，别让僵尸工单继续拦后面的指令。
						this.expireWorkOrder(order);
						return false;
					}
					const verdict = classifyOrderReply(text);
					if (verdict.action === "confirm") {
						await this.confirmWorkOrder(order);
						return true;
					}
					if (verdict.action === "cancel") {
						this.cancelWorkOrder(order);
						return true;
					}
					this.discardWorkOrder("superseded", `unclear:${verdict.matched || "none"}`);
					return false;
				}

				/**
				 * 需求变更：有**追加在等确认**时，这一轮先当成对它的回答去判。
				 *
				 * ## 判据复用 `classifyOrderReply`（而不是新写一套）
				 *
				 * 用户的回答形态与工单闸**完全同类**（"确认/可以/行" vs "算了/取消" vs
				 * 别的）。再写一份词表必然漂移，而漂移的后果在这里尤其重：用户说了
				 * "确认"而两份词表一处认一处不认，就会出现"客户端认为已确认、宿主没
				 * 收到"这种两边对不上的状态。
				 *
				 * ## 三种去向，与工单闸**刻意不同的一处**
				 *
				 * | 判定 | 工单闸 | 追加（这里） |
				 * |---|---|---|
				 * | `confirm` | 派单，消费 | 提交追加（同 id 改正文并重跑），消费 |
				 * | `cancel` | 作废 + 出声，消费 | 作废 + 出声，消费 |
				 * | `unclear` | 作废 + **继续当新指令** | 同上（用户改主意最顺手） |
				 *
				 * `unclear` 的处理两边一致：作废并让这句话继续走正常链路 —— 用户可能
				 * 压根在说别的事，把"没听懂"当成"确认"是不可逆的错误。
				 *
				 * @param text - 整轮发言原文。
				 * @returns 是否已被这一轮消费。
				 */
				async tryResolveAppendConfirm(text) {
					const pending = this.pendingAppend;
					if (pending === null || pending === undefined) return false;
					// 计时器可能被别的事挤掉了：补一次作废，别让僵尸挂起拦后面的指令。
					if (Date.now() > (pending.createdAt ?? 0) + pending.windowMs) {
						this.expirePendingAppend(pending);
						return false;
					}
					const verdict = classifyOrderReply(text);
					if (verdict.action === "confirm") {
						await this.submitPendingAppend(pending);
						return true;
					}
					if (verdict.action === "cancel") {
						this.dropPendingAppend("cancelled");
						void this.speakAside("好，那就不改了。");
						return true;
					}
					this.dropPendingAppend(`unclear:${verdict.matched || "none"}`);
					return false;
				}

				/**
				 * 用户点头 → **真的提交追加**（同 id 改正文并重跑）。
				 *
				 * ## 为什么念的话术必须用宿主回的那句
				 *
				 * 与结果确认同一条纪律：**库里的状态与用户听到的话必须对得上**。
				 * 客户端自己拼一句"好，改了"，而宿主那边可能因为"任务已完成"拒绝了 ——
				 * 用户听到的是"改了"，台账里什么都没变。所以只念宿主回的 `speech`。
				 *
				 * ## 失败要如实说
				 *
				 * 追加提交失败（库里没这条、终态拒绝、重派没出去）时**不能沉默**：
				 * 用户说过要求、也听到了自己的核对句被复述（那意味着"这单成立了"），
				 * 此时静默 = 他以为改好了，而专家还在按老正文跑。
				 *
				 * @param pending - `pendingAppend` 对象。
				 */
				async submitPendingAppend(pending) {
					clearTimeout(this.appendTimer);
					this.appendTimer = null;
					this.pendingAppend = null;
					this.patch({ pendingAppend: null });
					let payload;
					try {
						payload = await this.taskAppendFn(pending.id, pending.addition);
					} catch (error) {
						warn("追加提交失败", pending.id, error?.message ?? error);
						this.recordTaskRef("error", { short: pending.short, message: String(error?.message ?? error) });
						this.notice("这次追加没提交上去，请再说一次。", "warn");
						return;
					}
					if (this.disposed) return;
					this.recordTaskRef("submitted", { short: pending.short, ok: payload?.ok === true, error: payload?.error ?? "" });
					const speech = String(payload?.speech ?? "").trim();
					if (speech !== "") {
						this.pushHistory("assistant", speech);
						await this.speakAside(speech);
						return;
					}
					// 宿主没给话术（老宿主/异常）：如实回一句，别让用户悬着。
					if (payload?.ok !== true) this.notice("这次追加没提交上去，请再说一次。", "warn");
				}

				/** 用户确认 → 真的派单。 */
				async confirmWorkOrder(order) {
					clearTimeout(this.orderTimer);
					this.orderTimer = null;
					order.state = "confirmed";
					this.pendingWorkOrder = null;
					this.patch({ pendingWorkOrder: null });
					this.syncConfirmVadMode();
					this.recordWorkOrder("dispatched", { id: order.id, workerId: order.workerId, workerLabel: order.workerLabel, via: order.routeVia });
					// 工单撤了，休眠计时回到正常档（问工单时被抬高了）。
					this.armIdle();
					try {
						await this.dispatchTarget({
							task: order.task,
							workerId: order.workerId,
							workerLabel: order.workerLabel,
							routeVia: order.routeVia,
							generation: this.generation,
						});
					} catch (error) {
						this.recordWorkOrder("error", { id: order.id, message: String(error?.message ?? error) });
						warn("工单派单失败", error?.message ?? error);
						void this.speakAside("这次派单没成功，请再说一次。");
					}
				}

				/** 用户明确取消 → 作废并回一句（回执必须出声，用户不看屏幕）。 */
				cancelWorkOrder(order) {
					clearTimeout(this.orderTimer);
					this.orderTimer = null;
					order.state = "cancelled";
					this.pendingWorkOrder = null;
					this.patch({ pendingWorkOrder: null });
					this.syncConfirmVadMode();
					this.recordWorkOrder("cancelled", { id: order.id, task: order.task });
					this.armIdle();
					void this.speakAside(ORDER_CANCELLED_TEXT);
				}

				/** 超时 → 作废并回一句（不吭声地丢掉一张工单，用户只会以为助手没听见）。 */
				expireWorkOrder(order) {
					clearTimeout(this.orderTimer);
					this.orderTimer = null;
					order.state = "expired";
					this.pendingWorkOrder = null;
					this.patch({ pendingWorkOrder: null });
					this.syncConfirmVadMode();
					this.recordWorkOrder("expired", { id: order.id, task: order.task, workerLabel: order.workerLabel });
					this.armIdle();
					void this.speakAside(ORDER_EXPIRED_TEXT);
				}

				/**
				 * 丢掉当前工单：`superseded`（被新指令顶掉 / 用户改主意）、
				 * `dropped`（状态迁走、麦克风要关、工单已无人可答）。
				 *
				 * 两者都**不出声** —— 这两类情形下用户要么正在说新话，要么已经离开。
				 *
				 * @param action - `superseded` | `dropped`。
				 * @param reason - 原因（`new-command` / `sleep` / `off` / `speaking` / …）。
				 */
				discardWorkOrder(action, reason) {
					const order = this.pendingWorkOrder;
					if (order === null || order === undefined) return;
					clearTimeout(this.orderTimer);
					this.orderTimer = null;
					order.state = action === "dropped" ? "dropped" : "superseded";
					this.pendingWorkOrder = null;
					this.patch({ pendingWorkOrder: null });
					this.syncConfirmVadMode();
					this.recordWorkOrder(action, { id: order.id, reason, task: order.task });
				}

				/** 工单的对外只读投影（快照与诊断面共用，避免两处形状漂移）。 */
				workOrderView() {
					const order = this.pendingWorkOrder;
					if (order === null || order === undefined) return null;
					return {
						id: order.id,
						task: order.task,
						workerId: order.workerId,
						workerLabel: order.workerLabel,
						speech: order.speech,
						createdAt: order.createdAt,
						timeoutMs: order.timeoutMs,
						deadline: (order.createdAt ?? Date.now()) + order.timeoutMs,
					};
				}

				/** 记一条工单流水（只读诊断线，有界 20 条）。 */
				recordWorkOrder(action, extra) {
					this.workOrderLog.push({ at: Date.now(), action, ...(extra ?? {}) });
					if (this.workOrderLog.length > 20) this.workOrderLog.shift();
				}

				/**
				 * 真正把任务发出去：专家走 `/delegate` 后台执行，其余写进（根）会话。
				 *
				 * 从 `runCommand()` 里抽出来的唯一理由是**工单闸**：确认之后要派的是
				 * "当时那张工单里记下的目标"，而不是"现在重新路由一遍"。重路由会让
				 * 用户确认的东西和实际派出去的东西不是一回事 —— 那这道闸就白设了。
				 *
				 * 降级链原样保留：委托失败 → 也进根 agent（用户最多损失"分错了人"，
				 * 不会损失指令本身）。
				 *
				 * @param options - `{ task, workerId, workerLabel, routeVia, generation }`。
				 */
				async dispatchTarget({ task, workerId, workerLabel, routeVia, generation }) {
					if (workerId !== "" && workerId !== "general") {
						// 真正的专家：提交给宿主后台执行，不切会话、不旁听中间过程。
						try {
							const result = await this.delegateFn(workerId, task);
							if (generation !== this.generation) return;
							if (result?.ok === true) {
								this.patch({
									routedWorker: workerLabel,
									routeVia,
									pendingDelegations: this.snapshot.pendingDelegations + 1,
									sessionTarget: this.session.describe(),
								});
								// 收到用户确认并成功派单后**必须出声回执**（并报出任务短码），
								// 避免静默提交导致用户以为没听见而反复说「确认」。
								const codePart = Number.isSafeInteger(result.short) && result.short > 0 ? `任务${result.short}，` : "";
								const ackSpeech =
									result.openedSession === true
										? `好的，已建立${codePart}${workerLabel}当时没有活跃会话，已新开会话交给它处理，完成后我会向您汇报。`
										: `好的，已建立${codePart}交给${workerLabel}处理，完成后我会向您汇报。`;
								this.pushHistory("assistant", ackSpeech);
								void this.speakAside(ackSpeech, { interruptible: true });
								// 立刻探一次（worker 可能几百毫秒就完成），并启动轮询。
								this.startReportPolling();
								this.pollReports();
								this.pollInteractions();
								return;
							}
							warn("委托被拒，指令改投根会话", workerId, result?.error);
							this.notice(`${workerLabel}暂时不可用，我先来处理。`, "warn");
						} catch (error) {
							warn("委托提交失败，指令改投根会话", error);
							this.notice("专家派单暂不可用，我先来处理。", "warn");
						}
						this.patch({ routedWorker: "", routeVia });
					} else if (workerId === "general") {
						// general = 根 agent「壹号」：**回家**（回常驻绑定），不 pin。
						if (this.session.usingPersistent() && this.session.mode !== "persistent") {
							await this.session.switchToPersistent();
						}
						this.patch({ routedWorker: "", routeVia, sessionTarget: this.session.describe() });
					} else {
						this.patch({ routedWorker: "", routeVia });
					}

					// 非委托路径：正常把任务写进（根）会话，等它的 turn/end 播报。
					this.machine.send(EVENTS.COMMAND);
					// 迁移会换代，所以要在 send 之后重新取一次代号再比较，
					// 否则 `accepted` 的失败处理会被自己刚触发的迁移判成"过期的回调"而跳过。
					const afterSend = this.generation;
					const accepted = await this.session.ask(task);
					if (afterSend !== this.generation) return;
					if (!accepted) {
						this.fail(new Error("prompt-rejected"));
					}
				}


				/**
				 * V1.7：执行一条专家管理命令（增 / 删 / 列）并口头回报。
				 *
				 * 与正常指令不同：管理命令不写会话、不派单，执行完直接说话。走完整的
				 * COMMAND → AGENT_MESSAGE → SPEAK_END 状态机，避免播完停在"思考中"。
				 *
				 * @param command - `parseExpertCommand()` 的结果。
				 * @param generation - 进入时的代号，用于检测期间被打断。
				 */
				async runExpertManagement(command, generation) {
					this.machine.send(EVENTS.COMMAND);
					let result;
					let speech;
					try {
						if (command.kind === "list") {
							const data = await listExperts();
							const names = (data?.workers ?? []).map((w) => w.label ?? w.id).join("、");
							result = { ok: data?.ok === true, ...data };
							speech = result.ok && names !== "" ? `现在的专家有：${names}。` : "现在没有可用专家。";
							if (Array.isArray(data?.workers)) this.refreshExperts(data.workers);
						} else if (command.kind === "add") {
							result = await addExpert(command.expert);
							speech = formatCommandSpeech(result, "add");
							if (result?.ok === true) {
								// 带上生成的 id，方便用户后续用名字删除。
								speech += `它的编号是 ${result.expert.id}。`;
								await this.syncExpertsAfterChange();
							}
						} else if (command.kind === "remove") {
							result = await removeExpert(command.id);
							speech = formatCommandSpeech(result, "remove");
							if (result?.ok === true) await this.syncExpertsAfterChange();
						}
					} catch (error) {
						warn("专家管理命令失败", error?.message ?? error);
						result = { ok: false, error: String(error?.message ?? error) };
						speech = formatCommandSpeech(result, command.kind);
					}
					if (generation !== this.generation) return;

					this.notice(speech, result?.ok === true ? "info" : "warn");
					this.patch({ lastReport: speech, answer: speech, routedWorker: "", routeVia: "expert-command" });
					this.pushHistory("assistant", speech);
					this.echoGuard.remember(speech);
					try {
						await this.speaker.speak(speech);
					} catch (error) {
						warn("管理命令播报失败", error?.message ?? error);
					}
					if (generation !== this.generation) return;
					this.machine.send(EVENTS.SPEAK_END);
					this.patch({ partial: "" });
				}

				/**
				 * V1.8：执行一条专家会话命令（列出 / 开 / 切 / 关会话）并口头回报。
				 *
				 * 与专家管理命令同一状态机：不写会话、不派单，直接说话。
				 *
				 * @param command - `parseSessionCommand()` 的结果。
				 * @param generation - 代号，检测期间被打断。
				 */
				async runSessionManagement(command, generation) {
					this.machine.send(EVENTS.COMMAND);
					let result;
					let speech;
					try {
						if (command.kind === "session-list") {
							const data = await listSessions();
							const sessions = data?.sessions ?? {};
							const parts = [];
							for (const [id, view] of Object.entries(sessions)) {
								const worker = (this.config.routing?.workers ?? []).find((w) => w.id === id);
								const label = worker?.label ?? id;
								// V2.4：逐条念出**会话名 + 状态**，不再只说序号 —— 用户要
								// 判断"哪个该激活"必须知道每个会话在干什么、现在什么状态。
								const list = (view.sessions ?? [])
									.map((s, i) => {
										const status = statusWord(s);
										const mark = s.active === true || s.status === "active" ? "（当前活跃）" : `（${status}）`;
										return `${i + 1}、${s.label ?? "未命名"}${mark}`;
									})
									.join("；");
								parts.push(`${label}：${list || "无"}`);
							}
							result = { ok: data?.ok === true, ...data };
							speech = parts.length > 0 ? `专家会话情况：${parts.join("；")}。` : "现在还没有会话。";
						} else {
							// 把中文 label 解析成专家 id。
							const worker = this.resolveExpertByIdOrLabel(command.expertLabel);
							if (!worker) {
								result = { ok: false, error: "worker-not-found" };
								speech = formatSessionSpeech(result, command.kind);
							} else {
								const id = worker.id;
								if (command.kind === "session-create") {
									result = await createSession(id);
									speech = formatSessionSpeech(result, "session-create");
								} else if (command.kind === "session-switch") {
									const data = await listSessions(id);
									const view = data?.sessions?.[id];
									const sessions = (view?.sessions ?? []).map((s) => s.sessionId);
									const target = this.pickSessionId(sessions, command.index, view?.activeSessionId);
									if (!target) {
										result = { ok: false, error: "session-not-found" };
										speech = formatSessionSpeech(result, "session-switch");
									} else {
										result = await switchSession(id, target);
										speech = result?.ok === true ? `已切换到${worker.label}的会话。` : formatSessionSpeech(result, "session-switch");
									}
								} else if (command.kind === "session-close") {
									const data = await listSessions(id);
									const view = data?.sessions?.[id];
									const sessions = (view?.sessions ?? []).map((s) => s.sessionId);
									const target = this.pickSessionId(sessions, command.index, view?.activeSessionId);
									if (!target) {
										result = { ok: false, error: "session-not-found" };
										speech = formatSessionSpeech(result, "session-close");
									} else {
										result = await closeSession(id, target);
										speech = result?.ok === true ? `已关闭${worker.label}的一个会话。` : formatSessionSpeech(result, "session-close");
									}
								} else if (command.kind === "session-status") {
									// V2.4 需求④：改状态走 setSessionStatus（宿主唯一写入口）。
									const data = await listSessions(id);
									const view = data?.sessions?.[id];
									const sessions = (view?.sessions ?? []).map((s) => s.sessionId);
									const target = this.pickSessionId(sessions, command.index, view?.activeSessionId);
									if (!target) {
										result = { ok: false, error: "session-not-found" };
										speech = formatSessionSpeech(result, "session-status");
									} else {
										result = await setSessionStatus(id, target, command.status);
										speech = result?.ok === true
											? (result.speech ?? `已改好${worker.label}的会话状态。`)
											: formatSessionSpeech(result, "session-status");
									}
								}
							}
						}
					} catch (error) {
						warn("会话命令失败", error?.message ?? error);
						result = { ok: false, error: String(error?.message ?? error) };
						speech = formatSessionSpeech(result, command.kind);
					}
					if (generation !== this.generation) return;

					this.notice(speech, result?.ok === true ? "info" : "warn");
					this.patch({ lastReport: speech, answer: speech, routedWorker: "", routeVia: "session-command" });
					this.pushHistory("assistant", speech);
					this.echoGuard.remember(speech);
					try {
						await this.speaker.speak(speech);
					} catch (error) {
						warn("会话命令播报失败", error?.message ?? error);
					}
					if (generation !== this.generation) return;
					this.machine.send(EVENTS.SPEAK_END);
					this.patch({ partial: "" });
				}

				/** 按 id 或展示名（含部分匹配）解析专家。 */
				resolveExpertByIdOrLabel(text) {
					const raw = String(text ?? "").trim().toLowerCase();
					if (raw === "") return null;
					const workers = this.config.routing?.workers ?? [];
					return workers.find((w) => w.id === raw || String(w.label ?? "").toLowerCase() === raw)
						?? workers.find((w) => String(w.label ?? "").toLowerCase().includes(raw) || w.id.includes(raw))
						?? null;
				}

				/** 按序号（1-based）挑会话 id；序号为 0 时用活跃会话。 */
				pickSessionId(sessionIds, index, activeId) {
					if (!Array.isArray(sessionIds) || sessionIds.length === 0) return "";
					if (Number.isInteger(index) && index > 0) return sessionIds[Math.min(index, sessionIds.length) - 1];
					return sessionIds.includes(activeId) ? activeId : sessionIds[sessionIds.length - 1];
				}

				/** 增删后重新拉清单，更新本地配置（卡通桌宠浮层据此增减）。 */
				async syncExpertsAfterChange() {
					try {
						const data = await listExperts();
						if (Array.isArray(data?.workers)) this.refreshExperts(data.workers);
					} catch (error) {
						warn("刷新专家清单失败", error?.message ?? error);
					}
				}

				/** 原地替换本地专家清单（保住配置对象引用）。 */
				refreshExperts(workers) {
					if (!Array.isArray(this.config.routing?.workers)) return;
					this.config.routing.workers.splice(0, this.config.routing.workers.length, ...workers);
				}

				/** ── 需求④ 统一互动流：按发生时间依次播报 ──────────────────────────
				 *
				 * ## 为什么是"一条流"而不是"各播各的"
				 *
				 * 三类需要用户介入的事来自不同通道：
				 *   - 权限审核 —— 宿主旁听会话事件的 `approval/asked`；
				 *   - 模型提问 —— 客户端自己旁听当前会话的 `tool/call`；
				 *   - 结果汇报 —— 委托中枢完成后入队。
				 *
				 * 各播各的话，两件几乎同时发生的事谁先出声取决于哪条通道先跑完，用户
				 * 听到的顺序是乱的。这里全部收进 `interactionQueue`（一个**按 `at` 排序**
				 * 的队列），由单一 drain 循环串行播报 —— 听到的顺序 = 发生的顺序。
				 *
				 * ## 游标为什么要 `"latest"` 起步
				 *
				 * 队列在宿主侧跨刷新存活。首帧从 0 拉会把上次会话（甚至几天前）的事
				 * 一次性全念出来。所以首帧只同步水位、不重放。
				 *
				 * ## 与 `/reports` 的关系（不重复播报）
				 *
				 * 宿主把汇报**同时**放进了 `/reports`（旧口径，冒烟脚本与既有调用仍在用）
				 * 与 `/interactions`（新口径）。本控制器只播报**后者**。开启统一流时
				 * 就不再单独轮询 `/reports`，否则同一条汇报会被念两遍。
				 * 统一流不可用时（老宿主）自动退回 `/reports` —— 降级链不断。
				 */

				/**
				 * 启动互动流轮询（幂等）。首次成功委托后调用（没有后台任务就无需轮询）。
				 *
				 * ## 起点：账本优先，`latest` 只是最后手段
				 *
				 * 早先的实现每次启动都把游标设成 `"latest"`（"只对齐水位、不重放历史"）。
				 * 那条策略挡得住"整批历史涌入"，但有两个洞 —— 也正是真机上"前面汇报过的
				 * 内容再打开又播一遍"的成因：
				 *
				 *   1. `latest` 对齐的是**服务端当前游标**，而它是 `max(Date.now(), …)`。
				 *      刷新发生在两次播报之间时，上次已播的条目会重新落进增量窗口；
				 *   2. 双通道：`/reports` 与 `/interactions` 是同一条汇报的两个端点，
				 *      首帧各拉一次，谁先到谁念（`interactionsAvailable` 要到第二轮才生效）。
				 *
				 * 现在改为：**有账本就从账本续**（水位 + 已播集合双重去重），
				 * 只有账本为空（首次使用、或用户清了存储）才退回 `latest` 对齐。
				 */
				startReportPolling() {
					if (this.disposed || this.reportTimer !== null) return;
					// 账本里有水位 → 从它续上（这就是"记住回答到哪个位置"）。
					if (this.interactionCursor === undefined) {
						const saved = this.ledger.cursor;
						this.interactionCursor = saved > 0 ? saved : "latest";
					}
					if (this.reportCursor === undefined) {
						const saved = this.ledger.cursor;
						this.reportCursor = saved > 0 ? saved : "latest";
					}
					const interval = Number.isFinite(this.config.interactions?.pollMs)
						? Math.max(500, this.config.interactions.pollMs)
						: Number.isFinite(this.config.routing?.reportPollMs)
							? Math.max(500, this.config.routing.reportPollMs)
							: 1500;
					this.reportTimer = setInterval(() => {
						this.pollReports();
						this.pollInteractions();
					}, interval);
					log(`互动流轮询已启动（间隔 ${interval}ms，水位 ${this.ledger.cursor > 0 ? this.ledger.cursor : "首次"}）`);
				}

				/** 停止互动流轮询。 */
				stopReportPolling() {
					if (this.reportTimer !== null) {
						clearInterval(this.reportTimer);
						this.reportTimer = null;
					}
				}

				/**
				 * 拉一次新汇报，入队后依次播报（**仅统一流不可用时走这条**）。
				 *
				 * ## 为什么"首帧 latest"不能省
				 *
				 * 常驻 agent / 汇报队列跨会话、跨刷新存活。若首帧从 0 开始拉，会把上次
				 * 会话（甚至几天前）的汇报一次性全念出来 —— 与会话事件的水位线同一类
				 * 事故。首帧只同步游标，之后才取增量。
				 */
				async pollReports() {
					if (this.disposed) return;
					// 统一互动流可用时由 pollInteractions 独占播报（避免同一条念两遍）。
					if (this.interactionsAvailable) return;
					try {
						const payload = await fetchReports(this.reportCursor);
						if (this.disposed) return;
						if (typeof payload?.cursor === "number") {
							if (this.cursorSeeded) this.ledger.advance(payload.cursor);
							else {
								this.ledger.seed(payload.cursor);
								this.cursorSeeded = true;
							}
							this.reportCursor = payload.cursor;
						}
						const incoming = Array.isArray(payload?.reports) ? payload.reports : [];
						if (incoming.length > 0) {
							// 服务端已按完成时间升序；客户端只做去重。
							//
							// 去重用**同一个账本**（`kind:"report"` + jobId）：这样降级通道
							// 与统一流共享一份"播过了"的记录 —— 即便两条通道同时活着、
							// 同一条汇报两边都拿到，也只会念一次（需求②的硬防线）。
							let queued = 0;
							for (const report of incoming) {
								const entry = {
									kind: "report",
									at: typeof report?.at === "number" ? report.at : undefined,
									key: String(report?.jobId ?? ""),
									label: String(report?.label ?? ""),
									speech: String(report?.speech ?? report?.summary ?? ""),
								};
								if (!this.ledger.claim(entry)) continue;
								if (!withinCatchup(entry, { now: Date.now(), windowMs: this.catchupWindowMs() })) {
									log("跳过过期汇报（太老了不补播）");
									continue;
								}
								this.interactionQueue.push(entry);
								queued += 1;
							}
							if (queued > 0) {
								this.patch({ pendingDelegations: Math.max(0, this.snapshot.pendingDelegations - queued) });
								this.drainInteractions();
							}
						}
					} catch (error) {
						// 轮询失败不打扰用户（间隔短、会重试），但要留一条可见结论。
						warn("汇报轮询失败（稍后重试）", error?.message ?? error);
					}
				}

				/**
				 * 拉一次统一互动流（权限审核 / 模型提问 / 结果汇报），入队后依次播报。
				 *
				 * 失败一次就把 `interactionsAvailable` 置假并退回报废的 `/reports` 轮询：
				 * 老宿主没有这个端点，持续 404 刷屏没有意义。但**每次**都会重试探测
				 * （见下面的恢复逻辑），所以临时故障不会永久降级。
				 */
				async pollInteractions() {
					if (this.disposed) return;
					if (this.config.interactions?.enabled === false) return;
					try {
						const payload = await fetchInteractions(this.interactionCursor);
						if (this.disposed) return;
						if (typeof payload?.cursor === "number") {
							// 首次（游标是 `latest`）只**对齐水位**不记账；之后每轮都推进账本，
							// 这样"重开时从哪儿续"有一个跨刷新可用的答案。
							if (this.cursorSeeded) this.ledger.advance(payload.cursor);
							else {
								this.ledger.seed(payload.cursor);
								this.cursorSeeded = true;
							}
							this.interactionCursor = payload.cursor;
						}
						if (!this.interactionsAvailable) {
							this.interactionsAvailable = true;
							log("统一互动流已接入（审批 / 提问 / 汇报按时间播出）");
						}
						const incoming = Array.isArray(payload?.interactions) ? payload.interactions : [];
						if (incoming.length === 0) return;
						const settings = this.config.interactions ?? {};
						let queued = 0;
						for (const entry of incoming) {
							// 宿主已按类型过滤过一遍，客户端再按配置守一次：两头都判才能
							// 保证"关掉审批播报"这件事在任一端改配置都立刻生效。
							if (entry?.kind === "approval" && settings.announceApprovals === false) continue;
							if (entry?.kind === "question" && settings.announceQuestions === false) continue;
							// 需求②的硬防线：同一条内容（按 `kind:key`）一辈子只播一次。
							// 跨刷新有效 —— 刷新后游标可能把旧条目重新纳入窗口，但账本认得它。
							if (!this.ledger.claim(entry)) continue;
							// 追补窗口：太老的条目记账（在上面 claim 里已记）但不真出声。
							// 用户关页面一天再回来时，不至于被一次性念完整个队列。
							if (!withinCatchup(entry, { now: Date.now(), windowMs: this.catchupWindowMs() })) {
								log(`跳过过期互动（${String(entry?.kind ?? "")}，太老了不补播）`);
								continue;
							}
							this.interactionQueue.push(entry);
							queued += 1;
							if (entry?.kind === "report") {
								this.patch({ pendingDelegations: Math.max(0, this.snapshot.pendingDelegations - 1) });
							}
						}
						if (queued > 0) this.drainInteractions();
					} catch (error) {
						if (this.interactionsAvailable) {
							this.interactionsAvailable = false;
							warn("统一互动流不可用，回退到汇报轮询", error?.message ?? error);
						}
					}
				}

				/**
				 * 追补窗口长度（毫秒）。配置可覆盖；`0` = 关掉窗口限制（全部补播）。
				 * @returns 窗口长度。
				 */
				catchupWindowMs() {
					const raw = this.config.interactions?.catchupWindowMs;
					return Number.isFinite(raw) ? Math.max(0, raw) : undefined;
				}

				/**
				 * 逐条播报互动队列（发生先后 = `at` 升序 = 入队顺序）。
				 *
				 * ## 为什么必须串行 + 等 SPEAK_END
				 *
				 * 多项几乎同时发生时，如果各自直接 `speak()`，后一条会 cancel 前一条
				 * —— 用户只听到最后一句。这里用 `interactionDraining` 做互斥，一条
				 * 播完（含回声静默）再播下一条，保证"按时间先后依次呈现"。
				 */
				async drainInteractions() {
					if (this.disposed || this.interactionDraining) return;
					this.interactionDraining = true;
					try {
						while (this.interactionQueue.length > 0 && !this.disposed) {
							// 用户停用语音：队列留着，等下次 start() 再播，不擅自出声。
							if (this.machine.get() === STATES.OFF) break;
							const entry = this.interactionQueue.shift();
							const text = String(entry?.speech ?? "").trim();
							if (text === "") continue;

							this.patch({ lastReport: text, lastInteractionKind: String(entry?.kind ?? ""), answer: text });
							this.pushHistory("assistant", text);
							const wasSleeping = this.machine.get() === STATES.SLEEPING;
							if (wasSleeping) this.chime("wake");
							this.machine.send(EVENTS.AGENT_MESSAGE);
							this.echoGuard.remember(text);

							const generation = this.generation;
							try {
								await this.speaker.speak(text);
							} catch (error) {
								warn("互动播报失败", error?.message ?? error);
							}
							if (generation !== this.generation) break; // 期间被打断/休眠。
							this.machine.send(EVENTS.SPEAK_END);
							this.patch({ partial: "" });
							// V2.5 需求 3：**这条真的念完了** → 告诉宿主、接念追问。
							//
							// 位置刻意放在 `SPEAK_END` 之后而不是 `speak()` 之前：
							// 「结果播报完成」这个状态的定义就是"已经出声"，而
							// `speak()` 可能被 cancel（用户打断）、也可能自己失败。
							// 提前上报会把"没念出来"记成"念完了"，之后那个任务就
							// 永远停在 `announced` 等一个用户根本没听到的确认。
							//
							// ⚠️ **必须重取代号**（不要把上面那个 `generation` 传下去）。
							// `onTransition` 每迁一次都 `generation += 1`，而上面那行
							// `SPEAK_END`（`speaking → active`）**正好就是一次迁移** ——
							// 沿用旧代号会让 `announceTaskResult` 开头的
							// `generation !== this.generation` 判据**每一轮都成立**、
							// 直接 return。症状极难查：任务真的被推到 `announced` 了
							// （宿主那半边完全正常），但追问一句都不念、`pendingTaskConfirm`
							// 永远是 null —— 用户只听到结果，永远等不到那句"确认吗"。
							// 这里踩过一次，所以代号在**跨过状态迁移之后**重新取。
							const afterSpeak = this.generation;
							await this.announceTaskResult(entry, afterSpeak);
							if (afterSpeak !== this.generation) break;
							// 两条之间留一小段静默，避免连读糊成一句。
							await new Promise((resolve) => setTimeout(resolve, 400));
						}
					} finally {
						this.interactionDraining = false;
					}
				}

				/** ── V2.5 结果确认（需求 3）：播报完成 → 追问 → 用户点头 ────────── */

				/**
				 * 一条汇报**真的念完之后**：告诉宿主 + 接念追问，并进入"等确认"。
				 *
				 * ## 为什么这一步必须存在（而不是宿主自己知道）
				 *
				 * 需求 4 把「结果播报完成」列为一个**独立状态**。而"有没有出声"这件事
				 * 只有浏览器知道 —— 宿主发完汇报就再也收不到任何信号。所以由客户端
				 * 在播报返回后回调 `/tasks/<id>/announce`，宿主才把 `run_done` 推到
				 * `announced` 并回一句追问。
				 *
				 * ## 只对汇报做，不对审批/提问做
				 *
				 * 审批与提问的任务 id 是调用 id（`callId`），在任务库**没有对应的行**。
				 * 对它们发 announce 只会拿到 404，白花一次往返。
				 *
				 * @param entry - 互动条目（`kind` / `key` / `jobId` / `label` / `task`）。
				 * @param generation - 调用时的代号（期间被打断/休眠就放弃后续步骤）。
				 */
				async announceTaskResult(entry, generation) {
					if (String(entry?.kind ?? "") !== "report") return;
					// 关掉追问 = 退回 V2.4.7：结果照念，但没有确认闭环。
					if (this.config.tasks?.announce === false) return;
					const id = String(entry?.key ?? entry?.jobId ?? "").trim();
					if (id === "") return;
					const speech = String(entry?.speech ?? "").trim();

					let payload;
					try {
						payload = await this.taskAnnounceFn(id, speech);
					} catch (error) {
						// 老宿主没有这个端点（404）、或 `taskStore` 没建起来（503）。
						// **不是用户要处理的事**：结果已经念出来了，追问这一步缺失
						// 只是少了一个闭环，不该弹错误提示打断他。
						warn("结果播报上报失败（本次不追问确认）", id, error?.message ?? error);
						this.recordTaskConfirm("error", { id, message: String(error?.message ?? error) });
						return;
					}
					if (this.disposed || generation !== this.generation) return;

					// 幂等：已经播报过时 `first:false` 且 `speech` 为空。
					// 客户端轮询/重试都可能重复调到同一条汇报 —— 此时**绝不能**再追问一遍。
					if (payload?.first !== true) {
						this.recordTaskConfirm("dup", { id, reason: String(payload?.reason ?? "not-first") });
						return;
					}

					const prompt = String(payload?.speech ?? "").trim();
					const task = payload?.task ?? null;
					// 顶掉上一张（见 `pendingTaskConfirm` 的长注释：一句"可以了"不能结两件事）。
					this.supersedeTaskConfirm("new-report");
					const windowMs = Number.isFinite(this.config.tasks?.confirmWindowMs)
						? Math.max(1000, this.config.tasks.confirmWindowMs)
						: TASK_CONFIRM_WINDOW_FALLBACK_MS;
					this.pendingTaskConfirm = {
						id,
						label: String(task?.label ?? entry?.label ?? ""),
						task: String(task?.task ?? entry?.task ?? ""),
						speech: prompt,
						createdAt: Date.now(),
						windowMs,
					};
					this.patch({ pendingTaskConfirm: this.taskConfirmView() });
					this.recordTaskConfirm("announced", { id, speech: prompt });

					// 追问本身**不能进 `SPEAKING`**（同工单朗读那条取舍）：进播报态会关麦，
					// 而这句问完之后紧接着就是用户的"可以了"—— 关麦等于把答案吞掉。
					// 走 `speakAside()`：停麦 → 念 → 700ms 静默后重开。
					this.pushHistory("assistant", prompt);
					await this.speakAside(prompt);
					if (this.disposed || generation !== this.generation) return;
					// 念完才开始计时（同工单闸：念 5 秒却按念前开始算，窗口就白短 5 秒）。
					const current = this.pendingTaskConfirm;
					if (current !== null && current.id === id) this.armTaskConfirmTimer(current);
				}

				/**
				 * 武装/重置结果确认的窗口计时器。
				 *
				 * ## 为什么到点是**静默放弃**而不是出声催
				 *
				 * 工单超时会说一句「那张工单我先作废了」—— 因为它拦着用户接下来的指令，
				 * 不交代会让用户以为助手没听见。结果确认完全不同：它**不拦任何东西**，
				 * 用户想说什么都可以直接说。窗口过了就过了，任务留在 `announced`
				 * （诚实状态：结果确实报过了、只是用户没点头）。
				 *
				 * 出声催反而有害：用户可能已经出门了，回来听到一句"那个结果您确认吗"
				 * 只会莫名其妙。
				 *
				 * @param pending - `pendingTaskConfirm` 对象。
				 */
				armTaskConfirmTimer(pending) {
					clearTimeout(this.taskConfirmTimer);
					const deadline = (pending.createdAt ?? Date.now()) + pending.windowMs;
					const remaining = Math.max(1000, deadline - Date.now());
					this.taskConfirmTimer = setTimeout(() => {
						this.taskConfirmTimer = null;
						if (this.pendingTaskConfirm !== pending) return;
						// 用户此刻正在说话（有攒着没提交的片段）→ 他就是在回答这句追问，
						// 只是慢半步。宽限一轮：否则"窗口最后一秒开口、下一句才提交"
						// 会被判过期，而那句"可以了"随后还会被当成普通指令发给助手。
						if (this.turnGate.pending) {
							this.armTaskConfirmTimer({ ...pending, createdAt: Date.now() });
							return;
						}
						this.expireTaskConfirm(pending);
					}, remaining);
				}

				/** 窗口到点：静默放弃（见 `armTaskConfirmTimer` 的注释）。 */
				expireTaskConfirm(pending) {
					clearTimeout(this.taskConfirmTimer);
					this.taskConfirmTimer = null;
					if (this.pendingTaskConfirm !== pending) return;
					this.pendingTaskConfirm = null;
					this.patch({ pendingTaskConfirm: null });
					this.recordTaskConfirm("expired", { id: pending.id });
				}

				/** 丢掉当前等待中的结果确认（不出声）。 */
				dropTaskConfirm(reason) {
					const pending = this.pendingTaskConfirm;
					if (pending === null || pending === undefined) return;
					clearTimeout(this.taskConfirmTimer);
					this.taskConfirmTimer = null;
					this.pendingTaskConfirm = null;
					this.patch({ pendingTaskConfirm: null });
					this.recordTaskConfirm("dropped", { id: pending.id, reason });
				}

				/** 被新一轮播报结果顶掉（不出声，理由见 `pendingTaskConfirm` 的注释）。 */
				supersedeTaskConfirm(reason) {
					const pending = this.pendingTaskConfirm;
					if (pending === null || pending === undefined) return;
					clearTimeout(this.taskConfirmTimer);
					this.taskConfirmTimer = null;
					this.pendingTaskConfirm = null;
					this.patch({ pendingTaskConfirm: null });
					this.recordTaskConfirm("superseded", { id: pending.id, reason });
				}

				/** 结果确认的对外只读投影（快照与诊断面共用，避免两处形状漂移）。 */
				taskConfirmView() {
					const pending = this.pendingTaskConfirm;
					if (pending === null || pending === undefined) return null;
					return {
						id: pending.id,
						label: pending.label,
						task: pending.task,
						speech: pending.speech,
						createdAt: pending.createdAt,
						windowMs: pending.windowMs,
						deadline: (pending.createdAt ?? Date.now()) + pending.windowMs,
					};
				}

				/** 记一条结果确认流水（只读诊断线，有界 20 条）。 */
				recordTaskConfirm(action, extra) {
					this.taskConfirmLog.push({ at: Date.now(), action, ...(extra ?? {}) });
					if (this.taskConfirmLog.length > 20) this.taskConfirmLog.shift();
				}

				/**
				 * V2.5：这一轮是不是对**已播报结果**的回应。
				 *
				 * ## 与工单闸的判序不同（这是刻意的不对称）
				 *
				 * 工单闸里 `unclear` 的处置是"**当作新指令**、作废旧工单"；这里
				 * 恰恰相反：`unclear` 要**返回 `false`**，让这句话继续走正常链路。
				 *
				 * 理由：两者的失败代价方向相反。
				 *   - 工单闸判不清 → 用户多半是改主意了，让他改口最顺手；
				 *   - 结果确认判不清 → 用户那句话**很可能根本不是对这条结果说的**
			     *     （他在问别的事、在跟别人讲话）。当作"对结果的态度"去处理
				 *     会既答错事、又动状态。所以判不清就**什么都不做**，让正常
				 *     链路照常走 —— 这与 `announced` 状态"不推进"是同一条取向。
				 *
				 * 判据本身在**宿主**（`lib/task-status.js` 的 `classifyTaskReply`）：
				 * 客户端只把原话发上去，拿到 `action` 再决定怎么念。
				 *
				 * @param text - 整轮发言原文。
				 * @returns 是否已被这一轮消费（`true` 时调用方不得再当指令处理）。
				 */
				async tryResolveTaskConfirm(text) {
					const pending = this.pendingTaskConfirm;
					if (pending === null || pending === undefined) return false;
					// 窗口已过（计时器可能被别的事挤掉了）：补一次作废，别让僵尸确认拦后面的指令。
					if (Date.now() > (pending.createdAt ?? 0) + pending.windowMs) {
						this.expireTaskConfirm(pending);
						return false;
					}

					let payload;
					try {
						payload = await this.taskReplyFn(pending.id, text);
					} catch (error) {
						// 判据在宿主、这里只负责念 —— 宿主不可用时**不做任何猜测**
						// （猜错的代价是"把没做完的事记成用户已确认"，那是终态）。
						warn("结果确认判定失败（当作普通指令继续）", pending.id, error?.message ?? error);
						this.recordTaskConfirm("error", { id: pending.id, message: String(error?.message ?? error) });
						return false;
					}
					if (this.disposed) return false;
					const action = String(payload?.action ?? "unclear");

					if (action === "unclear") {
						// 见方法注释：不消费这一轮，也不动状态。
						this.recordTaskConfirm("unclear", { id: pending.id, matched: String(payload?.matched ?? "") });
						return false;
					}

					if (action === "accept") {
						clearTimeout(this.taskConfirmTimer);
						this.taskConfirmTimer = null;
						this.pendingTaskConfirm = null;
						this.patch({ pendingTaskConfirm: null });
						this.syncConfirmVadMode();
						this.recordTaskConfirm("accepted", { id: pending.id, ok: payload?.ok === true, reason: payload?.reason ?? "" });
						// 宿主回的是**已经写好**的收尾话（"好，XX 那边就算完成了"）。
						// 客户端拼一句自己的会让"库里记的"和"用户听到的"失去对应关系。
						const speech = String(payload?.speech ?? "").trim();
						if (speech !== "") await this.speakAside(speech, { interruptible: true });
						return true;
					}

					if (action === "reopen") {
						clearTimeout(this.taskConfirmTimer);
						this.taskConfirmTimer = null;
						this.pendingTaskConfirm = null;
						this.patch({ pendingTaskConfirm: null });
						this.syncConfirmVadMode();
						this.recordTaskConfirm("reopened", { id: pending.id, ok: payload?.ok === true, error: payload?.error ?? "" });
						const speech = String(payload?.speech ?? "").trim();
						if (speech !== "") await this.speakAside(speech, { interruptible: true });
						return true;
					}

					// 宿主回了没见过的 action（版本不匹配）：**不消费**，让正常链路兜住。
					this.recordTaskConfirm("unknown", { id: pending.id, action });
					return false;
				}

				/** ── 需求变更：点名任务（查询 / 追加） ─────────────────────────── */

				/**
				 * 用户**点名了一个任务**时这一轮的处置（需求变更核心）。
				 *
				 * ## 为什么判定整个在宿主、客户端一点都不判
				 *
				 * 用户裁定的规则是「任务边界由用户指定」：只有明确说出编号才算指向某个
				 * 既有任务。判定这件事要靠词表 + 编号解析（`parseTaskRef`），而**词表
				 * 只能有一份** —— 客户端再写一份必然漂移（工单闸与结果确认都吃过亏）。
				 * 所以客户端把**用户原话**整句发上去，宿主回 `kind` 与可直接念的话术。
				 *
				 * ## 三种 kind
				 *
				 * - `none`：不是点名 → **返回 `false`**，让这句话继续走正常链路
				 *   （它很可能是普通指令，里面碰巧带了个"任务"字）；
				 * - `query`：用户就是想听进度 → 念 `speech`，**消费这一轮**；
				 * - `append`：要改内容 → 念核对话术（宿主给的 `speech`），挂起等确认，
				 *   **消费这一轮**（用户接下来那句"确认"是回答它，不该被当成新指令）。
				 *
				 * ## 为什么念核对句用 `speakAside()`
				 *
				 * 与工单闸、结果确认追问同一条取舍：进 `SPEAKING` 会**关麦**，而这句
				 * 问完之后紧接着就是用户的回答 —— 关麦等于自己把答案吞掉。`speakAside`
				 * 是"停麦 → 念 → 静默后重开"，用户的回答能落进麦克风。
				 *
				 * @param text - 整轮发言原文。
				 * @returns 是否已被这一轮消费（`true` 时调用方不得再当指令处理）。
				 */
				async tryResolveTaskRef(text) {
					// 没启用任务台账时不问宿主 —— 那只会拿到 503，白花一次往返。
					if (this.taskRefFn === undefined || this.taskRefFn === null) return false;
					let payload;
					try {
						payload = await this.taskRefFn(text);
					} catch (error) {
						// 宿主不可用（老版本没这个端点、库没建起来）：**不做任何猜测**。
						// 猜错的代价是双向的（同一件事裂成两条 / 两件事混在一起），
						// 且都无法从界面上看出来，所以宁可当普通指令继续走。
						warn("点名任务判定失败（当作普通指令继续）", error?.message ?? error);
						return false;
					}
					if (this.disposed) return false;
					const kind = String(payload?.kind ?? "none");
					if (kind === "none") return false;

					const speech = String(payload?.speech ?? "").trim();

					if (kind === "query") {
						this.recordTaskRef("query", { short: payload?.short, found: payload?.found === true });
						if (speech !== "") {
							this.pushHistory("assistant", speech);
							await this.speakAside(speech, { interruptible: true });
						}
						return true;
					}

					if (kind === "append") {
						// 找不到那个编号、或它已经完成并经用户确认 → 宿主给的是交代句，
						// **不挂起**（没有可确认的动作），但这一轮要消费掉 —— 用户明确
						// 点了个编号，不能话都不回就把它当普通指令派出去。
						if (payload?.accepted !== true || speech === "") {
							this.recordTaskRef("append-rejected", { short: payload?.short, reason: payload?.error ?? "not-found-or-closed" });
							if (speech !== "") await this.speakAside(speech);
							return true;
						}
						const task = payload?.task ?? null;
						const id = String(task?.id ?? "").trim();
						const addition = String(payload?.addition ?? "").trim();
						// 缺 id 或正文 → 挂起也没意义（确认之后无从执行）。如实回一句，
						// 不硬造一个待确认对象 —— 那种对象点完头会无声失败。
						if (id === "" || addition === "") {
							this.recordTaskRef("append-incomplete", { short: payload?.short, hasId: id !== "", hasAddition: addition !== "" });
							if (speech !== "") await this.speakAside(speech);
							return true;
						}
						// 顶掉上一张挂起（见 `pendingAppend` 的注释：一句"确认"不能结两件事）。
						this.dropPendingAppend("superseded");
						const windowMs = Number.isFinite(this.config.tasks?.confirmWindowMs)
							? Math.max(1000, this.config.tasks.confirmWindowMs)
							: TASK_CONFIRM_WINDOW_FALLBACK_MS;
						this.pendingAppend = {
							id,
							short: Number(payload?.short ?? 0),
							task: String(task?.task ?? ""),
							addition,
							speech,
							createdAt: Date.now(),
							windowMs,
						};
						this.patch({ pendingAppend: this.appendView() });
						this.recordTaskRef("append-asked", { short: payload?.short, addition });
						this.pushHistory("assistant", speech);
						await this.speakAside(speech);
						if (this.disposed) return;
						// 念完才开始计时（同工单闸/结果确认：念 4 秒却按念前算，窗口就白短）。
						const current = this.pendingAppend;
						if (current !== null && current.id === id && current.addition === addition) {
							this.armAppendTimer(current);
							this.syncConfirmVadMode();
						}
						return true;
					}

					// 宿主回了没见过的 kind（版本不匹配）：**不消费**，让正常链路兜住。
					this.recordTaskRef("unknown", { kind });
					return false;
				}

				/**
				 * 追加确认的窗口计时器。
				 *
				 * ## 为什么到点**出声**（与结果确认刻意不同）
				 *
				 * 结果确认超时是静默放弃 —— 它不拦任何东西，用户想说什么都行。
				 * 追加不同：它拦着"这句话到底算不算要改任务"这个判断。用户说完
				 * "任务 7 换成 hg38"、助手念了一遍核对、然后**什么都没发生** ——
				 * 用户会以为改好了（他明明听到助手复述了一遍），而实际上没有任何东西
				 * 被改。所以到点必须说一句"那张追加我先作废了，您再重说一遍"。
				 *
				 * @param pending - `pendingAppend` 对象。
				 */
				armAppendTimer(pending) {
					clearTimeout(this.appendTimer);
					const deadline = (pending.createdAt ?? Date.now()) + pending.windowMs;
					const remaining = Math.max(1000, deadline - Date.now());
					this.appendTimer = setTimeout(() => {
						this.appendTimer = null;
						if (this.pendingAppend !== pending) return;
						// 用户此刻正在说话 → 他就是在回答这句核对，宽限一轮（同工单闸）。
						if (this.turnGate.pending) {
							this.armAppendTimer({ ...pending, createdAt: Date.now() });
							return;
						}
						this.expirePendingAppend(pending);
					}, remaining);
				}

				/** 追加确认超时 → 作废 + 出声交代（见 `armAppendTimer` 的取舍）。 */
				expirePendingAppend(pending) {
					clearTimeout(this.appendTimer);
					this.appendTimer = null;
					if (this.pendingAppend !== pending) return;
					this.pendingAppend = null;
					this.patch({ pendingAppend: null });
					this.recordTaskRef("append-expired", { short: pending.short });
					void this.speakAside("那张追加我先作废了，您再重说一遍就行。");
				}

				/** 丢掉挂起中的追加（不出声：用户要么正在说新话、要么已经离开）。 */
				dropPendingAppend(reason) {
					const pending = this.pendingAppend;
					if (pending === null || pending === undefined) return;
					clearTimeout(this.appendTimer);
					this.appendTimer = null;
					this.pendingAppend = null;
					this.patch({ pendingAppend: null });
					this.recordTaskRef("append-dropped", { short: pending.short, reason });
				}

				/** 追加挂起的对外只读投影（快照与诊断面共用）。 */
				appendView() {
					const pending = this.pendingAppend;
					if (pending === null || pending === undefined) return null;
					return {
						id: pending.id,
						short: pending.short,
						task: pending.task,
						addition: pending.addition,
						speech: pending.speech,
						createdAt: pending.createdAt,
						deadline: (pending.createdAt ?? Date.now()) + pending.windowMs,
					};
				}

				/** 记一条点名/追加流水（只读诊断线，有界 20 条）。 */
				recordTaskRef(action, extra) {
					this.taskRefLog.push({ at: Date.now(), action, ...(extra ?? {}) });
					if (this.taskRefLog.length > 20) this.taskRefLog.shift();
				}

				/** ── 跨会话：列出 / 切换 / 新建（需求 ②） ───────────────────────── */

				/**
				 * 列出可以把语音指令投过去的会话（界面用）。
				 *
				 * 只读本地投影（不发请求）；要最新的宿主列表先 `refreshSessions()`。
				 * @returns `{ id, title, cwd, running, current }[]`，宿主顺序。
				 */
				listSessions() {
					return this.session.listTargets();
				}

				/**
				 * 拉一次宿主最新的会话列表（网络往返）。
				 *
				 * 与 `listSessions()` 分开，是因为两者代价差一个数量级：界面每次渲染
				 * 都读投影是免费的，而 refresh 要走一次 RPC。只有用户点"刷新"或
				 * 打开会话选择器时才该付这个代价。
				 * @returns 是否刷新成功。
				 */
				async refreshSessions() {
					const sessions = this.ctx.get("sessions");
					if (sessions === null || sessions === undefined || typeof sessions.refresh !== "function") return false;
					try {
						await sessions.refresh();
						return true;
					} catch (error) {
						warn("刷新会话列表失败", error?.message ?? error);
						return false;
					}
				}

				/**
				 * 把语音指令的目标切到另一个会话。
				 *
				 * ## 为什么必须先把界面切过去（`openInUi`）而不是切完就算了
				 *
				 * 用户是**用眼睛确认**目标换对了没有。切完不打开，界面上还停在
				 * 原来的会话，用户会以为没生效 —— 接着说的话进了新会话，自己却
				 * 在旧会话里找回答。所以这里切成功后**主动打开**那个会话。
				 *
				 * @param sessionId - 目标会话 id。
				 * @returns 是否切换成功。
				 */
				async switchSession(sessionId) {
					const ok = await this.session.switchTo(sessionId);
					if (!ok) {
						this.notice("没能切到那个会话，已退回当前会话。", "error");
						return false;
					}
					this.patch({ sessionId: this.session.sessionId });
					const label = this.listSessions().find((row) => row.id === this.session.sessionId)?.title ?? "";
					this.notice(`已切到「${label === "" ? String(this.session.sessionId).slice(0, 8) : label}」。`, "info");
					await this.session.ensure({ open: true });
					return true;
				}

				/**
				 * 新建一个会话并把语音目标切过去（"开个新会话派任务"）。
				 * @param options - `{ cwd, title }`；只填一项也可以。
				 * @returns 新会话 id，失败为 `null`。
				 */
				async newSession(options = {}) {
					const id = await this.session.createAndSwitch(options);
					if (id === null) {
						this.notice("新建会话失败，请稍后重试。", "error");
						return null;
					}
					this.patch({ sessionId: id });
					this.notice("已开一个新会话，接下来我说的都进这里。", "info");
					await this.session.ensure({ open: true });
					return id;
				}

				/** ── V2.4 需求③④：专家会话（状态机 + 命名）──────────────────────── */

				/**
				 * 拉一次宿主侧的专家会话清单（含 status）。
				 *
				 * 与 `listSessions()`（DSH 会话投影，用于"语音去向"）是**两件事**：
				 * 那个是"壹号的语音投到哪个 DSH 会话"，这个是"每位专家名下有哪些会话、
				 * 各自什么状态"。需求④只关心后者，所以单独一个读写面。
				 *
				 * @returns `{ [workerId]: {sessions, activeSessionId, digestCount} }`；失败返回 `{}`。
				 */
				async refreshExpertSessions() {
					try {
						const data = await listSessions();
						const sessions = data?.sessions ?? {};
						// 存进快照，界面重渲染时直接可用（不必每次渲染都发请求）。
						this.patch({ expertSessions: sessions });
						return sessions;
					} catch (error) {
						warn("拉取专家会话失败", error?.message ?? error);
						return this.snapshot.expertSessions ?? {};
					}
				}

				/**
				 * V2.4 需求④：改某个专家会话的状态（**用户确认后才调**）。
				 *
				 * 面板上点按钮 → 这里 → 宿主 `/sessions/<id>/status`。改完顺手刷新列表，
				 * 让界面立刻反映"原来那个活跃的变成挂起了"。
				 *
				 * @param workerId - 专家 id。
				 * @param sessionId - 目标会话。
				 * @param status - `active` / `suspended` / `finished`。
				 * @returns 宿主返回的结果对象。
				 */
				async setExpertSessionStatus(workerId, sessionId, status) {
					let result;
					try {
						result = await setSessionStatus(workerId, sessionId, status);
					} catch (error) {
						warn("设置会话状态失败", error?.message ?? error);
						result = { ok: false, error: String(error?.message ?? error) };
					}
					const worker = (this.config.routing?.workers ?? []).find((w) => w.id === workerId);
					const label = worker?.label ?? workerId;
					const word = { active: "活跃", suspended: "挂起", finished: "完结" }[status] ?? status;
					this.notice(
						result?.ok === true ? `已把${label}的这个会话设为${word}。` : formatSessionSpeech(result, "session-status"),
						result?.ok === true ? "info" : "warn",
					);
					await this.refreshExpertSessions();
					return result;
				}

				/**
				 * V2.4 需求③：手动给专家会话改名。
				 * @returns 宿主返回的结果对象。
				 */
				async renameExpertSession(workerId, sessionId, label) {
					let result;
					try {
						result = await renameSession(workerId, sessionId, label);
					} catch (error) {
						warn("会话改名失败", error?.message ?? error);
						result = { ok: false, error: String(error?.message ?? error) };
					}
					if (result?.ok !== true) this.notice("改名没成功。", "warn");
					await this.refreshExpertSessions();
					return result;
				}

				/**
				 * 切回常驻助手会话（跨会话聊完之后的"回家"）。
				 * @returns 是否成功。
				 */
				async backToAssistant() {
					const ok = await this.session.switchToPersistent();
					if (!ok) {
						this.notice("没找到常驻助手会话（可能未启用）。", "warn");
						return false;
					}
					this.patch({ sessionId: this.session.sessionId });
					this.notice("已切回壹号常驻助手。", "info");
					return true;
				}

				/** ── 提问应答（只做「模型提问」，不碰「工具审批」）────────────────── */

				/**
				 * 把问答桥接到当前会话的投影上（换会话/首次绑定后都要调）。
				 *
				 * @returns 是否接上（接不上不是错误：精简 profile 没装 `dsh-user-questions`）。
				 */
				attachQuestions() {
					const binding = this.session.binding;
					const sessionId = this.session.sessionId;
					if (binding === null || sessionId === null) return false;
					// 换绑时把"正在等答"清掉：那条问题是上一个会话的。
					this.patch({ question: null });
					return this.questions.attach(sessionId, binding);
				}

				/**
				 * 收到一个新问题：响提示音 → 念出来 → 进"等作答"状态。
				 *
				 * ## 为什么 `open` 状态也要念
				 *
				 * `open` = 工具调用还开着、界面问题卡还在。这时**我不能替用户答**
				 * （`answer()` 只收 `continued`），但用户可能根本没在看屏幕 ——
				 * 念出来仍然有价值（他可以抬手点界面）。念完在界面上标注
				 * "请到界面上确认"，让他知道该看哪儿。
				 *
				 * @param payload - `{ sessionId, callId, state, questions }`。
				 */
				async handleQuestion(payload) {
					if (this.disposed) return;
					// 用户已停用语音时不要突然开口。
					if (this.machine.get() === STATES.OFF) return;
					const questions = Array.isArray(payload?.questions) ? payload.questions : [];
					if (questions.length === 0) return;

					const spoken = questions
						.map((item, index) => speakQuestion(item, index, questions.length))
						.join(" ");
					this.patch({
						question: {
							callId: payload.callId,
							state: payload.state,
							spoken,
							questions: questions.map((item) => ({
								id: String(item?.id ?? ""),
								question: String(item?.question ?? ""),
								header: typeof item?.header === "string" ? item.header : "",
								multiSelect: item?.multiSelect === true,
								options: Array.isArray(item?.options)
									? item.options.map((option) => ({
											label: String(option?.label ?? ""),
											description: typeof option?.description === "string" ? option.description : "",
										}))
									: [],
							})),
						},
					});

					// 响一声再念：用户可能正在做别的事，直接开口会被当成环境噪声。
					if (this.config.answers?.chime !== false) this.chime("wake");
					// 提示文案按有无权威 state 分开说：
					//   - `continued`：前台窗口已结束，语音能答；
					//   - `open`（含 legacy 模式下的保守值）：界面问题卡还在，
					//     DSH 的 `answer()` 会拒绝语音代答 → 让用户去界面点。
					// 不把话说死成"只能去界面"：timed 模式下 `continued` 是能语音答的。
					this.notice(
						payload.state === "continued" ? "有个问题要确认，您可以直接说答案。" : "有个问题要确认，请在界面上选（我念给您听）。",
						"info",
					);

					// 念问题本身不改状态机 —— 提问与"思考中/播报中"是两条正交的线：
					// agent 可能还在跑（`thinking`），而问题只是它中途要的信息。
					// 复用播报器意味着会打断当前播报，这正是想要的（问题更紧急）。
					this.echoGuard.remember(spoken);
					try {
						await this.speaker.speak(spoken);
					} catch (error) {
						warn("念问题失败", error?.message ?? error);
					}
				}

				/**
				 * 尝试把一段识别文本当成"对当前问题的回答"。
				 *
				 * ## 为什么返回 `true` 就不再走指令路径
				 *
				 * 有未答问题时，用户说的话**几乎一定**是在回答问题 —— 这时把它当
				 * 新指令投给模型，会造成"模型和用户各说各话"（用户以为在答问，
				 * 模型以为来了新任务）。所以只要**匹配上了**就拦下来作答。
				 *
				 * 反过来，**没匹配上就交回指令路径**：用户可能就是在说一件别的事
				 * （"先别管那个，帮我看下 D 盘"）。宁可让这句话变成一条新指令，
				 * 也不能猜一个选项替他答 —— 猜错的代价是替用户做了决定。
				 *
				 * @param text - 识别文本。
				 * @returns 是否已当作回答处理（`true` = 不要再当指令提交）。
				 */
				async tryAnswerQuestion(text) {
					const question = this.snapshot.question;
					if (question === null || question === undefined) {
						this.lastAnswerAttempt = { text, outcome: "no-question" };
						return false;
					}
					const first = question.questions[0];
					if (first === undefined) {
						this.lastAnswerAttempt = { text, outcome: "no-question" };
						return false;
					}
					const matched = matchAnswer(text, first.options, first.multiSelect);
					if (matched.matched !== true) {
						// 没匹配上：不猜。交给上层当普通指令处理。
						this.lastAnswerAttempt = { text, outcome: "no-match" };
						this.notice("没听清您选哪个，再说一次，或到界面上点。", "info");
						return false;
					}

					// 多问题批次：一次只答一个会更稳（模型要的是每个问题各一条答案），
					// 但语音场景下用户通常只面对一个问题。多个问题时**只答第一个**，
					// 其余留给界面 —— 这比瞎猜其余几个安全。
					if (question.questions.length > 1) {
						// 必须凑齐每个问题各一条（DSH 的 `answer()` 会校验条数），
						// 凑不齐时如实退回界面，不硬造答案。
						this.lastAnswerAttempt = { text, outcome: "multi-question" };
						this.notice("这组问题有多个，请到界面上一次答完。", "info");
						return false;
					}
					const batch = { answers: [{ id: first.id, selected: matched.selected, ...(matched.custom === "" ? {} : { custom: matched.custom }) }] };

					// ## 为什么不再预先按 `state` 拒绝
					//
					// 原实现是 `if (state !== "continued") 直接拒绝`。那在**默认配置下
					// 等于永远拒绝** —— 因为 legacy 模式根本进不了投影（见 questions.js
					// 顶部），事件流给出的 `state` 恒为保守值 `open`。
					//
					// 改为**先尝试、再按结果如实回报**：DSH 的 `answer()` 只在 `continued`
					// 里找 callId（`dsh-user-questions/lib/index.js:560`），所以界面还能答时
					// 它会返回 `false` → 我们据此告诉用户"去界面点"。这样既不越权，
					// 又不会把"宿主其实能收"的情况一起挡掉。
					const result = await this.questions.submit(question.callId, batch);
					if (result.ok) {
						this.lastAnswerAttempt = { text, outcome: "submitted", selected: matched.selected };
						log(`已按语音作答（${matched.skip === true ? "跳过" : matched.selected.join("/") || matched.custom}）`);
						this.pushHistory("user", matched.skip === true ? "（跳过这个问题）" : text);
						this.notice("已提交您的回答。", "info");
						return true;
					}
					// `not-answerable` = 问题还挂在界面上（DSH 的护栏：界面能答时我插不进去）。
					// 这不是错误，是预期行为，用 info 而不是 error 播报。
					//
					// ## 为什么"没提交成功"也要返回 `true`（**已消费这句话**）
					//
					// 返回值表达的是"这句话**是不是在回答问题**"，不是"答上了没有"。
					// 匹配上了就说明用户在对那个问题说话 —— 这时若返回 `false`，
					// 上层会把「第一个」当成**新指令**投给模型，正是本函数开头要避免的
					// "模型和用户各说各话"。真实结果由 `lastAnswerAttempt()` 如实记录
					// （真机冒烟就是这么把这两种情况分开断言的）。
					if (result.reason === "not-answerable") {
						this.lastAnswerAttempt = { text, outcome: "not-answerable", selected: matched.selected };
						this.notice("这个问题请在界面上点选（界面还能答时语音不代答）。", "info");
						return true;
					}
					// 其余失败要如实说 —— 用户以为答了、实际没答是最坏的情形。
					this.lastAnswerAttempt = { text, outcome: "failed", reason: result.reason, selected: matched.selected };
					this.notice(`回答没能提交（${result.reason}），请到界面上确认。`, "error");
					return true;
				}

				/** ── 会话事件 ─────────────────────────────────────────────────── */

				/**
				 * turn 开始：确保处于"思考中"（含用户手打触发的 turn）。
				 *
				 * 同时**记下 turn 号**（V2.6 丢弃闸需要它）。宿主事件里带 turn 号
				 * （`session.js` 的 `onTurnStart({ turn })`），这里必须接住 —— 早年
				 * 这个回调把 payload **整个丢掉**（`onTurnStart: () => …`），于是
				 * 控制器根本不知道当前是第几轮，只能靠"最近一次出错"之类的时间戳
				 * 去猜轮次归属。判据要精确（只丢被丢弃那一轮），就必须把号传到这里。
				 *
				 * @param payload - `{ turn }`，可能为空（测试缝 / 老宿主）。
				 */
				handleTurnStart(payload) {
					const turn = payload?.turn;
					if (turn !== null && turn !== undefined) {
						this.currentTurn = turn;
					}
					// ⚠️ 这里**绝不能**清 `discardPending`，也不能删 `discardedTurns` 里的号。
					//
					// 看起来顺手：新一轮开始了、旧的当然过期了。但真机上被丢弃那一轮的
					// `turn/end` 往往**比新一轮的 `turn/start` 稍晚**到达（两人赛跑）。
					// 若在这里就把标记清掉，赛道就是：
					//   用户打断 → 标记丢弃 N → 用户新话提交 → `turn/start` N+1（清标记）
					//   → N 的 `turn/end` 才到（标记没了）→ **把被丢弃的答案念了出来**。
					// 也就是说，"顺手清理"恰好把这道闸拆在它最该生效的那一刻。
					//
					// 标记的唯一合法清除点是 `handleTurnEnd` 判中并消费它（见那里）——
					// 由"被丢弃那一轮真的收尾了"这个事实来清，而不是由"新一轮开始"来猜。
					const status = this.machine.get();
					if (status === STATES.ACTIVE || status === STATES.STANDBY || status === STATES.SLEEPING) {
						this.patch({ answer: "" });
					}
				}

				/**
				 * turn 结束：把回答念出来，或按原因如实收尾。
				 *
				 * 休眠中被唤醒的情形（需求 5）正是走这里：
				 * `machine.send(AGENT_MESSAGE)` 让状态从 `sleeping` 直接进 `speaking`，
				 * 于是先响提示音、再播报，播完回到 `active`（**正在听**）等用户继续。
				 *
				 * ## 播完的落点是「正在听」，不是「待机」（本轮修复）
				 *
				 * `SPEAK_END` 现在迁到 `ACTIVE`：助手说完就直接进入可续话的听写态，
				 * 用户接着说话即可 —— **不必每轮重新喊唤醒词**。收尾交给 `active` 里的
				 * 休眠计时（`sleep.idleTimeoutMs`，默认 60s）：静默满 60 秒才休眠。
				 *
				 * 曾经的落点是 `standby`，而 `standby` **不参与**计时，于是症状是
				 * "每答完一轮都要重新唤醒、同时永远不休眠" —— 两个极端同时出现，
				 * 而且方向相反，光看状态名（`standby` 看起来挺正常）完全看不出问题。
				 *
				 * ## 三种"空 turn"必须分开对待（真机踩坑）
				 *
				 * turn 没有文字有三种成因，对用户的含义完全不同：
				 *
				 * | reason.kind | 真相 | 该怎么说 |
				 * |---|---|---|
				 * | `error` | 这一轮**失败了**（例如模型路由缺失） | 把错误说出来 |
				 * | `blocked` | 这一轮被**闸门拒了**，压根没跑（例如会话在归档集合里） | 说清是"没跑起来" |
				 * | 其它（如 `completed`） | **纯工具轮**：agent 只调了工具、没说话 | 静默收尾即可 |
				 *
				 * 早期只特判了 `error`，`blocked` 掉进"纯工具轮"分支 —— 等于把最严重的
				 * 故障伪装成正常（见下）。现在按 reason 三分流。
				 *
				 * ## 为什么 `blocked` 必须单独说（本项目最坏的一次失败模式）
				 *
				 * 本 profile 注册了 `ArchivedSessionGate`：会话一旦在
				 * `workspaceRegistry.archivedSessionIds` 里，**每一轮** `agent/pre-step`
				 * 都被 reject，`dsh-agent-loop` 于是记成
				 * `turn/end reason={"kind":"blocked"}` 并**不发起任何模型请求**。
				 *
				 * 关键坑在于：`prompt()` 的原始返回是 `{"ok":true,"value":{"accepted":true}}`
				 * —— **提交是成功的**。于是客户端这边"提交成功、状态回弹、界面无报错"，
				 * 看起来一切正常，只是永远没有回答。用户只能猜"是不是我没说清"。
				 *
				 * `blocked` 的具体成因（归档）由宿主半自愈
				 * （`lib/identity.js` 的 `ensureSessionNotArchived`），客户端这一层保证
				 * "万一还是发生了，用户一定看得见"。
				 *
				 * @param payload - `{ text, reason, turn }`。
				 */
				async handleTurnEnd(payload) {
					const text = typeof payload?.text === "string" ? payload.text.trim() : "";
					// 用户已停用语音时不要突然开口 —— 会话仍在订阅，事件照样会到。
					if (this.machine.get() === STATES.OFF) return;

					// ── 丢弃代数闸（V2.6，必须在**任何副作用之前**）────────────────
					//
					// 思考期被打断 = "丢弃该思考"：`cancelTurn()` 叫停了会话，但宿主
					// 那一轮可能照样吐 `turn/end` 回来。若放进下面的主路径，用户会听到
					// **被自己明确丢弃的那个答案**被念出来 —— 界面还写着"已停下，请讲"。
					// 所以这道闸放在最前面：判中就直接返回，一个副作用都不做
					// （不 patch、不播报、不 `echoGuard.remember`、不推进状态机）。
					//
					// 精确匹配靠 `turn` 号（宿主事件自带）；无号时退回一次性布尔。
					// 两者**互斥**：有号走集合（精确），无号才看兜底布尔 —— 不让宽松的
					// 兜底在"有号"的场合也有机会生效，那会误吞下一轮的正常回答。
					// （判据的完整推理见构造函数里 `discardedTurns` 的注释）
					const turnId = payload?.turn;
					const hasTurnId = turnId !== null && turnId !== undefined;
					if (hasTurnId) {
						// 带号事件一到，无号兜底闸就失去意义（它不是给带号事件用的）。
						// 顺手清掉，避免它悬着去误吞后续的无号事件。
						this.discardPending = false;
						if (this.discardedTurns.has(turnId)) {
							this.discardedTurns.delete(turnId);
							log(`丢弃被中断那一轮的回答（turn ${turnId}，${text.length} 字）`);
							return;
						}
					} else if (this.discardPending) {
						this.discardPending = false;
						// 陈旧标记（超期）不认账：那时它多半不属于这一轮了，
						// 认下来会静默吞掉用户当前这句正常的回答。
						if (Date.now() - this.discardPendingAt <= DISCARD_FALLBACK_MS) {
							log(`丢弃被中断那一轮的回答（无 turn 号兜底，${text.length} 字）`);
							return;
						}
						log("丢弃标记已超期，按正常回答处理");
					}

					// 宿主侧根助手可能在本轮通过 delegate_task 直接向专家投递了任务：
					// 若路由开启且轮询尚未启动，立即补起轮询。
					if (this.config.routing?.enabled === true && this.reportTimer === null) {
						this.startReportPolling();
					}
					const reason = payload?.reason;
					const kind = reason !== null && typeof reason === "object" ? String(reason.kind ?? "") : "";
					const isError = kind === "error";
					if (text === "") {
						if (this.machine.get() === STATES.THINKING) {
							if (isError) {
								const detail = String(reason.error?.message ?? reason.error?.code ?? "未知原因");
								// 错误优先走统一错误出口：语音场景下用户不看屏幕，静默失败等于没发生。
								// 注意 fail() 会按状态发 ERROR 事件，这里就不再补 REPLY/SPEAK_END。
								this.fail(new Error(detail));
								return;
							}
							if (kind === "blocked") {
								// 这一轮被闸门拒了（最典型：常驻会话在归档集合里），根本没跑。
								// 见过 `blocked` 就等于见过"提交成功却永远没回答"，必须说出来。
								this.notice(
									"这一轮没跑起来（会话被系统拦下了，通常是常驻会话被归档）。可在界面点开会话确认，或重启 DSH 让插件自动解除归档。",
									"error",
								);
								this.machine.send(EVENTS.REPLY);
								this.machine.send(EVENTS.SPEAK_END);
								return;
							}
							// 纯工具轮（只调工具、没有文本）是正常路径。
							this.notice("这一轮没有可播报的文字。", "info");
							this.machine.send(EVENTS.REPLY);
							this.machine.send(EVENTS.SPEAK_END);
						}
						return;
					}

					const wasSleeping = this.machine.get() === STATES.SLEEPING;
					if (wasSleeping) this.chime("wake");
					this.machine.send(EVENTS.AGENT_MESSAGE);
					this.patch({ answer: text });

					// 记下"我即将说什么"，供回声抑制比对。
					//
					// 放在**播报之前**而不是之后，是为了覆盖被中途打断的情形：用户
					// 打断时播报器被 cancel，那句回答已经念出去一部分，尾音照样会被
					// 录回来；若等播报返回再记，那条记录就永远补不上。窗口只有 30s，
					// 提前一点点记不会误伤用户的新指令。
					this.echoGuard.remember(text);

					const generation = this.generation;
					const result = await this.speaker.speak(text);
					if (generation !== this.generation) return;
					if (result.spoken === false && result.reason === "empty") {
						this.machine.send(EVENTS.SPEAK_END);
						return;
					}
					this.pushHistory("assistant", text);
					this.patch({ partial: "" });
					this.machine.send(EVENTS.SPEAK_END);
				}

				/** ── 用户可调的操作 ───────────────────────────────────────────── */

				/** 让助手主动说一句（界面上的"试听"按钮）。 */
				async say(text) {
					unlockAudio();
					const content = String(text ?? "").trim();
					if (content === "") return;
					if (this.machine.get() === STATES.OFF) {
						// 试听不改变状态机，直接借用播报器。
						await this.speaker.speak(content);
						return;
					}
					this.machine.send(EVENTS.AGENT_MESSAGE);
					// 试听同样要登记：否则"试听"的内容被录回去会被当成用户指令。
					this.echoGuard.remember(content);
					await this.speaker.speak(content);
					this.machine.send(EVENTS.SPEAK_END);
				}

				/**
				 * 打断当前播报（用户主动）。
				 *
				 * 与"助手自然说完"区分开的是**语义**，不是目标状态：
				 *   - **自然说完**（`handleTurnEnd` 播完）→ 发 `SPEAK_END`，落到**正在听**，
				 *     接着说话即可（不必再喊唤醒词）；
				 *   - **用户点击打断** → 发 `WAKE`，同样落到**正在听**。
				 *
				 * 两者现在都进 `ACTIVE`（用户点那个正在说话的球，意思基本是"我要说"），
				 * 且都从 `SPEAKING` 出发 —— 所以都会走那 700ms 回声静默期：
				 * 无论哪种情况，外放余响都已经存在，不能立刻开麦。
				 */
				interrupt() {
					this.speaker.cancel();
					if (this.machine.get() !== STATES.SPEAKING) return;
					// V2.6：手动打断同样留话头，之后说"继续"能接上。
					// 事件用 INTERRUPT 而不是 WAKE，流水里能区分"用户抢话"与"点了唤醒球"。
					this.captureThread("手动打断");
					this.bargeLog.push({ at: Date.now(), from: "manual", text: "手动打断" });
					if (this.bargeLog.length > 12) this.bargeLog.shift();
					this.lastBargeAt = Date.now();
					this.engine.reset?.();
					this.engine.muteFor?.(400);
					this.machine.send(EVENTS.INTERRUPT);
				}

				/** 停止当前 turn（在会话里点"停止"）。 */
				async cancelTurn() {
					this.speaker.cancel();
					await this.session.cancel();
					if (this.machine.get() === STATES.THINKING) this.machine.send(EVENTS.ERROR);
				}

				/**
				 * 标记"当前这一轮被丢弃"，让它的 `turn/end` 不再播报（V2.6）。
				 *
				 * 与 `cancelTurn()` **分开**：`cancelTurn()` 是"停下"这个动作，
				 * 本方法是"这一轮作废"这个事实。手动点"停止"（`cancelTurn` 的其它
				 * 可能调用方）不一定想让回答作废，而**思考期被用户打断**必然要作废
				 * —— 所以只在那里显式调用，不把作废塞进 `cancelTurn` 里连带生效。
				 *
				 * @returns 是否记下了有效的作废标记。
				 */
				discardCurrentTurn() {
					if (this.currentTurn !== null && this.currentTurn !== undefined) {
						this.discardedTurns.add(this.currentTurn);
						// 只留最近几条：正常情形下每条在 `handleTurnEnd` 里被消费即删；
						// 留下的是"始终没等到 `turn/end`"的少数。留个上界，避免长期运行
						// （长会话、连续多次插话）把集合撑大。`Set` 保持插入顺序，
						// 超限就从最老的开始丢 —— 最老的那一条本来也早就超期了。
						while (this.discardedTurns.size > 4) {
							const oldest = this.discardedTurns.values().next().value;
							this.discardedTurns.delete(oldest);
						}
					}
					// 兜底闸**两条路径都要设**：即使有 turn 号，也留一份无号退路 ——
					// 被丢弃那一轮的 `turn/end` 有可能恰好**不带号**（老宿主、或历史
					// 回放形态），那时集合匹配不上，只能靠它。带号且命中集合时优先走
					// 集合（精确）；两者互斥，无号分支只在 `!hasTurnId` 时评估。
					this.discardPending = true;
					this.discardPendingAt = Date.now();
					return this.currentTurn !== null && this.currentTurn !== undefined;
				}

				/**
				 * 记一条历史。
				 * @param role - `user` | `assistant`。
				 * @param text - 文本。
				 */
				pushHistory(role, text) {
					const history = [...this.snapshot.history, { role, text, time: Date.now() }].slice(-HISTORY_LIMIT);
					this.patch({ history });
				}

				/**
				 * 在界面上显示一条短提示。
				 * @param message - 文本。
				 * @param kind - `info` | `warn` | `error`。
				 */
				notice(message, kind = "info") {
					clearTimeout(this.noticeTimer);
					this.patch({ notice: message, noticeKind: kind });
					this.noticeTimer = setTimeout(() => this.patch({ notice: "" }), NOTICE_TTL_MS);
				}

				/**
				 * 统一错误出口：界面提示 + 状态回退。
				 * @param error - 任意错误。
				 */
				fail(error) {
					const message = String(error?.message ?? error);
					warn("语音链路错误", message);
					this.patch({ error: message });
					// 记下调用来源。语音场景里"回答念出来了、同时却报错"这种自相矛盾
					// 的状态必须能一眼定位到是哪条路径调进来的（prompt 被拒 / 错误轮 /
					// 引擎异常），否则只能靠猜。
					this.failLog.push({
						at: Date.now(),
						message: message.slice(0, 200),
						status: this.machine.get(),
						from: (new Error().stack ?? "").split("\n").slice(1, 5).map((line) => line.trim()).join(" <- "),
					});
					if (this.failLog.length > 8) this.failLog.shift();

					if (message === "mic-denied") {
						this.notice("麦克风被拒绝。请在浏览器地址栏允许麦克风后重试。", "error");
						this.machine.send(EVENTS.STOP);
						this.patch({ powered: false });
						return;
					}
					if (message === "prompt-rejected") {
						this.notice("指令没能送进会话，请稍后重试。", "error");
						this.machine.send(EVENTS.ERROR);
						return;
					}
					if (message === "asr-unreachable") {
						// 浏览器识别（Chrome/Edge 的 Web Speech）把音频送到**境外云端**
						// 做识别。受限网络下这条永远不通 —— 实测 `www.google.com` 超时。
						// 界面上原样抛 `speech-network` 等于没说：用户既不知道是网络，
						// 也不知道下一步能做什么。这里翻译成能照着做的话，并**主动**
						// 尝试换一条能用的路（若配置里有）。
						// 标的是**浏览器识别这个族**，而不是 `snapshot.engine`。
						//
						// 为什么不按当前引擎标：`asr-unreachable` 这个错误码**只可能**来自
						// `WebSpeechEngine`（`engines/webspeech.js` 独家抛出），来源是确定的；
						// 而 `snapshot.engine` 在启动早期可能是 `none`（还没定下来），
						// 拿它去标会把 "none" 记进死名单、真正该禁的 webspeech 反而漏掉。
						// 又因为 `engineFamily()` 会把 `webspeech-fallback` 归到
						// `webspeech`，标一次就覆盖了降级态。
						this.markEngineDead("webspeech");
						const switched = this.tryFallbackFromDeadEngine();
						this.notice(
							switched
								? `浏览器识别连不上识别服务（它依赖境外云端）。已自动改用「${this.engineLabel(this.snapshot.engine)}」。`
								: "浏览器识别连不上识别服务（它依赖境外云端）。请在设置里改用内置本地识别或上游 ASR 端点。",
							"error",
						);
						return;
					}
					this.notice(`语音出错：${message}`, "error");
					const status = this.machine.get();
					if (status === STATES.THINKING) this.machine.send(EVENTS.ERROR);
				}

				/** 引擎名 → 中文标签（与界面面板同一套词）。 */
				engineLabel(name) {
					return (
						{
							webspeech: "浏览器识别",
							"webspeech-fallback": "浏览器识别（已降级）",
							http: "上游转写",
							"http-fallback": "上游转写（已降级）",
							ears: "内置本地 Whisper",
							sensevoice: "内置本地 SenseVoice",
							none: "无可用引擎",
						}[name] ?? name
					);
				}

				/**
				 * 引擎的**族名**：`webspeech-fallback` 与 `webspeech` 是同一个引擎的
				 * 两种标注（有没有降级），底层能力完全一样。
				 *
				 * 为什么必须归一：判断"这条路是不是已经确认不通"时若按字面比，
				 * 只把 `webspeech` 记进死名单、当前引擎却是 `webspeech-fallback` 时
				 * 就认不出，回退时又会把死引擎选回来。
				 * @param name - 引擎名。
				 * @returns 族名。
				 */
				engineFamily(name) {
					return String(name).replace(/-fallback$/, "");
				}

				/** 记下"这个引擎在这台机器上不可用"，供回退时跳过（按族归一）。 */
				markEngineDead(name) {
					this.deadEngines.add(this.engineFamily(name));
				}

				/**
				 * 从"已确认不可用"的引擎换到一条可用的路。
				 *
				 * 为什么需要它：`detectEars()` 在探测失败时会回退到
				 * `webSpeechAvailable() ? "webspeech" : ...` —— 只看**浏览器有没有这个 API**，
				 * 不看它**能不能真的工作**。于是受限网络下会出现"从 ears 退回 webspeech、
				 * 而 webspeech 恰好就是那个连不上服务的" —— 回退到一个已知坏掉的引擎，
				 * 用户再说话又是同一条报错。
				 *
				 * 候选按可靠性排序：dsh-ears（多后端，确认可用才选）→ 上游 HTTP → 其余。
				 * @returns 是否真的换了。
				 */
				tryFallbackFromDeadEngine() {
					if (!this.deadEngines.has(this.engineFamily(this.snapshot.engine))) return false;
					// `ears` 的可否用是异步探测出来的，这里只能信 `earsAvailable` 这个结论；
					// 贸然切过去会与 `detectEars()` 的失败回退形成来回横跳。
					if (this.earsAvailable && !this.deadEngines.has("ears")) {
						this.swapEngine("ears");
						return true;
					}
					if (this.speechAvailable && !this.deadEngines.has("sensevoice")) {
						this.swapEngine("sensevoice");
						return true;
					}
					for (const name of ["http", "http-fallback", "webspeech", "webspeech-fallback"]) {
						if (this.deadEngines.has(this.engineFamily(name))) continue;
						if (!this.engineUsable(name)) continue;
						this.swapEngine(name);
						return true;
					}
					return false;
				}

				/**
				 * 某个引擎"看起来能用吗"（纯本地判据，不打网络）。
				 * @param name - 引擎名。
				 * @returns 是否可用作回退目标。
				 */
				engineUsable(name) {
					if (this.deadEngines.has(this.engineFamily(name))) return false;
					if (name === "webspeech" || name === "webspeech-fallback") return webSpeechAvailable();
					if (name === "http" || name === "http-fallback") return this.config.asr.httpReady && httpAsrAvailable();
					if (name === "ears") return this.earsAvailable === true;
					if (name === "sensevoice") return this.speechAvailable === true;
					return false;
				}

				/** 释放所有资源。 */
				dispose() {
					this.disposed = true;
					this.stopReportPolling();
					clearTimeout(this.idleTimer);
					clearTimeout(this.noticeTimer);
					clearTimeout(this.echoTimer);
					// V2.4.8：工单计时器必须一起清掉。漏掉它有两个后果 ——
					// ① node 里跑回归时进程**不退出**（未清理的 `setTimeout` 会一直挂住
					// 事件循环，`node --test` 只能靠超时杀进程，输出还可能被缓冲吞掉）；
					// ② 浏览器里 dispose 之后计时器仍会醒来跑一次 `expireWorkOrder`，
					// 对着一个已经释放的控制器读状态、发通知。
					clearTimeout(this.orderTimer);
					this.orderTimer = null;
					// V2.5：结果确认的窗口计时器同理，而且窗口长达 10 分钟 ——
					// 漏清的后果比工单那一个更重：`node --test` 跑客户端回归时，
					// 每个用真 `VoiceController` 的用例都会留下一个十分钟后才醒的
					// 定时器，`node --test` 的进程退出**永远等不到**（表现为整轮
					// 回归卡死到超时，输出还被缓冲吞掉，看起来像"测试跑了但没结果"）。
					clearTimeout(this.taskConfirmTimer);
					this.taskConfirmTimer = null;
					this.pendingTaskConfirm = null;
					// 需求变更：追加挂起的计时器同理。**每个新增定时器都必须在这里清掉**
					// ——漏一个的后果是 `node --test` 的进程永远不退出（本轮回归卡死到
					// 超时，输出还被缓冲吞掉，看起来像"测试跑了但没结果"）。这是踩过的坑。
					clearTimeout(this.appendTimer);
					this.appendTimer = null;
					this.pendingAppend = null;
					this.turnGate.dispose();
					this.engine.stop();
					this.speaker.cancel();
					// 先释放问答桥再释放会话：桥持有会话投影的订阅，反过来会留下
					// 一个指向已释放 binding 的回调（下次变更时在里面读空值）。
					this.questions.dispose();
					this.session.dispose();
					this.listeners.clear();
				}
			}

			__exports({ VoiceController });
		});

		__def("core/echo.js", (__exports, __req) => {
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
			const { ECHO_WINDOW_MS } = __req("core/constants.js");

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
			function toPhoneticTokens(norm) {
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
			function phoneticEchoRatio(probe, candidate) {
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
			function normalizeForEcho(text) {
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
			function longestCommonSubstringLen(a, b) {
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
			function positionalMatchRatio(probe, candidate) {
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
			function stripMixedEcho(transcript, spoken, options = {}) {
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
			function detectEcho(transcript, spoken, options = {}) {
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
			class EchoGuard {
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

			__exports({ toPhoneticTokens, phoneticEchoRatio, normalizeForEcho, longestCommonSubstringLen, positionalMatchRatio, stripMixedEcho, detectEcho, EchoGuard });
		});

		__def("core/engines/ears.js", (__exports, __req) => {
			/**
			 * 复用 `dsh-ears` 的转写能力（可选，检测到才启用）。
			 *
			 * ## 为什么要接它
			 *
			 * `dsh-ears` 是 DSH 生态里已有的语音输入插件，已经实现了 8 个识别后端：
			 * 浏览器 Web Speech、本地 Whisper（whisper.cpp 原生）、Groq、Deepgram、
			 * 阿里云百炼、腾讯云、小米 MiMo、硅基流动、火山引擎，以及自定义
			 * OpenAI 兼容端点。它把这些封装成一个 typert 远程方法：
			 *
			 *     dshEars.transcribe(audioBase64, mimeType) → { text }
			 *
			 * 本插件要的是**唤醒、会话、播报、休眠**这四件编排能力，
			 * 识别后端不该重写一遍。所以只要 `dshEars` 命名空间在场，就优先用它 ——
			 * 用户在 dsh-ears 设置页里选的后端、下的 Whisper 模型、填的 key 全都直接生效。
			 *
			 * ## 契约的不确定性怎么处理
			 *
			 * typert 的远程返回值在版本间有三种常见形态（裸值 / `{ text }` /
			 * `{ ok, value }`）。这里统一 `unwrap()` 一次，避免上游小改就让本插件崩。
			 * 同理，命名空间既可能挂在 `ctx.remote` 也可能要 `ctx.get('remote')` 取，
			 * 两条都试。
			 *
			 * ## 探测必须"便宜且可失败"
			 *
			 * 探测走 `listAsrBackends()`（纯本地读设置，不打网络）。失败一律视为
			 * "没装 dsh-ears"，静默降级到浏览器识别 —— 一个可选依赖不该让主链路报错。
			 *
			 * ## ⚠️ 音频格式：本地 Whisper 只吃 WAV
			 *
			 * 这是接 dsh-ears 时**最容易翻车、且报错完全指不到点**的一处。
			 *
			 * `dsh-ears` 宿主侧对本地 Whisper 有一道硬校验（`assertPcm16Wav`）：
			 * 只接受 **16 kHz 单声道 PCM16 WAV**，其它一律 `asrAudioInvalid`。
			 * 而浏览器 `MediaRecorder` 产出的是 **webm/opus**（压缩容器）。
			 *
			 * `dsh-ears` **自己的**录音按钮会在发送前归一化
			 * （`prepareRecordedAudioForBackend` → `normalizeRecordedAudioForLocalWhisper`），
			 * 但远程方法 `transcribe()` 收到什么就送什么 —— **归一化的责任在调用方**。
			 * 本插件正是调用方，所以必须自己补上，否则用户会看到：
			 *
			 * > 模型下好了、运行时也正常、设置里选了「本地 Whisper」，
			 * > 一说话却报"音频无效"。
			 *
			 * 需要 WAV 的后端不止本地 Whisper。这里**照抄 `dsh-ears` 自己的判定**，
			 * 保证"它自己的录音按钮能用"⇔"我们发出去的也能用"。
			 */
			const { blobToPcm16Wav } = __req("core/audio/wav.js");
			const { asrStatus, asrTranscribeWav, warn } = __req("core/runtime.js");

			/**
			 * 取 dsh-ears 的远程命名空间。
			 *
			 * ## ⚠️ 必须用**带点号的完整注册名**去问，不能嵌套取
			 *
			 * 这是本项目踩过两次的同一个坑（第一次在 `remote.userQuestions`）：
			 *
			 *   - `ctx.remote.dshEars` 这种**嵌套属性**访问会被 cordis 的代理拦下，
			 *     未在插件 `inject` 里声明过就抛
			 *     `cannot get property "remote.dshEars" without inject`；
			 *   - **不能**把它加进 `inject` —— `inject` 是"必须就绪才启动"，
			 *     精简 profile 没装 dsh-ears 时整只语音球会**永不激活**
			 *     （连降级都做不到）。而它本来就是可选依赖。
			 *
			 * 正解是 cordis 给的免 inject 读取口：**传服务全名**（`remote.dshEars`
			 * 是注册名，不是"取 remote 再取 dshEars"）。
			 *
			 * `dsh-ears` 自己的客户端也是这么接的：`ctx.inject(["remote.dshEars"], …)`。
			 *
			 * ## 为什么保留多条候选
			 *
			 * 不同版本/不同装配路径下，命名空间可能挂在 `remote.dshEars`、
			 * 也可能就是一个 `dshEars` 顶层服务；而 `ctx.remote.dshEars` 在
			 * **已声明 inject 的宿主**里仍然可用（本项目的单测就是这么造的）。
			 * 逐条试、取第一个能用的，比赌唯一形态稳。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns 命名空间对象，或 `null`。
			 */
			function earsNamespace(ctx) {
				for (const candidate of earsCandidates(ctx)) {
					const namespace = candidate?.value;
					if (namespace && typeof namespace.transcribe === "function") return namespace;
				}
				return null;
			}

			/**
			 * 按优先级列出所有可能的 dsh-ears 命名空间（**不筛** `transcribe`）。
			 *
			 * 单独抽出来是为了让排障能看清"到底哪条路通、取到的是什么形状" ——
			 * 只返回 `transcribe` 有没有，遇到形态不符时完全看不出差在哪。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns `{ from, value }` 列表（`value` 可能是 `undefined`）。
			 */
			function earsCandidates(ctx) {
				const probe = (name, read) => {
					try {
						return { from: name, value: read() };
					} catch (error) {
						// 代理属性取值可能同步抛（inject 未声明），这本身就是证据。
						return { from: name, value: undefined, error: String(error?.message ?? error) };
					}
				};
				return [
					// ① 正解：带点号的完整注册名（免 inject）。
					probe("ctx.get(remote.dshEars)", () => ctx?.get?.("remote.dshEars")),
					probe("ctx.reflect.get(remote.dshEars)", () => ctx?.reflect?.get?.("remote.dshEars")),
					// ② 有些装配把它直接注册成 `dshEars`。
					probe("ctx.get(dshEars)", () => ctx?.get?.("dshEars")),
					// ③ 取到 remote 目录再取属性（宿主已声明 inject 时可用）。
					probe("ctx.remote.dshEars", () => ctx?.remote?.dshEars),
					probe("ctx.get(remote).dshEars", () => ctx?.get?.("remote")?.dshEars),
					// ④ 兜底：换一个取口再试（不同 cordis 版本上 `get` 可能挂在不同位置）。
					probe("ctx.registry.get(remote.dshEars)", () => ctx?.registry?.get?.("remote.dshEars")),
					probe("ctx.root.get(remote.dshEars)", () => ctx?.root?.get?.("remote.dshEars")),
				];
			}

			/**
			 * 这个 ctx 到底长什么样（纯排障）。
			 *
			 * 为什么需要：`ctx.get("remote.dshEars")` 返回 `undefined` 有两种完全不同的
			 * 原因 —— ①压根没有 `get` 这个方法；②有 `get`，但服务还没注册上来
			 * （**时序竞争**）。两者都是 `undefined`，光看结果分不出来。
			 * 把"有没有这几个口"摊开，才能一眼区分。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns 能力清单。
			 */
			function earsContextShape(ctx) {
				const shape = {};
				const flag = (name, read) => {
					try {
						shape[name] = read();
					} catch (error) {
						shape[name] = `error: ${String(error?.message ?? error)}`;
					}
				};
				flag("hasGet", () => typeof ctx?.get === "function");
				flag("hasReflectGet", () => typeof ctx?.reflect?.get === "function");
				flag("hasInject", () => typeof ctx?.inject === "function");
				flag("hasEffect", () => typeof ctx?.effect === "function");
				// 这个 ctx 上已经注册了哪些服务 —— 只看**有没有 ears 相关的名字**，
				// 不要把整张表打出来（真机上表里塞的是 loader 源码，巨大且无用）。
				flag("serviceNames", () => {
					const names = [];
					const bag = ctx?.registry?.store ?? ctx?.registry;
					try {
						if (bag && typeof bag.keys === "function") for (const key of bag.keys()) names.push(String(key));
						else if (bag && typeof bag === "object") for (const key of Object.keys(bag)) names.push(key);
					} catch {
						return "(取不到注册表)";
					}
					if (names.length === 0) return "(取不到注册表)";
					// 只留短名（服务名），长的是被打包器压进来的函数源码。
					const short = names.filter((name) => name.length <= 40);
					return { total: names.length, short: short.slice(0, 60), earsLike: short.filter((name) => /ears|remote/i.test(name)) };
				});
				return shape;
			}

			/**
			 * 列出这个 ctx 上**实际存在**的服务名（纯排障用）。
			 *
			 * 为什么需要它：命名空间取不到时，"注册名到底是什么"是唯一能定死方向的
			 * 事实，而这个事实在真机上**只能实探**（不能靠类型声明猜）。
			 * 本项目反复栽在"状态快照查不出方向"上 —— 于是把注册表摊开。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns `{ holders, keys }`：能列出名字的容器，及其中的服务名。
			 */
			function earsServiceNames(ctx) {
				const holders = [];
				const collect = (label, value) => {
					if (value === null || value === undefined || typeof value !== "object") return;
					for (const prop of ["registry", "services", "store", "root", "scope"]) {
						try {
							const bag = value[prop];
							if (bag === null || bag === undefined) continue;
							// Map 形态。
							if (typeof bag.keys === "function" && typeof bag.get === "function") {
								const keys = [...bag.keys()].map(String);
								if (keys.length > 0) holders.push({ label: `${label}.${prop}`, keys });
								continue;
							}
							// 朴素对象形态（只取自有键，避免把原型链上的东西当服务）。
							const keys = Object.keys(bag);
							if (keys.length > 0) holders.push({ label: `${label}.${prop}`, keys });
						} catch (error) {
							holders.push({ label: `${label}.${prop}`, error: String(error?.message ?? error) });
						}
					}
				};
				collect("ctx", ctx);
				// cordis 的 ctx 常常是代理，真实内容在符号/内部字段上，尽力而为。
				try {
					for (const symbol of Object.getOwnPropertySymbols(ctx ?? {})) {
						collect(`ctx[${String(symbol)}]`, ctx[symbol]);
					}
				} catch {
					// 取不到就算了。
				}
				return holders;
			}

			/**
			 * 剥掉 typert 的远程信封。
			 *
			 * @param value - 远程返回值。
			 * @returns 业务值。
			 * @throws 远程返回 `ok:false` 时抛错（带上游 message）。
			 */
			function unwrap(value) {
				if (value !== null && typeof value === "object" && "ok" in value) {
					if (value.ok === false) {
						const failure = value.error ?? {};
						throw new Error(String(failure.message ?? failure.code ?? "remote-failed"));
					}
					return value.value;
				}
				return value;
			}

			/**
			 * 把 Blob 编成 base64（不走 btoa，避免大数组爆栈）。
			 * @param blob - 音频。
			 * @returns 纯 base64（不含 data URI 前缀）。
			 */
			function blobToBase64(blob) {
				return new Promise((resolve, reject) => {
					const reader = new FileReader();
					reader.onerror = () => reject(new Error("audio-read-failed"));
					reader.onload = () => {
						const result = String(reader.result ?? "");
						const comma = result.indexOf(",");
						resolve(comma >= 0 ? result.slice(comma + 1) : result);
					};
					reader.readAsDataURL(blob);
				});
			}

			/**
			 * 判定某个后端是否需要**浏览器归一化后的 PCM16 WAV**。
			 *
			 * 逐字对应 `dsh-ears` 客户端的 `prepareRecordedAudioForBackend`：
			 *   - `local-whisper` → 一定要 WAV；
			 *   - `cloud-openai` 且 provider 是 tencent / mimo / volcengine → 要 WAV
			 *     （这三家走"录音文件识别"接口，收 WAV）；
			 *   - 其它（groq、deepgram、bailian、siliconflow、custom 等）→ 保持原容器。
			 *
			 * 为什么**不能一律转 WAV**：WAV 未压缩，15s 片段约 480KB（base64 后 640KB），
			 * 而 webm/opus 只有几十 KB。按需转换既省流量也省云端的钱。
			 *
			 * @param settings - `dshEars.getSettings()` 返回的 `settings` 对象。
			 * @returns 是否需要 WAV。
			 */
			function needsWavForEars(settings) {
				const backend = String(settings?.asrBackend ?? "");
				if (backend === "local-whisper") return true;
				if (backend !== "cloud-openai") return false;
				const provider = String(settings?.cloudAsrProvider ?? "");
				return provider === "tencent" || provider === "mimo" || provider === "volcengine";
			}

			/**
			 * 读 dsh-ears 当前设置，推出"要不要转 WAV"。
			 *
			 * 读不到设置时返回 `false`（保持原容器）—— 这是**保守**选择：
			 * 现有能用的云端配置不受影响；真要是本地 Whisper 读不到设置，
			 * 那 `transcribe` 本身也会失败，不差这一层。
			 *
			 * @param namespace - dsh-ears 命名空间。
			 * @returns 是否需要 WAV。
			 */
			async function resolveNeedsWav(namespace) {
				if (typeof namespace.getSettings !== "function") return false;
				try {
					const view = unwrap(await namespace.getSettings());
					return needsWavForEars(view?.settings);
				} catch (error) {
					warn("读取 dsh-ears 设置失败，按原容器发送音频", error?.message ?? error);
					return false;
				}
			}

			/**
			 * 探测 dsh-ears 是否可用。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns `{ available, backends, needsWav, paths }`；不可用时 `backends` 为空数组。
			 */
			async function probeEars(ctx) {
				// 顺带把"哪条取法通了"记下来：形态不符时只看 `available:false`
				// 完全看不出差在哪（本项目反复踩"状态快照查不出方向"）。
				const paths = earsCandidates(ctx).map(({ from, value, error }) => ({
					from,
					hit: value !== undefined && value !== null,
					hasTranscribe: typeof value?.transcribe === "function",
					...(error === undefined ? {} : { error }),
				}));
				const shape = earsContextShape(ctx);

				// V2.1：先问本插件自己的内置 Whisper（项目自有模型 + vendored native）。
				// 它通就完全不碰 remote.dshEars —— 没装 dsh-ears 也能离线识别。
				try {
					const status = await asrStatus();
					if (status?.whisper?.available === true) {
						return {
							available: true,
							backends: [{ id: "local-whisper", label: `Whisper ${status.whisper.model}`, ready: true }],
							needsWav: true,
							paths: [{ from: "local-asr-api", hit: true, model: status.whisper.model }],
							shape,
							via: "local",
						};
					}
					paths.unshift({ from: "local-asr-api", hit: false, reason: status?.whisper?.reason ?? "unknown" });
				} catch (error) {
					paths.unshift({ from: "local-asr-api", hit: false, reason: String(error?.message ?? error) });
				}

				const namespace = earsNamespace(ctx);
				if (namespace === null) return { available: false, backends: [], needsWav: false, paths, shape, via: "remote" };
				try {
					// 顺带把"要不要转 WAV"问出来：探测本来就只跑一次，
					// 让每次录音都去远程问一遍设置纯属浪费。
					const needsWav = await resolveNeedsWav(namespace);
					if (typeof namespace.listAsrBackends !== "function") {
						// 没有 list 方法但能 transcribe：仍认为可用（版本差异）。
						return { available: true, backends: [], needsWav, paths, shape, via: "remote" };
					}
					const backends = unwrap(await namespace.listAsrBackends());
					const list = Array.isArray(backends) ? backends : [];
					// 只要列表里存在「就绪」的后端就算可用；字段名跨版本可能是 ready / available。
					const ready = list.filter((item) => item?.ready === true || item?.available === true);
					return { available: list.length === 0 ? true : ready.length > 0, backends: list, needsWav, paths, shape, via: "remote" };
				} catch (error) {
					warn("dsh-ears 探测失败，改用浏览器识别", error?.message ?? error);
					return { available: false, backends: [], needsWav: false, paths, shape, via: "remote" };
				}
			}

			/**
			 * 构造一个走 dsh-ears 的 `recognize` 函数。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @param options - `{ needsWav?, via? }`：`via:'local'` 走本项目内置 Whisper；
			 *   `needsWav` 返回"当前后端是否要 WAV"（用户可能中途换后端）。
			 *   `via` 可以是值，也可以是**返回值的函数** —— 探测异步、构造引擎时
			 *   `earsVia` 还没初始化，快照成 undefined→remote 会卡在 remote 分支。
			 * @returns `(blob, language) => Promise<string>`。
			 */
			function makeEarsRecognizer(ctx, options = {}) {
				const shouldConvert = options.needsWav ?? (() => false);
				const resolveVia = () =>
					typeof options.via === "function" ? options.via() : options.via === "local" ? "local" : "remote";
				return async (blob) => {
					const via = resolveVia();
					// V2.1 内置链：Whisper 只吃 16k 单声道 PCM16 WAV，必须归一化。
					if (via === "local") {
						let normalized;
						try {
							normalized = await blobToPcm16Wav(blob);
						} catch (error) {
							throw new Error(`asr-audio-format: ${error?.message ?? error}`);
						}
						const result = await asrTranscribeWav("whisper", normalized.bytes, "zh");
						if (typeof result?.text === "string") return result.text;
						return "";
					}
					const namespace = earsNamespace(ctx);
					if (namespace === null) throw new Error("ears-unavailable");

					// 需要 WAV 时先归一化。失败要**报清楚**是格式这一步出的问题 ——
					// 直接把 webm 发过去只会换来一句没有指向性的 asrAudioInvalid。
					let payload = blob;
					if (shouldConvert()) {
						try {
							payload = (await blobToPcm16Wav(blob)).blob;
						} catch (error) {
							throw new Error(`asr-audio-format: ${error?.message ?? error}`);
						}
					}

					const audioBase64 = await blobToBase64(payload);
					const mimeType = payload.type === "" ? "audio/webm" : payload.type;
					const result = unwrap(await namespace.transcribe(audioBase64, mimeType));
					if (typeof result === "string") return result;
					if (result !== null && typeof result === "object" && typeof result.text === "string") return result.text;
					return "";
				};
			}

			__exports({ earsNamespace, earsCandidates, earsContextShape, earsServiceNames, needsWavForEars, probeEars, makeEarsRecognizer });
		});

		__def("core/engines/http.js", (__exports, __req) => {
			/**
			 * 引擎 B：本机 VAD 分段 + 外部转写。
			 *
			 * 「外部」有两种接法，共用同一套采集与分段逻辑：
			 *   - `recognize` 默认走本插件的 `/api/asr`（自带 OpenAI 兼容代理）；
			 *   - 传入其他 `recognize` 即可接 **dsh-ears 的远程 `transcribe`**
			 *     （见 `engines/ears.js`）—— 这样本插件不必自己实现 8 个 ASR 后端。
			 *
			 * ## 为什么不是"一直录、一直传"
			 *
			 * 那样既费流量又费钱（按秒计费的端点会哭），而且把静音片段传上去还会
			 * 拉高幻觉率 —— Whisper 一类模型在长静音上极爱编出"谢谢观看"。
			 *
			 * 所以先在本地做**语音活动检测（VAD）**，只把真正有人说话的片段切出来上传。
			 *
			 * ## 为什么用 MediaRecorder 而不是自己编码 WAV
			 *
			 * MediaRecorder 直接产出 webm/opus（或浏览器支持的任意容器），
			 * OpenAI 兼容端点普遍接受；自己把 Float32 转 WAV 要多写 40 行、多一次
			 * 内存拷贝，还容易在采样率上翻车。交给浏览器更稳。
			 *
			 * ## VAD 的判据
			 *
			 * 用 RMS 能量 + **自适应噪声地板**：环境噪声在 0.002–0.02 之间浮动，
			 * 写死阈值必然在某些房间失效。做法是维护一个滚动最小值作为地板，
			 * 起音阈值取 `max(绝对下限, 地板 × 2.5)`。
			 * 起音要连续 3 帧（150ms）确认，收音要连续 14 帧（700ms）静音才收尾 ——
			 * 前者防咳嗽/敲键盘误触发，后者防句中换气被切断。
			 *
			 * ## 能量门为什么不够：出站「语音有效性」闸（V2.4.6）
			 *
			 * 风扇/空调/假麦克风正弦波是**恒定能量**：它稳定高于起音阈值，而噪声
			 * 地板只在「安静帧」更新（上升系数 0.0005，时间常数约 100 秒）。于是段
			 * 起得来、又因为 `rms > 0.7 × threshold` 永远不收尾，只能等
			 * `maxSegmentMs`（15s）强切，把一段纯噪声送去识别。SenseVoice / Whisper
			 * 一类模型在静音与稳态噪声上会**幻觉出文本**（实测纯静音→「没。」、
			 * 440Hz 正弦→「我。」、白噪声→「嗯。」），表现就是「没人说话也一直转录」。
			 *
			 * 所以除 `minBlobBytes` 外再加一道闸，段内必须同时满足：
			 *   ① 至少 2 帧能量明显高于起音阈值（`speechFrames`）；
			 *   ② 段内 RMS 动态范围 ≥ 1.6（有人声的音节起伏，而非恒定背景音）。
			 * 不满足就丢弃并上报 `dropped: true, reason: "no-speech"`，**不发起识别
			 * 请求**。真语音段必然带尾部静音/音节间隙，动态范围远大于此；唤醒词
			 * 「壹号」两个音节也稳过。这道闸不改任何 VAD 档位参数，V2.4.2~V2.4.4
			 * 的唤醒修复不受影响；直接注入 blob 的自检/单测不带 VAD 统计，维持原行为。
			 */
			const { UTTERANCE_SETTLE_MS } = __req("core/constants.js");
			const { audioToPcm16Wav } = __req("core/audio/wav.js");
			const { transcribe, warn } = __req("core/runtime.js");

			/** 绝对能量下限（经验值：安静房间底噪约 0.002–0.006）。 */
			const RMS_FLOOR = 0.008;

			/** 段内 RMS 动态范围下限：低于它判定为恒定背景音（风扇/正弦波/白噪声）。 */
			const MIN_SEGMENT_DYNAMIC_RANGE = 1.6;
			/** 段内至少要有这么多帧「明显高于起音阈值」才算真有人声。 */
			const MIN_SPEECH_FRAMES = 2;
			/** 动态范围计算时的下限，避免除零。 */
			const RMS_EPSILON = 1e-6;

			/** VAD 参数分两档（V2.4.2）。 */
			const VAD_PROFILE = {
				normal: { onset: 3, hangover: 14, minBlobBytes: 2000 },
				wake: { onset: 1, hangover: 6, minBlobBytes: 600 },
			};

			/** VAD 采样间隔（毫秒）。 */
			const TICK_MS = 50;
			/** 起音前预录环形缓冲时长（毫秒）：保住「壹号」/指令首字的声母，不切半个字。 */
			const PRE_ROLL_MS = 400;
			/** 播报/思考期（bargeMode）防环境音误打断与 TTS 回声霸占段长的声学门限与分段上限。 */
			const BARGE_RMS_FLOOR = 0.024;
			const BARGE_NOISE_MULTIPLIER = 3.8;
			const BARGE_ONSET_FRAMES = 4;
			const BARGE_HANGOVER_FRAMES = 7;
			const BARGE_MAX_SEGMENT_MS = 2800;
			const BARGE_MIN_SPEECH_FRAMES = 3;
			const BARGE_MIN_DYNAMIC_RANGE = 1.65;
			/** 直采 PCM 常规档收尾帧数（600ms，兼顾响应速度与句中自然换气不被截成半句）。 */
			const PCM_NORMAL_HANGOVER_FRAMES = 12;
			/** 播报期段内提前探针（不中断录音，提前判真插话以秒停 TTS）的间隔与最少强人声帧数。 */
			const BARGE_PEEK_MS = 750;
			const BARGE_REPEEK_MS = 1000;
			const BARGE_PEEK_MIN_SPEECH_FRAMES = 4;
			/** 最大排队转写段数，防止异常连续噪声无限堆积。 */
			const MAX_PENDING_SEGMENTS = 4;

			/** 探测本引擎的前置条件。 */
			function isAvailable() {
				return (
					typeof globalThis.navigator?.mediaDevices?.getUserMedia === "function" &&
					(typeof globalThis.MediaRecorder === "function" ||
						typeof (globalThis.AudioContext ?? globalThis.webkitAudioContext) === "function")
				);
			}

			/** 合并多个 Float32Array 片段。 */
			function mergeFloat32Chunks(chunks) {
				let total = 0;
				for (const c of chunks) total += c.length;
				const merged = new Float32Array(total);
				let offset = 0;
				for (const c of chunks) {
					merged.set(c, offset);
					offset += c.length;
				}
				return merged;
			}

			/** 基于 VAD 分段 + 外部转写的引擎。 */
			class HttpAsrEngine {
				/**
				 * @param options - `{ language, maxSegmentMs, recognize?, onPartial, onFinal, onBargeCheck?, onError, onClose }`.
				 *   `recognize(blob, language) => Promise<string>`；缺省走本插件 `/api/asr`。
				 */
				constructor(options) {
					this.options = options;
					this.recognize = options.recognize ?? ((blob, language) => transcribe(blob, language).then((r) => r?.text ?? ""));
					this.wanted = false;
					this.stream = null;
					this.context = null;
					this.analyser = null;
					this.processor = null;
					this.muteGain = null;
					this.buffer = null;
					this.timer = null;
					this.recorder = null;
					this.chunks = [];
					this.pcmMode = false;
					this.pcmChunks = [];
					this.preRollChunks = [];
					this.preRollSamples = 0;
					this.preRollCapacity = 6400;
					this.accEnergy = 0;
					this.accSamples = 0;
					this.segmentStart = 0;
					this.loudFrames = 0;
					this.quietFrames = 0;
					this.inSpeech = false;
					this.busy = false;
					this.pendingCount = 0;
					this.recognizeChain = Promise.resolve();
					this.epoch = 0;
					this.noiseFloor = RMS_FLOOR / 2;
					this.bargeMode = false;
					this.lastBargePeekAt = 0;
					this.lastSegmentEndedAt = 0;
					this.mutedUntil = 0;
					this.softMuted = false;
					this.aec = options.aec ?? null;
					/** 当前段的 RMS 能量统计（V2.4.6 出站闸用）。 */
					this.segStats = { max: 0, min: Infinity, speechFrames: 0 };
					this.profile = VAD_PROFILE.normal;
				}

				/**
				 * 切换 VAD 档位。切换时若正处于一段录音中，只改后续判定的阈值
				 * （不打断当前段）—— 唤醒词常常正好跨过状态切换那一瞬。
				 * @param enabled - true = 唤醒监听短档。
				 */
				setWakeMode(enabled) {
					this.profile = enabled === true ? VAD_PROFILE.wake : VAD_PROFILE.normal;
				}

				/**
				 * 切换播报期插话档：冻结底噪上漂、缩短分段上限，并启用段内提前探针。
				 * @param enabled - true = 助手正在播报。
				 */
				setBargeMode(enabled) {
					this.bargeMode = enabled === true;
					if (!this.bargeMode) this.lastBargePeekAt = 0;
				}

				/**
				 * 播报自然结束后静默丢弃一段余响（不进预录、不触发 VAD），从物理上切断回声入口。
				 * 硬封顶 3000ms，绝不允许异常长静音把麦克风锁死。
				 * @param ms - 静默时长（毫秒）。
				 */
				muteFor(ms) {
					const duration = Number.isFinite(ms) && ms > 0 ? Math.min(ms, 3000) : 0;
					if (duration <= 0) {
						this.mutedUntil = 0;
						return;
					}
					this.mutedUntil = Math.max(this.mutedUntil, Date.now() + duration);
				}

				/** 显式软静音开关（供不可打断的短确认问句使用，状态迁移或 reset 时自动解除）。 */
				setSoftMuted(muted) {
					this.softMuted = muted === true;
					if (!this.softMuted) this.mutedUntil = 0;
				}

				/** 仅清空起音前预录缓冲（播报自然结束时避免尾音残留，不打断已开始的人声段）。 */
				clearPreRoll() {
					this.preRollChunks = [];
					this.preRollSamples = 0;
					this.accEnergy = 0;
					this.accSamples = 0;
				}

				/**
				 * 清空残留缓冲并使在途回调自废（状态切换进入 THINKING / SPEAKING / SPEAK_END 时用）。
				 */
				reset() {
					this.epoch += 1;
					this.abortSegment();
					this.loudFrames = 0;
					this.quietFrames = 0;
					this.preRollChunks = [];
					this.preRollSamples = 0;
					this.accEnergy = 0;
					this.accSamples = 0;
					this.lastBargePeekAt = 0;
				}

				/** 开始监听。 */
				async start() {
					if (this.wanted) return;
					this.wanted = true;
					try {
						await this.open();
					} catch (error) {
						this.wanted = false;
						this.options.onError?.(error);
					}
				}

				/** 打开麦克风并启动 VAD 循环。 */
				async open() {
					const stream = await globalThis.navigator.mediaDevices.getUserMedia({
						audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
					});
					if (!this.wanted) {
						for (const track of stream.getTracks()) track.stop();
						return;
					}
					this.stream = stream;
					const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
					this.context = new Ctor();
					if (this.context.state === "suspended" && typeof this.context.resume === "function") {
						await this.context.resume().catch(() => {});
					}
					const source = this.context.createMediaStreamSource(stream);
					if (typeof this.context.createAnalyser === "function") {
						this.analyser = this.context.createAnalyser();
						this.analyser.fftSize = 1024;
						this.analyser.smoothingTimeConstant = 0.4;
						source.connect(this.analyser);
						this.buffer = new Float32Array(this.analyser.fftSize);
					}

					if (typeof this.context.createScriptProcessor === "function") {
						// 直采 PCM 路径：400ms 起音前环形缓冲 + 零 MediaRecorder 启动延迟 + 零 Opus 失真。
						this.pcmMode = true;
						const sampleRate = this.context.sampleRate || 48000;
						this.preRollCapacity = Math.max(1, Math.round((sampleRate * PRE_ROLL_MS) / 1000));
						const frameSamplesTarget = Math.max(128, Math.round((sampleRate * TICK_MS) / 1000));
						const processor = this.context.createScriptProcessor(1024, 1, 1);
						const muteGain = typeof this.context.createGain === "function" ? this.context.createGain() : null;
						if (muteGain) muteGain.gain.value = 0;
						processor.onaudioprocess = (event) => {
							if (!this.wanted) return;
							if (this.softMuted || (this.mutedUntil > 0 && Date.now() < this.mutedUntil)) return;
							const input = event.inputBuffer.getChannelData(0);
							if (!input || input.length === 0) return;
							let copy = new Float32Array(input);
							if (this.aec !== null) {
								const aecRes = this.aec.processFrame(copy, sampleRate, this.noiseFloor);
								if (aecRes.suppress) {
									// AEC 尾音衰减闸生效期间：丢弃余响，不进预录、不触发起音。
									this.loudFrames = 0;
									this.accEnergy = 0;
									this.accSamples = 0;
									return;
								}
								if (aecRes.samples instanceof Float32Array && aecRes.samples.length > 0) {
									copy = aecRes.samples;
								}
							}
							if (this.inSpeech) {
								this.pcmChunks.push(copy);
							} else {
								this.preRollChunks.push(copy);
								this.preRollSamples += copy.length;
								while (this.preRollSamples > this.preRollCapacity && this.preRollChunks.length > 1) {
									const dropped = this.preRollChunks.shift();
									this.preRollSamples -= dropped.length;
								}
							}
							let sum = 0;
							for (let i = 0; i < copy.length; i += 1) sum += copy[i] * copy[i];
							this.accEnergy += sum;
							this.accSamples += copy.length;
							if (this.accSamples >= frameSamplesTarget) {
								const rms = Math.sqrt(this.accEnergy / this.accSamples);
								this.accEnergy = 0;
								this.accSamples = 0;
								this.processVadRms(rms);
							}
						};
						source.connect(processor);
						if (muteGain) {
							processor.connect(muteGain);
							muteGain.connect(this.context.destination);
						} else {
							processor.connect(this.context.destination);
						}
						this.processor = processor;
						this.muteGain = muteGain;
						return;
					}

					this.pcmMode = false;
					this.timer = setInterval(() => this.tick(), TICK_MS);
				}

				/** 停止监听并释放设备。 */
				stop() {
					this.wanted = false;
					clearInterval(this.timer);
					this.timer = null;
					this.abortSegment();
					this.preRollChunks = [];
					this.preRollSamples = 0;
					this.accEnergy = 0;
					this.accSamples = 0;
					if (this.processor !== null) {
						this.processor.onaudioprocess = null;
						try {
							this.processor.disconnect();
						} catch {
							// 忽略。
						}
						this.processor = null;
					}
					if (this.muteGain !== null) {
						try {
							this.muteGain.disconnect();
						} catch {
							// 忽略。
						}
						this.muteGain = null;
					}
					if (this.stream !== null) {
						for (const track of this.stream.getTracks()) track.stop();
						this.stream = null;
					}
					if (this.context !== null) {
						this.context.close().catch(() => {});
						this.context = null;
					}
					this.analyser = null;
					this.buffer = null;
					this.pcmMode = false;
					this.options.onClose?.();
				}

				/**
				 * 一帧 VAD 判定（AnalyserNode 轮询路径与测试入口）。
				 */
				tick() {
					if (!this.analyser || !this.buffer) return;
					if (this.softMuted || (this.mutedUntil > 0 && Date.now() < this.mutedUntil)) return;
					this.analyser.getFloatTimeDomainData(this.buffer);
					let sum = 0;
					for (let i = 0; i < this.buffer.length; i += 1) sum += this.buffer[i] * this.buffer[i];
					const rms = Math.sqrt(sum / this.buffer.length);
					if (this.aec !== null) {
						const aecRes = this.aec.processFrame(null, 16000, this.noiseFloor, rms);
						if (aecRes.suppress) {
							this.loudFrames = 0;
							return;
						}
					}
					this.processVadRms(rms);
				}

				/**
				 * 核心 VAD 状态步进（由直采 PCM 帧与 AnalyserNode tick 共用）。
				 * @param rms - 当前 ~50ms 窗的 RMS 能量。
				 */
				processVadRms(rms) {
					// 噪声地板：只用"安静帧"更新；播报期冻结上漂，避免 TTS 漏音把门限抬到听不见用户插话。
					if (rms < this.noiseFloor) {
						this.noiseFloor = this.noiseFloor * 0.98 + rms * 0.02;
					} else if (!this.bargeMode) {
						this.noiseFloor = this.noiseFloor * 0.9995 + Math.min(rms, this.noiseFloor * 3) * 0.0005;
					}

					const wakeMode = this.profile === VAD_PROFILE.wake;
					const threshold = this.bargeMode
						? (this.aec !== null
							? this.aec.bargeThreshold(this.noiseFloor)
							: Math.max(BARGE_RMS_FLOOR, this.noiseFloor * BARGE_NOISE_MULTIPLIER))
						: Math.max(RMS_FLOOR, this.noiseFloor * (wakeMode ? 2.5 : 3.0));
					const onsetLimit = this.bargeMode ? BARGE_ONSET_FRAMES : this.profile.onset;

					if (!this.inSpeech) {
						if (rms > threshold) {
							this.loudFrames += 1;
							if (this.loudFrames >= onsetLimit) this.beginSegment(threshold);
						} else {
							this.loudFrames = 0;
						}
						return;
					}

					// 已在说话中：累计本段能量特征，供出站闸区分「人声」与「恒定背景音 / 远场环境音」。
					if (rms > this.segStats.max) this.segStats.max = rms;
					if (rms < this.segStats.min) this.segStats.min = rms;
					if (rms > threshold * (this.bargeMode ? 1.08 : 1.15)) this.segStats.speechFrames += 1;
					if (threshold > this.segStats.threshold) this.segStats.threshold = threshold;

					// 检查收音，或超过单段上限强制切段。
					if (rms < threshold * 0.7) this.quietFrames += 1;
					else this.quietFrames = 0;

					const now = Date.now();
					const duration = now - this.segmentStart;
					const baseHangover = this.pcmMode && this.profile === VAD_PROFILE.normal
						? PCM_NORMAL_HANGOVER_FRAMES
						: this.profile.hangover;
					const hangoverLimit = this.bargeMode ? Math.min(baseHangover, BARGE_HANGOVER_FRAMES) : baseHangover;
					const maxMs = this.bargeMode
						? Math.min(this.options.maxSegmentMs ?? 15000, BARGE_MAX_SEGMENT_MS)
						: (this.options.maxSegmentMs ?? 15000);

					// 播报期段内提前探针：在不打断当前录音的前提下，把已录到的音频快照送去快查是否真插话；
					// 确认不是回声和噪声幻觉后立刻秒停 TTS，让用户后续语音在安静环境里完整录下。
					if (
						this.bargeMode &&
						this.pcmMode &&
						typeof this.options.onBargeCheck === "function" &&
						this.segStats.speechFrames >= BARGE_PEEK_MIN_SPEECH_FRAMES
					) {
						const sinceStart = now - this.segmentStart;
						const dueFirst = this.lastBargePeekAt === 0 && sinceStart >= BARGE_PEEK_MS;
						const dueRepeat = this.lastBargePeekAt > 0 && now - this.lastBargePeekAt >= BARGE_REPEEK_MS;
						if (dueFirst || dueRepeat) {
							this.lastBargePeekAt = now;
							this.emitBargePeek(duration);
						}
					}

					const reachedHangover = this.quietFrames >= hangoverLimit;
					const reachedLimit = duration >= maxMs;
					if (reachedHangover || reachedLimit) this.endSegment();
				}

				/** 播报期非破坏性切片探针（先扣除参考播报回音，再决定是否送快查）。 */
				emitBargePeek(durationMs) {
					if (!this.pcmMode || this.pcmChunks.length === 0 || !this.context) return;
					const merged = mergeFloat32Chunks(this.pcmChunks);
					if (merged.length === 0) return;
					let pcm = merged;
					let rate = this.context.sampleRate || 48000;
					if (this.aec !== null && typeof this.aec.subtractEchoFromSegment === "function") {
						const segDurationMs = Math.round((merged.length / rate) * 1000);
						const segStartMs = Date.now() - segDurationMs;
						const sub = this.aec.subtractEchoFromSegment(merged, rate, segStartMs, this.noiseFloor);
						if (sub.droppedAsEcho) return;
						if (sub.applied && sub.samples instanceof Float32Array && sub.samples.length > 0) {
							pcm = sub.samples;
							rate = sub.sampleRate;
						}
					}
					const wav = audioToPcm16Wav({ sampleRate: rate, channelData: [pcm] });
					const blob = new Blob([wav], { type: "audio/wav" });
					const epoch = this.epoch;
					Promise.resolve(
						this.options.onBargeCheck?.(blob, {
							wake: false,
							barge: true,
							durationMs,
							epoch,
						}),
					).catch(() => {});
				}

				/** 开始一段录音（不再受上一轮识别在途阻塞，避免漏掉下一句开头）。 */
				beginSegment(threshold = 0) {
					if (this.inSpeech) return;
					if (!this.pcmMode && this.recorder !== null) return;
					this.inSpeech = true;
					this.quietFrames = 0;
					this.loudFrames = 0;
					this.segmentStart = Date.now();
					this.lastBargePeekAt = 0;
					this.segStats = { max: 0, min: Infinity, speechFrames: 0, threshold, barge: this.bargeMode };
					if (!this.bargeMode) this.options.onSpeechStart?.();

					if (this.pcmMode) {
						this.pcmChunks = this.preRollChunks.slice();
						this.preRollChunks = [];
						this.preRollSamples = 0;
						return;
					}
					try {
						this.recorder = new globalThis.MediaRecorder(this.stream, { mimeType: this.pickMimeType() });
					} catch (error) {
						warn("无法创建 MediaRecorder", error);
						this.inSpeech = false;
						return;
					}
					// ⚠️ V2.8：`ondataavailable` 必须**闭包固定**本段自己的容器数组，
					// 不能写 `this.chunks.push(...)`。原因：`recorder.stop()` 时浏览器
					// 还会补发**最后一次** `dataavailable`，而那一刻 `endSegment()`
					// 已经把 `this.chunks` 换成了新数组（识别在途时新段可能已经开始）——
					// 补发的那块数据会落到**下一段**去，本段快照反而是空的。
					// 闭包固定之后，无论何时补发都落回本段，与快照天然一致。
					const segChunks = [];
					this.chunks = segChunks;
					this.recorder.ondataavailable = (event) => {
						if (event.data && event.data.size > 0) segChunks.push(event.data);
					};
					// 兜底回调：MediaRecorder 自己停（异常/资源回收）走这条；正常路径由 endSegment 覆写同步快照。
					const segmentEpoch = this.epoch;
					this.recorder.onstop = () =>
						this.onSegmentReady({
							chunks: segChunks,
							stats: { ...this.segStats, epoch: segmentEpoch, endedAt: Date.now() },
						});
					this.recorder.start();
				}

				/**
				 * 结束当前段。
				 *
				 * ⚠️ `onstop` 是**异步**回调，而 V2.8 起新段可以在识别在途时立刻开始
				 * （`beginSegment` 不再被 `busy` 挡）。于是"段结束"与"新段开始"之间
				 * 存在一个窗口：若不在**这一刻**把本段的音频与统计取走，等到 `onstop`
				 * 真正触发时，`this.chunks` / `this.segStats` 已被新段接管 ——
				 * 段 A 的 `onSegmentReady` 会读到段 B 的空数组，**一句话凭空消失**
				 * （比"延迟"隐蔽得多：流水里连 dropped 都不打）。
				 *
				 * 所以这里做三件事，顺序是刻意的：
				 *   1. 先把 `recorder` 置空（新段才能起，且 `recorder !== null` 闸生效）；
				 *   2. **同步**锁住本段的容器与统计成一份快照，并让实例字段指向新对象；
				 *   3. 覆写 `onstop` 带上快照，再 `stop()`。
				 *
				 * 第 2 步的 `this.chunks = snapshot.chunks` **不是清空而是原地保留**：
				 * 那个数组已被本段的 `ondataavailable` 闭包捕获，`stop()` 的补发会
				 * 继续往里推。清空它（`this.chunks = []`）会让补发的数据丢给下一段。
				 */
				endSegment() {
					this.inSpeech = false;
					this.quietFrames = 0;
					const endedAt = Date.now();
					this.lastSegmentEndedAt = endedAt;

					if (this.pcmMode) {
						const chunks = this.pcmChunks;
						this.pcmChunks = [];
						if (chunks.length === 0 || !this.context) return;
						const merged = mergeFloat32Chunks(chunks);
						let pcm = merged;
						let sampleRate = this.context.sampleRate || 48000;
						const durationMs = Math.round((merged.length / sampleRate) * 1000);
						let aecInfo = null;
						if (this.aec !== null && typeof this.aec.subtractEchoFromSegment === "function") {
							const segStartMs = endedAt - durationMs;
							const sub = this.aec.subtractEchoFromSegment(merged, sampleRate, segStartMs, this.noiseFloor);
							if (sub.droppedAsEcho) {
								this.options.onSegment?.({
									bytes: merged.byteLength,
									ms: 0,
									text: "",
									wake: this.profile === VAD_PROFILE.wake,
									barge: this.segStats?.barge === true,
									dropped: true,
									reason: "aec-echo",
									erleDb: sub.erleDb,
									delayMs: sub.delayMs,
								});
								return;
							}
							if (sub.applied && sub.samples instanceof Float32Array && sub.samples.length > 0) {
								pcm = sub.samples;
								sampleRate = sub.sampleRate;
								aecInfo = { erleDb: sub.erleDb, delayMs: sub.delayMs };
							}
						}
						const wav = audioToPcm16Wav({ sampleRate, channelData: [pcm] });
						const blob = new Blob([wav], { type: "audio/wav" });
						void this.onSegmentReady({
							...this.segStats,
							preEncodedBlob: blob,
							durationMs,
							endedAt,
							epoch: this.epoch,
							aecInfo,
						});
						return;
					}

					const recorder = this.recorder;
					if (recorder === null) return;
					this.recorder = null;
					const snapshot = { chunks: this.chunks, stats: { ...this.segStats } };
					recorder.onstop = () => this.onSegmentReady(snapshot);
					try {
						recorder.stop();
					} catch {
						// 已经停了。
					}
				}

				/** 丢弃当前段（停止监听 / reset 时用）。 */
				abortSegment() {
					this.inSpeech = false;
					this.pcmChunks = [];
					const recorder = this.recorder;
					this.recorder = null;
					this.chunks = [];
					if (recorder !== null) {
						recorder.onstop = null;
						recorder.ondataavailable = null;
						try {
							recorder.stop();
						} catch {
							// 忽略。
						}
					}
				}

				/** 选一个当前浏览器支持的容器。 */
				pickMimeType() {
					const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
					for (const candidate of candidates) {
						if (globalThis.MediaRecorder.isTypeSupported?.(candidate)) return candidate;
					}
					return "";
				}

				/**
				 * 一段录完：出站闸过滤并入队转写。
				 * 兼容 `{ chunks, stats }` 同步快照与裸 `stats`（含预编码 WAV）。
				 * @param snapshot - `{ chunks, stats }` 或裸 `stats`，可省略。
				 */
				async onSegmentReady(snapshot) {
					const hasChunks = snapshot !== null && typeof snapshot === "object" && Array.isArray(snapshot.chunks);
					const stats = hasChunks ? snapshot.stats : snapshot;
					const wake = this.profile === VAD_PROFILE.wake;
					const barge = typeof stats?.barge === "boolean" ? stats.barge : this.bargeMode;
					const segmentEpoch = stats?.epoch ?? this.epoch;
					let blob = stats?.preEncodedBlob ?? null;
					if (blob === null) {
						const chunks = hasChunks
							? snapshot.chunks
							: Array.isArray(stats?.segChunks)
								? stats.segChunks
								: this.chunks;
						if (!hasChunks && !Array.isArray(stats?.segChunks)) this.chunks = [];
						if (chunks.length === 0) return;
						blob = new Blob(chunks, { type: chunks[0].type || "audio/webm" });
						if (blob.size < this.profile.minBlobBytes) {
							this.options.onSegment?.({ bytes: blob.size, ms: 0, text: "", wake, dropped: true });
							return;
						}
					}

					const dynamicRange = stats === undefined || stats === null
						? null
						: stats.max / Math.max(stats.min, RMS_EPSILON);
					const diagnostics = dynamicRange === null
						? {}
						: { speechFrames: stats.speechFrames, dynamicRange: Number(dynamicRange.toFixed(2)) };
					const minFrames = barge ? BARGE_MIN_SPEECH_FRAMES : MIN_SPEECH_FRAMES;
					const minDynRange = barge ? BARGE_MIN_DYNAMIC_RANGE : MIN_SEGMENT_DYNAMIC_RANGE;
					if (
						dynamicRange !== null &&
						(stats.speechFrames < minFrames || dynamicRange < minDynRange)
					) {
						this.options.onSegment?.({
							bytes: blob.size,
							ms: 0,
							text: "",
							wake,
							barge,
							dropped: true,
							reason: "no-speech",
							...diagnostics,
						});
						return;
					}

					if (this.pendingCount >= MAX_PENDING_SEGMENTS) {
						this.options.onSegment?.({
							bytes: blob.size,
							ms: 0,
							text: "",
							wake,
							dropped: true,
							reason: "queue-full",
							...diagnostics,
						});
						return;
					}

					const durationMs = stats?.durationMs ?? (this.segmentStart > 0 ? Math.max(0, Date.now() - this.segmentStart) : 0);
					const endedAt = stats?.endedAt ?? Date.now();
					const started = Date.now();
					this.pendingCount += 1;
					this.busy = true;

					// 立即发起识别请求（避免多段连续说话时客户端串行等待网络/上传，宿主 runtime.next 负责串行推理），
					// 再通过 recognizeChain 严格按说话先后顺序交付 onSegment / onFinal，并用 try/finally 确保 pendingCount 绝不泄漏。
					const reqPromise = (async () => {
						if (segmentEpoch !== this.epoch) return { stale: true };
						try {
							this.options.onPartial?.("（识别中…）");
						} catch (partialErr) {
							warn("onPartial 回调异常", partialErr);
						}
						const text = await this.recognize(blob, this.options.language ?? "zh-CN", {
							wake,
							barge,
							durationMs,
						});
						return { stale: false, text, elapsedMs: Date.now() - started };
					})().then(
						(res) => ({ ok: true, res }),
						(error) => ({ ok: false, error }),
					);

					const deliver = async () => {
						try {
							const outcome = await reqPromise;
							if (segmentEpoch !== this.epoch) return;
							if (outcome.ok) {
								if (outcome.res.stale) return;
								const trimmed = typeof outcome.res.text === "string" ? outcome.res.text.trim() : "";
								this.options.onSegment?.({
									bytes: blob.size,
									ms: outcome.res.elapsedMs,
									text: trimmed,
									wake,
									barge,
									...diagnostics,
								});
								if (trimmed !== "") {
									this.options.onFinal?.(trimmed, {
										endedAt,
										durationMs,
										asrMs: outcome.res.elapsedMs,
										wake,
										barge,
									});
								}
							} else {
								const error = outcome.error;
								this.options.onSegment?.({
									bytes: blob.size,
									ms: Date.now() - started,
									text: "",
									wake,
									barge,
									error: String(error?.message ?? error),
								});
								warn("转写失败", error);
								this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
							}
						} finally {
							this.pendingCount = Math.max(0, this.pendingCount - 1);
							this.busy = this.pendingCount > 0;
							if (!this.busy) {
								try {
									this.options.onPartial?.("");
								} catch {
									// 忽略。
								}
							}
						}
					};

					const chained = this.recognizeChain.then(deliver, deliver);
					this.recognizeChain = chained.then(() => {}, () => {});
					return chained;
				}
			}

			__exports({ isAvailable, HttpAsrEngine });
		});

		__def("core/engines/speech.js", (__exports, __req) => {
			/**
			 * 复用 DSH 官方 `voice-input-bundle` 的 SenseVoice 本地识别能力。
			 *
			 * ## 这是什么
			 *
			 * DSH 官方的实验性语音输入 bundle 会装上一组 `speech-to-text` 插件，默认注册
			 * 一个 `sensevoice-local` provider：本地 SenseVoice Small（sherpa-onnx ONNX，
			 * CPU 推理）+ Silero VAD 切句。它对外暴露一个 typert 远程命名空间 `speech`：
			 *
			 *     speech/transcribe({ audioBase64, providerId?, language? })
			 *       → { text, audioSeconds, inferenceSeconds }
			 *
			 * 本插件只需唤醒 / 会话 / 播报 / 休眠这套编排，识别后端交给它即可 ——
			 * 用户在 DSH 侧下的模型、选的语言都直接生效。
			 *
			 * ## 为什么取值要试多条候选
			 *
			 * 与 `ears.js` 同一个坑：cordis 对**未声明 inject** 的服务访问会同步抛
			 * `cannot get property "remote.X" without inject`。而这是**可选依赖** ——
			 * 不能把它写进 inject，否则没装这个 bundle 的 profile 里整只语音球永不激活。
			 * 正解是用服务全名 `ctx.get("remote.speech")`（免 inject），再兜几条别的取法。
			 *
			 * ## 音频格式：必须 16k 单声道 PCM16 WAV
			 *
			 * 宿主侧 `speechController.transcribe()` 会先 `validateWave(audio, …)`，
			 * 只收 WAV；而浏览器 `MediaRecorder` 产出 webm/opus。所以和本地 Whisper 一样，
			 * 发送前必须归一化（责任在调用方）。
			 *
			 * ## V2.1：内置实现优先，官方插件只作兼容兜底
			 *
			 * 探测先问本插件自己的 `/asr/status`（内置 SenseVoice + vendored native +
			 * 项目自有模型）。它通就**完全不碰** `remote.speech`，所以系统没装
			 * `voice-input-bundle` 也能自主识别。只有内置不可用（例如旧宿主半、
			 * 模型没装）时才退回官方 remote —— 这条兜底只为兼容旧装配。
			 *
			 * `via` 字段把"这次到底走哪条"显式交给调用方，避免探测与识别各猜一次。
			 */
			const { blobToPcm16Wav } = __req("core/audio/wav.js");
			const { asrStatus, asrTranscribeWav, warn } = __req("core/runtime.js");

			/**
			 * 按优先级列出 `speech` 命名空间的所有可能取法（不筛方法）。
			 * 单独抽出来是为了排障时能看清"到底哪条路通、取到的是什么形状"。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns `{ from, value, error? }` 列表。
			 */
			function speechCandidates(ctx) {
				const probe = (name, read) => {
					try {
						return { from: name, value: read() };
					} catch (error) {
						return { from: name, value: undefined, error: String(error?.message ?? error) };
					}
				};
				return [
					// ① 正解：带点号的完整注册名（免 inject）。
					probe("ctx.get(remote.speech)", () => ctx?.get?.("remote.speech")),
					probe("ctx.get(remote.speechController)", () => ctx?.get?.("remote.speechController")),
					probe("ctx.reflect.get(remote.speech)", () => ctx?.reflect?.get?.("remote.speech")),
					// ② 有些装配把它直接注册成 speechController / speech。
					probe("ctx.get(speechController)", () => ctx?.get?.("speechController")),
					probe("ctx.get(speech)", () => ctx?.get?.("speech")),
					// ③ 取到 remote 目录再取属性（宿主已声明 inject 时可用）。
					probe("ctx.remote.speech", () => ctx?.remote?.speech),
					probe("ctx.get(remote).speech", () => ctx?.get?.("remote")?.speech),
				];
			}

			/**
			 * 取 `speech` 远程命名空间。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns 命名空间对象（需有 transcribe 或 catalog 方法），或 null。
			 */
			function speechNamespace(ctx) {
				for (const candidate of speechCandidates(ctx)) {
					const namespace = candidate?.value;
					if (namespace && (typeof namespace.transcribe === "function" || typeof namespace.catalog === "function")) {
						return namespace;
					}
				}
				return null;
			}

			/** 剥掉 typert 远程信封（与 ears.js 一致）。 */
			function unwrap(value) {
				if (value !== null && typeof value === "object" && "ok" in value) {
					if (value.ok === false) {
						const failure = value.error ?? {};
						throw new Error(String(failure.message ?? failure.code ?? "remote-failed"));
					}
					return value.value;
				}
				return value;
			}

			/**
			 * 把 Blob 编成 base64（不走 btoa，避免大数组爆栈）。
			 * @param blob - 音频。
			 * @returns 纯 base64（不含 data URI 前缀）。
			 */
			function blobToBase64(blob) {
				return new Promise((resolve, reject) => {
					const reader = new FileReader();
					reader.onerror = () => reject(new Error("audio-read-failed"));
					reader.onload = () => {
						const result = String(reader.result ?? "");
						const comma = result.indexOf(",");
						resolve(comma >= 0 ? result.slice(comma + 1) : result);
					};
					reader.readAsDataURL(blob);
				});
			}

			/** SenseVoice 支持的语言（供 UI 下拉用）。 */
			const SPEECH_LANGUAGES = ["auto", "zh", "en", "yue", "ja", "ko"];

			/**
			 * 探测官方 speech 识别是否可用，并取回 provider / 语言清单。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @returns `{ available, providers, languages, selection, paths }`。
			 */
			async function probeSpeech(ctx) {
				const paths = speechCandidates(ctx).map(({ from, value, error }) => ({
					from,
					hit: value !== undefined && value !== null,
					hasTranscribe: typeof value?.transcribe === "function",
					hasCatalog: typeof value?.catalog === "function",
					...(error === undefined ? {} : { error }),
				}));

				// ① V2.1 内置实现（首选）：走本插件 API，不依赖任何外部插件。
				try {
					const status = await asrStatus();
					if (status?.sensevoice?.available === true) {
						return {
							available: true,
							providers: [{ id: "sensevoice-local", label: status.sensevoice.model }],
							languages: SPEECH_LANGUAGES.slice(),
							selection: { id: "sensevoice-local", languages: SPEECH_LANGUAGES.slice() },
							paths: [{ from: "local-asr-api", hit: true, precision: status.sensevoice.precision }],
							via: "local",
						};
					}
					// 内置不可用不直接放弃：下面还有官方 remote 兜底。
					paths.unshift({ from: "local-asr-api", hit: false, reason: status?.sensevoice?.reason ?? "unknown" });
				} catch (error) {
					paths.unshift({ from: "local-asr-api", hit: false, reason: String(error?.message ?? error) });
				}

				// ② 官方 remote 兜底（只在内置不可用时用；旧装配兼容）。
				const namespace = speechNamespace(ctx);
				if (namespace === null) return { available: false, providers: [], languages: [], selection: null, paths, via: "remote" };
				try {
					let catalog = null;
					if (typeof namespace.catalog === "function") catalog = unwrap(await namespace.catalog());
					const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
					const languages = Array.isArray(catalog?.languages)
						? catalog.languages
						: Array.isArray(catalog?.selection?.languages)
							? catalog.selection.languages
							: SPEECH_LANGUAGES.slice();
					// 有 transcribe 就认为可用（catalog 可能因为版本差异形状不同）。
					const available = typeof namespace.transcribe === "function";
					return { available, providers, languages, selection: catalog?.selection ?? null, paths, via: "remote" };
				} catch (error) {
					warn("speech 识别探测失败，跳过该引擎", error?.message ?? error);
					return { available: false, providers: [], languages: [], selection: null, paths, via: "remote" };
				}
			}

			/**
			 * 决定这一小段音频该用哪个语言交给识别（V2.4.4）。
			 *
			 * ## 为什么唤醒片段不能交给 `auto`
			 *
			 * 语言自动检测要靠足够长的音频统计。唤醒词只有 0.4–0.6 秒、两个字，
			 * 模型经常把它判成日语/韩语/英语，输出罗马字、假名，或者干脆吐空串 ——
			 * 无论哪种，`findWake` 都命中不了，用户看到的就是"没反应"。
			 * 同一个坑在 Whisper 上早就踩过（项目笔记：短片段自动语言检测必错，
			 * 必须钉死中文），SenseVoice 只是换了个模型。
			 *
			 * 所以：**只对唤醒片段、且唤醒词本身是汉字**时把 `auto` 钉成 `zh`。
			 * 用户显式选过语言（不是 auto）就完全不动 —— 那是他自己的判断。
			 *
			 * @param preferred - 用户偏好/配置里的语言。
			 * @param wakeWord - 唤醒词（判断是不是汉字）。
			 * @param wake - 这一段是不是"只等唤醒词"的短档片段。
			 * @returns 实际使用的语言。
			 */
			function resolveClipLanguage(preferred, wakeWord, wake) {
				const base = typeof preferred === "string" && preferred !== "" ? preferred : "auto";
				if (base !== "auto") return base;
				if (wake !== true) return base;
				// 唤醒词是汉字才钉中文；英文唤醒词（如 "hey"）保持 auto。
				return /\p{Script=Han}/u.test(String(wakeWord ?? "")) ? "zh" : base;
			}

			/**
			 * 构造一个走 DSH 官方 speech 识别的 `recognize` 函数。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 * @param options - `{ language?, via?, wakeWord? }`：`via:'local'` 走本项目内置实现，否则走官方 remote。
			 *   `language` / `via` / `wakeWord` 可以是值，也可以是**返回值的函数** —— 必须用函数的形式：
			 *   探测是异步的，构造引擎时 `speechVia` 还没初始化（见 controller 构造顺序），
			 *   快照成 `undefined`→remote 会让识别永久卡在 remote 分支抛 speech-unavailable。
			 * @returns `(blob, language, meta) => Promise<string>`。
			 */
			function makeSpeechRecognizer(ctx, options = {}) {
				const resolveLanguage = () =>
					typeof options.language === "function"
						? options.language()
						: typeof options.language === "string" && options.language !== ""
							? options.language
							: "auto";
				const resolveVia = () =>
					typeof options.via === "function" ? options.via() : options.via === "local" ? "local" : "remote";
				const resolveWakeWord = () =>
					typeof options.wakeWord === "function" ? options.wakeWord() : options.wakeWord;
				return async (blob, _language, meta) => {
					// 第二参数（引擎传的 `zh-CN`）故意不用：那是界面语言，不是识别语言；
					// 识别语言由用户偏好决定（`asrPreference.language`）。
					// 唤醒短片段、播报期短插话片段（< 2s）在 auto 模式下容易被误判为日/韩/英，钉中文更稳。
					const isShortZhClip = meta?.wake === true || (meta?.barge === true && (meta?.durationMs ?? 0) < 2500);
					const language = resolveClipLanguage(resolveLanguage(), resolveWakeWord(), isShortZhClip);
					const via = resolveVia();
					// V2.1：内置链 —— 归一化 WAV 后二进制直传本插件 API，全程不走 base64 与 remote.speech。
					if (via === "local") {
						let normalized;
						try {
							normalized = await blobToPcm16Wav(blob);
						} catch (error) {
							throw new Error(`asr-audio-format: ${error?.message ?? error}`);
						}
						const result = await asrTranscribeWav("sensevoice", normalized.bytes, language);
						if (typeof result?.text === "string") return result.text;
						return "";
					}
					const namespace = speechNamespace(ctx);
					if (namespace === null) throw new Error("speech-unavailable");

					// 宿主侧 validateWave 只收 WAV —— 必须先归一化，否则换来无指向性的
					// speech/transcription-failed。
					let payload;
					try {
						payload = (await blobToPcm16Wav(blob)).blob;
					} catch (error) {
						throw new Error(`asr-audio-format: ${error?.message ?? error}`);
					}
					const audioBase64 = await blobToBase64(payload);
					const result = unwrap(await namespace.transcribe({ audioBase64, language }));
					if (typeof result === "string") return result;
					if (result !== null && typeof result === "object" && typeof result.text === "string") return result.text;
					return "";
				};
			}

			__exports({ speechCandidates, speechNamespace, SPEECH_LANGUAGES, probeSpeech, resolveClipLanguage, makeSpeechRecognizer });
		});

		__def("core/engines/webspeech.js", (__exports, __req) => {
			/**
			 * 引擎 A：浏览器 Web Speech API（零配置）。
			 *
			 * ## 能力与代价
			 *
			 * 走浏览器内置的流式识别（Chrome/Edge 背后是云端服务）。好处是**零配置、
			 * 零模型下载、连续识别、带中间结果**；代价是依赖浏览器实现，识别质量与
			 * 网络状况挂钩，且部分环境（无语音服务的 Chromium 构建）根本不可用。
			 *
			 * 所以 `isAvailable()` 必须显式探测，不可用时要让上层换引擎或告知用户 ——
			 * 静默失败会表现为"喊了没反应"，用户无从判断是自己声音小还是功能坏了。
			 *
			 * ## 三个必须处理的坑
			 *
			 * 1. **自动停止**：`continuous: true` 在 Chrome 上仍会因静默超时结束会话。
			 *    必须在 `onend` 里重启，否则待机几分钟后唤醒词就失效了。
			 * 2. **重启风暴**：若无条件重启，遇到权限被拒会无限循环刷错误。
			 *    用指数退避 + 次数上限。
			 * 3. **结果拼接**：`event.results` 里既有最终结果也有中间结果，
			 *    必须按 `resultIndex` 增量拼接，否则会出现"那句话被重复念两遍"。
			 */
			const { UTTERANCE_SETTLE_MS } = __req("core/constants.js");
			const { warn } = __req("core/runtime.js");

			/** 重启退避的起始与上限（毫秒）。 */
			const RESTART_MIN_MS = 300;
			const RESTART_MAX_MS = 5000;

			/** 连续重启失败多少次后放弃（交给上层提示用户）。 */
			const RESTART_GIVE_UP = 6;

			/** 探测 Web Speech API 是否可用。 */
			function isAvailable() {
				return typeof globalThis.SpeechRecognition === "function" || typeof globalThis.webkitSpeechRecognition === "function";
			}

			/** 基于 Web Speech API 的识别引擎。 */
			class WebSpeechEngine {
				/**
				 * @param options - `{ language, onPartial, onFinal, onError, onClose }`。
				 */
				constructor(options) {
					this.options = options;
					this.recognition = null;
					/** 用户是否希望它一直听（stop() 后置 false）。 */
					this.wanted = false;
					/** 已确认的最终文本缓冲。 */
					this.finals = "";
					/** 当前中间结果。 */
					this.interim = "";
					/** 一句话结束的判定定时器。 */
					this.settleTimer = null;
					this.restartCount = 0;
					this.restartTimer = null;
					this.fatal = false;
				}

				/** 是否处于"想听"的状态。 */
				isListening() {
					return this.wanted;
				}

				/** 开始（或恢复）连续识别。 */
				start() {
					if (this.recognition !== null) {
						this.wanted = true;
						return;
					}
					const Ctor = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
					if (typeof Ctor !== "function") {
						this.options.onError?.(new Error("webspeech-unavailable"));
						return;
					}

					this.wanted = true;
					this.fatal = false;
					const recognition = new Ctor();
					recognition.lang = this.options.language ?? "zh-CN";
					recognition.continuous = true;
					recognition.interimResults = true;
					// 单次结果里也带上更多备选，便于未来做置信度过滤；当前只用第一个。
					recognition.maxAlternatives = 1;

					recognition.onresult = (event) => {
						this.restartCount = 0;
						let interim = "";
						for (let i = event.resultIndex; i < event.results.length; i += 1) {
							const result = event.results[i];
							const transcript = result[0]?.transcript ?? "";
							if (result.isFinal) this.finals += transcript;
							else interim += transcript;
						}
						this.interim = interim;
						this.options.onPartial?.(`${this.finals}${this.interim}`.trim());
						this.scheduleSettle();
					};

					recognition.onerror = (event) => {
						const code = String(event?.error ?? "unknown");
						// `no-speech` / `aborted` 是常态（静默、主动停止），不是故障。
						if (code === "no-speech" || code === "aborted") return;
						if (code === "not-allowed" || code === "service-not-allowed") {
							this.fatal = true;
							this.wanted = false;
							this.options.onError?.(new Error("mic-denied"));
							return;
						}
						if (code === "network") {
							// `network` = **连不上识别服务**。
							//
							// 这条曾经被当成瞬时抖动，于是走下面的通用重试：退避 300ms 起、
							// 翻倍到 5s，最多 6 次（累计约 9 秒）。问题是这条路要么通、
							// 要么**根本不通**（Chrome/Edge 的识别在境外云端，受限网络下
							// 永远连不上），重试 6 次的结果只是把同一条错误刷 6 遍，然后
							// 以 `speech-restart-exhausted` 永久失效 —— 用户看到的是刷屏，
							// 却读不到"为什么"。
							//
							// 所以归到**环境不可用**（与 `not-allowed` 同类）：一次性如实
							// 报告并停止，把"换一条能用的路"交给上层（它知道有没有别的引擎）。
							// 真遇到瞬时抖动，用户再点一次即可 —— 代价远小于刷屏。
							warn("浏览器识别服务不可达", code);
							this.fatal = true;
							this.wanted = false;
							this.options.onError?.(new Error("asr-unreachable"));
							return;
						}
						warn("识别器报错", code);
						this.options.onError?.(new Error(`speech-${code}`));
					};

					recognition.onend = () => {
						this.recognition = null;
						this.flushSettle();
						if (!this.wanted || this.fatal) {
							this.options.onClose?.();
							return;
						}
						// 自动重启（带退避）。
						this.restartCount += 1;
						if (this.restartCount > RESTART_GIVE_UP) {
							this.fatal = true;
							this.options.onError?.(new Error("speech-restart-exhausted"));
							this.options.onClose?.();
							return;
						}
						const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** (this.restartCount - 1));
						clearTimeout(this.restartTimer);
						this.restartTimer = setTimeout(() => {
							if (this.wanted && this.recognition === null) this.start();
						}, delay);
					};

					this.recognition = recognition;
					try {
						recognition.start();
					} catch (error) {
						// 重复 start() 会抛 InvalidStateError，属正常竞态。
						if (String(error?.name ?? "") !== "InvalidStateError") {
							warn("识别器启动失败", error);
							this.options.onError?.(error);
						}
					}
				}

				/** 停止识别并释放麦克风。 */
				stop() {
					this.wanted = false;
					clearTimeout(this.restartTimer);
					this.restartTimer = null;
					this.flushSettle();
					const recognition = this.recognition;
					this.recognition = null;
					if (recognition !== null) {
						try {
							recognition.onend = null;
							recognition.stop();
						} catch {
							// 已经停了。
						}
					}
				}

				/**
				 * 重置文本缓冲（每次拿到一句最终结果后由上层调用）。
				 */
				reset() {
					this.finals = "";
					this.interim = "";
				}

				/** 排一次"这句话说完了"的判定。 */
				scheduleSettle() {
					clearTimeout(this.settleTimer);
					this.settleTimer = setTimeout(() => this.flushSettle(), UTTERANCE_SETTLE_MS);
				}

				/**
				 * 立即结算当前缓冲，作为一句最终文本抛给上层。
				 *
				 * 判据：非空白。文本本身不做任何清洗 —— 清洗是润色层的职责，
				 * 引擎越"笨"越好，这样换引擎时上层行为不变。
				 */
				flushSettle() {
					clearTimeout(this.settleTimer);
					this.settleTimer = null;
					const text = `${this.finals}${this.interim}`.trim();
					this.finals = "";
					this.interim = "";
					if (text !== "") this.options.onFinal?.(text);
				}
			}

			__exports({ isAvailable, WebSpeechEngine });
		});

		__def("core/expert-commands.js", (__exports, __req) => {
			/**
			 * 专家管理语音命令解析（V1.7，纯函数，可单测）。
			 *
			 * ## 为什么在润色前、用规则而不是 LLM
			 *
			 * 命令是**结构化操作**（增删改查 + 参数），LLM 润色会把"删除专家 coder"
			 * 改写成"帮我删掉 coder 这位专家"这类自然语言，反而丢失结构。所以在
			 * `runCommand` 里对**原始转录**先跑这个解析器：命中就直接执行、不进路由；
			 * 不命中才交给润色 + LLM 路由。规则解析对命令这种封闭语法既快又稳。
			 *
			 * ## 支持的口径（也写在 persona / README 里）
			 *   - 列表：「列出专家」「有哪些专家」「专家列表」「看看有哪些专家」
			 *   - 删除：「删除专家 coder」「移除专家 阿码」「删掉专家 X」
			 *   - 新增：「新增专家 化学，负责化学分析」「添加专家 X，专门做 Y」
			 *   - 会话（V1.8）：「列出会话」「给小因开个会话」「切换小因会话」「关闭小因会话」
			 *
			 * 新增时 id 由 label 派生（中文无法转拼音，用稳定哈希），播报里告诉用户
			 * 生成的 id；用户也可以说"id 叫 chem"显式指定。
			 *
			 * 会话命令用独立的 `parseSessionCommand` 解析，由 controller 在专家命令之后
			 * 调用（两者语法不重叠，先判专家增删改、再判会话）。
			 */

			/** 列表命令 trigger（整句或包含）。 */
			const LIST_RE = /(列出|查看|看看|显示|报一下|说下).{0,4}(专家|团队|有哪些专家)|(有哪些|有些什么|多少个?)专家|专家列表|专家团队/;
			/** 删除命令：抽取 id/label。必须带"专家/worker"二字，避免把普通"删除 X"误判。 */
			const REMOVE_RE = /(?:删除|移除|删掉|去掉|撤销|踢掉)\s*(?:专家|worker)\s*[:：]?\s*(.+)$/i;
			/** 新增命令：抽取"叫什么 + 负责什么"。 */
			const ADD_RE = /(?:新增|添加|增加|新建|加一个|加个|创建)\s*(?:一个)?\s*(?:专家|worker)\s*[:：]?\s*(.+)$/i;

			/**
			 * 从 label 派生一个稳定的 ascii id（纯函数）。
			 *
			 * 中文没有拼音表，用 FNV-1a 32 位哈希取 6 位十六进制，前缀 `x-`。
			 * 用户在英文 label 上得到的 id 更可读（直接 slug），中文则得到 `x-xxxxxx`。
			 *
			 * @param label - 展示名。
			 * @returns 合法 id（匹配 `^[a-z0-9][a-z0-9_-]*$`）。
			 */
			function deriveExpertId(label) {
				const raw = String(label ?? "").trim();
				// 纯 ascii 名称直接 slug，可读。
				const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
				if (slug !== "" && /[a-z]/.test(slug)) return slug;
				// 含中文 → 稳定哈希。
				let h = 0x811c9dc5;
				for (let i = 0; i < raw.length; i++) {
					h ^= raw.charCodeAt(i);
					h = Math.imul(h, 0x01000193) >>> 0;
				}
				return `x-${h.toString(16).padStart(6, "0").slice(0, 6)}`;
			}

			/** 把中文数字/口语量词归一（目前只需去掉尾部的"这位/这个/专家"等）。 */
			function cleanName(text) {
				return String(text ?? "")
					.trim()
					.replace(/[,，。.!！?？、;；\s]+$/, "")
					.replace(/^(叫|名叫|id|ID|名称)\s*[:：]?\s*/i, "")
					// 处置式前缀：「把小因的会话挂起」里 group1 会粘上「把」/「将」。
					// 这类字**只是语法标记**，不属于任何专家名 —— 留着会让
					// resolveExpertByIdOrLabel 找不到人，用户听到"没找到专家"。
					.replace(/^(请|麻烦|帮我|帮忙|给我)\s*/u, "")
					.replace(/^(把|将|给)\s*/u, "")
					.trim();
			}

			/**
			 * 解析一条语音命令。
			 *
			 * @param raw - 原始转录文本（润色前）。
			 * @returns `{ kind:"list" }` / `{ kind:"remove", id }` /
			 *   `{ kind:"add", expert:{id,label,description,persona,skills} }` / `null`。
			 */
			function parseExpertCommand(raw) {
				if (typeof raw !== "string") return null;
				const text = raw.trim();
				if (text === "") return null;

				// 列表优先（"列出专家"不该被删除/新增的正则误吃）。
				if (LIST_RE.test(text)) return { kind: "list" };

				// 删除。
				const removeMatch = text.match(REMOVE_RE);
				if (removeMatch) {
					let name = cleanName(removeMatch[1]);
					// "删除专家" 后面没内容 = 不是有效命令（可能是半句话）。
					if (name === "" || /^(列表|有哪些|有哪些专家)$/.test(name)) return null;
					// 显式 id："删除专家 id coder" / "删除专家 coder"。
					name = name.replace(/^id\s*[:：]?\s*/i, "").trim();
					if (name === "") return null;
					return { kind: "remove", id: name.toLowerCase().replace(/\s+/g, "-") };
				}

				// 新增。
				const addMatch = text.match(ADD_RE);
				if (addMatch) {
					const body = cleanName(addMatch[1] ?? "");
					if (body === "") return null;
					// 拆 "名称 + 描述"：连接词（负责/专门/…）作分隔，逗号可有可无。
					let name = body;
					let description = "";
					const split = body.match(/^(.+?)\s*[,，]?\s*(?:负责|专门(?:做|于)?|用于|主要|做|能|可以|用来|擅长)\s*(.+)$/);
					if (split) {
						name = cleanName(split[1]);
						description = cleanName(split[2]);
					} else {
						// 只有逗号、没有连接词："新增专家 化学，化学分析"。
						const comma = body.match(/^(.+?)\s*[,，]\s*(.+)$/);
						if (comma) {
							name = cleanName(comma[1]);
							description = cleanName(comma[2]);
						}
					}
					if (name === "") return null;
					// 兜底描述：没说清职责就给一句通用的，让专家能建起来（用户可后续补）。
					if (description === "") description = `${name}相关任务`;
					// 显式 id："id 叫 chem"。
					const idMatch = body.match(/\bid\s*(?:叫|是|[:：])?\s*([a-z0-9][a-z0-9_-]*)/i);
					const id = idMatch ? idMatch[1].toLowerCase() : deriveExpertId(name);
					return {
						kind: "add",
						expert: { id, label: name.slice(0, 40), description: description.slice(0, 200), persona: "", skills: [] },
					};
				}

				return null;
			}

			/**
			 * 把管理接口的执行结果格式化成一句播报。
			 *
			 * @param result - `{ ok, speech?, error?, applied? }`。
			 * @param kind - 命令类型（用于错误兜底文案）。
			 * @returns 中文播报串。
			 */
			function formatCommandSpeech(result, kind) {
				if (result?.ok === true) return result.speech ?? "好了。";
				const error = String(result?.error ?? "");
				const map = {
					"invalid-id": "专家名字只能用字母、数字和横线。",
					"reserved-id": "壹号是默认助手，不能删。",
					"label-required": "请说清楚新专家叫什么。",
					"description-required": "请说清楚新专家负责什么。",
					"no-expert-dir": "还没配置专家目录，暂时不能增删。",
				};
				return map[error] ?? (
					kind === "remove" ? "没删成，请说出要删的专家名字。" :
					kind === "add" ? "没加成功，请按「新增专家名字，负责什么」再说一遍。" :
					"没查到专家列表。"
				);
			}

			// ── V1.8 专家会话命令 ─────────────────────────────────────────────────
			/** 列出会话：「列出会话」「有哪些会话」「专家会话」「看看会话」。 */
			const SESSION_LIST_RE = /(列出|查看|看看|显示|报一下|说下|有哪些|有些什么|多少个?)\s*(专家)?\s*会话|专家会话列表|会话列表/;
			/** 开新会话：「给小因开个会话」「新建小因会话」「小因开新会话」。 */
			const SESSION_CREATE_RE = /(?:给\s*(.+?)\s*)?(?:新建|新开|开个|开一个|开|创建)\s*(?:一个)?\s*(.+?)\s*(?:的)?\s*新?会话/;
			/** 切换会话：「切换到小因会话」「用小因的会话2」「切小因会话」。 */
			const SESSION_SWITCH_RE = /(?:切换|切到|切|改用|用)\s*(?:到)?\s*(.+?)\s*(?:的)?\s*会话\s*([0-9一二三四五六七八九十]+)?/;
			/** 关闭会话：「关闭小因会话」「删掉小因的会话2」。**注意：关闭 = 删除**。 */
			const SESSION_CLOSE_RE = /(?:关闭|关掉|删掉|删除|移除)\s*(?:那个)?\s*(.+?)\s*(?:的)?\s*会话\s*([0-9一二三四五六七八九十]+)?/;
			/**
			 * V2.4 需求④：改会话状态（活跃 / 挂起 / 完结）。
			 *
			 * 与「关闭」是两件事：关闭把会话从列表里删掉；状态是**保留**会话只换标记。
			 * 用户两种语序都要认，所以有"前置动词"和"后置动词"两条正则：
			 *   - 前置：「挂起小因的会话2」「完结基因会话」
			 *   - 后置：「把小因的会话2设为挂起」「基因的会话改成活跃」
			 *
			 * ## 后置动词为什么是**可选**的
			 *
			 * 「设为/改成/标记为」不是必然出现的 —— 中文里更短的说法是
			 * 「把小因的会话3挂起」「请把小因的会话2完结」，状态词**本身就是动词**。
			 * 原先把中间动词写成必需的，这三种自然语序全部落空（解成 null 或掉到
			 * 别的 kind）。可选化之后统一由第三组拿状态词。
			 *
			 * ## 尾锚为什么必须有
			 *
			 * 中间动词可选后，「小因的会话完成了吗」这类**疑问句**会撞上「完成」→
			 * 误判成"标完结"。所以状态词后只允许空白与标点收尾。
			 */
			const SESSION_STATUS_PRE_RE = /(?:请|麻烦|帮我|帮忙|给我)?\s*(激活|启用|恢复|挂起|暂停|完结|结束|归档)\s*(?:掉|一下|下)?\s*(?:那个)?\s*(.+?)\s*(?:的)?\s*会话\s*([0-9一二三四五六七八九十]+)?/;
			const SESSION_STATUS_POST_RE = /(.+?)\s*(?:的)?\s*会话\s*([0-9一二三四五六七八九十]+)?\s*(?:设为|设成|改成|改为|标记为|标记成|变成)?\s*(激活|活跃|启用|恢复|挂起|暂停|完结|结束|归档|完成)[\s，。!！?？、;；]*$/u;

			/** 状态词 → 内部状态值。 */
			const STATUS_WORDS = {
				激活: "active", 活跃: "active", 启用: "active", 恢复: "active",
				挂起: "suspended", 暂停: "suspended",
				完结: "finished", 结束: "finished", 归档: "finished", 完成: "finished",
			};

			/** 中文数字转阿拉伯数字（会话序号用）。 */
			function cnNumber(text) {
				const s = String(text ?? "").trim();
				if (/^[0-9]+$/.test(s)) return Number(s);
				const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
				if (s in map) return map[s];
				return 0;
			}

			/**
			 * 解析一条专家会话命令（V1.8；V2.4 加状态控制，纯函数）。
			 *
			 * 判定顺序很关键，**不能随意调换**：
			 *   1. `session-list` —— "列出会话" 里含"会话"，放后面会被别的正则吃掉；
			 *   2. `session-status` —— "挂起X会话" 与 "关闭X会话" 都是动词+会话，
			 *      但表述完全不同，先判状态（状态词很特征化），避免"完结"被当成"关闭"；
			 *   3. `session-close` —— 关闭 = **删除**，语义最重，要在"新建"之前判；
			 *   4. `session-switch` —— "切换到X会话"；
			 *   5. `session-create` —— 兜底："给X开个会话"。
			 *
			 * @param raw - 原始转录。
			 * @returns `{kind:"session-list"}` / `{kind:"session-create", expertLabel}` /
			 *   `{kind:"session-switch"|"session-close", expertLabel, index?}` /
			 *   `{kind:"session-status", expertLabel, index?, status}` / `null`。
			 */
			function parseSessionCommand(raw) {
				if (typeof raw !== "string") return null;
				const text = raw.trim();
				if (text === "") return null;

				// 列出会话优先。
				if (SESSION_LIST_RE.test(text)) return { kind: "session-list" };

				// 状态控制（需求④）。前置/后置两种语序都认。
				const postMatch = text.match(SESSION_STATUS_POST_RE);
				if (postMatch) {
					const label = cleanName(postMatch[1] ?? "");
					const status = STATUS_WORDS[postMatch[3] ?? ""];
					if (label !== "" && status !== undefined) {
						return { kind: "session-status", expertLabel: label, index: cnNumber(postMatch[2]) || 0, status };
					}
				}
				const preMatch = text.match(SESSION_STATUS_PRE_RE);
				if (preMatch) {
					const status = STATUS_WORDS[preMatch[1] ?? ""];
					// 第 2 组可能是专家名，也可能是"这位专家"之类的残留 —— cleanName 后为空就丢。
					let label = cleanName(preMatch[2] ?? "");
					if (label === "" || /^(个|一个|这位|那个|当前|现在的?)$/.test(label)) return null;
					if (status !== undefined) {
						return { kind: "session-status", expertLabel: label, index: cnNumber(preMatch[3]) || 0, status };
					}
				}

				// 关闭/切换要放在"新建"之前判（"关闭X会话"不该被开会话正则吃）。
				const closeMatch = text.match(SESSION_CLOSE_RE);
				if (closeMatch) {
					const label = cleanName(closeMatch[1] ?? "");
					if (label === "") return null;
					return { kind: "session-close", expertLabel: label, index: cnNumber(closeMatch[2]) || 0 };
				}
				const switchMatch = text.match(SESSION_SWITCH_RE);
				if (switchMatch) {
					const label = cleanName(switchMatch[1] ?? "");
					if (label === "") return null;
					return { kind: "session-switch", expertLabel: label, index: cnNumber(switchMatch[2]) || 0 };
				}
				const createMatch = text.match(SESSION_CREATE_RE);
				if (createMatch) {
					// "给X开个会话" → group1=X, group2 可能是"会话"残留；"新建X会话" → group2=X。
					let label = cleanName(createMatch[1] ?? "");
					if (label === "" || /^(个|一个)$/.test(label)) label = cleanName(createMatch[2] ?? "");
					if (label === "" || /(会话|专家)/.test(label)) return null;
					return { kind: "session-create", expertLabel: label };
				}
				return null;
			}

			/** 会话命令的结果播报。 */
			function formatSessionSpeech(result, kind) {
				if (result?.ok === true) return result.speech ?? "好了。";
				const error = String(result?.error ?? "");
				const map = {
					"worker-not-found": "没找到这位专家，请说清楚专家名字。",
					"session-not-found": "没找到这个会话。",
					"session-limit-reached": "这位专家的会话太多了，先关掉一个再开。",
					"last-session": "这是最后一个会话，得留一个。",
					"invalid-status": "状态只支持活跃、挂起、完结三种。",
					"session-agent-unavailable": "这个会话的实例还没就绪，稍等一下再派任务，或者先激活另一个会话。",
					"task-empty": "没听清任务内容，请再说一遍。",
				};
				return map[error] ?? (
					kind === "session-create" ? "没开成会话，请按「给专家名开个会话」再说一遍。" :
					kind === "session-switch" ? "没切成，请说清楚专家和会话序号。" :
					kind === "session-close" ? "没关成，请说清楚要关哪个会话。" :
					kind === "session-status" ? "没改成功，请说「把某专家的会话设为挂起」这样。" :
					"没查到会话。"
				);
			}

			__exports({ deriveExpertId, parseExpertCommand, formatCommandSpeech, parseSessionCommand, formatSessionSpeech });
		});

		__def("core/instance.js", (__exports, __req) => {
			/**
			 * 控制器单例。
			 *
			 * ## 为什么用模块级单例而不是 Cordis 服务
			 *
			 * 语音控制器需要被两处访问：槽里的 React 组件（渲染状态）与
			 * 全局快捷键（监听键盘）。它们分属不同 fiber，用一个模块级引用最直接。
			 * 若走 `ctx.reflect.provide`，就得处理"消费者早于提供者"的时序，
			 * 对一个自包含插件来说是多余复杂度。
			 *
			 * 插件卸载时 `clearController()` 会清掉引用，React 组件那边读到 `null`
			 * 会直接不渲染，不会访问到已释放的引擎。
			 */

			const { asrStatus, tasks: fetchTasks } = __req("core/runtime.js");
			const { bargeMinChars, BARGE_CUES, BARGE_INTENTS } = __req("core/barge-policy.js");

			/** 当前控制器。 */
			let current = null;

			/**
			 * 设置控制器。
			 *
			 * 附带一个**开发调试钩子** `globalThis.__xfvDebug`：`ask(text)` 直接把指令
			 * 送进语音会话（跳过 ASR，但走完整的润色→prompt→事件→状态机链路），
			 * `snapshot()` 取当前状态。真浏览器验证（tools/cdp-probe.mjs）靠它做
			 * 端到端断言 —— 生产环境不删也没关系：它只暴露本来就要走公开 API 的
			 * 两个方法，且 `ask` 前必须已有一次用户手势（音频上下文解锁）。
			 *
			 * ## 排障三件套
			 *
			 * 语音链路最难查的是"症状指向错误方向"的故障（例如**回答念出来了、
			 * 界面却同时挂着一条报错**）。所以除了状态快照，另外暴露三条只读诊断线：
			 *
			 * | 钩子 | 回答的问题 |
			 * |---|---|
			 * | `prompts()` | `prompt()` 的原始返回是什么（提交到底被接受没有） |
			 * | `fails()` | 最近几次错误的**调用来源栈**（是谁调的 `fail()`） |
			 * | `hydration()` | 事件窗口的水合状态（历史是不是被当成新事件了） |
			 *
			 * 这三条一起看才能定案：只看状态会以为是"提交被拒"，
			 * 实际可能是"提交成功、但旧历史被重放"。全部只读、异常不外抛。
			 * @param controller - 语音控制器实例。
			 */
			function setController(controller) {
				current = controller;
				// 状态迁移轨迹。只读、有界（50 条）。
				//
				// 为什么需要它：状态迁移是**转瞬即逝**的。靠外部轮询快照去判断
				// "刚才是不是经过 speaking"，会在播报很短时整段漏掉 —— 于是
				// "播报期其实停在 thinking"这种 bug 能侥幸通过测试（真机上已经踩过）。
				// 记录轨迹后，"思考→播报→待机"这条链路可以被**确定性地**断言。
				const trace = [];
				controller.machine.subscribe((to, from, event) => {
					trace.push(`${from}>${to}:${event}`);
					if (trace.length > 50) trace.shift();
				});
				if (typeof globalThis !== "undefined") {
					globalThis.__xfvDebug = {
						// 复刻真实链路的前置状态：standby 先唤醒、off 先启动，
						// 否则状态机停在待机，COMMAND 迁移不生效。
						ask: async (text) => {
							const status = controller.getSnapshot().status;
							if (status === "off") controller.start();
							else if (status === "standby" || status === "sleeping") controller.wake();
							return controller.runCommand(String(text ?? ""));
						},
						steer: (text) => controller.session?.steer(String(text ?? "")),
						wake: () => controller.wake(),
						/**
						 * 模拟识别器产出一个**片段**（走真实的 `handleFinal`，含回声抑制
						 * 与轮次门槛）。`ask` 是"绕过识别直接提交"，`feed` 是"识别到了一段
						 * 话"—— 验证"静音满阈值才提交"必须用后者，因为门槛就在这条路径上。
						 */
						feed: (text) => controller.handleFinal(String(text ?? "")),
						/**
						 * 把一条**真实形状的会话事件**推进真实入口（`VoiceSession.handleEvent`）。
						 *
						 * ## 为什么必须有它
						 *
						 * 提问旁听的**主路径是事件流**，而单测里 `observeEvent` 是我直接调的
						 * —— 绕过了 `VoiceSession`。只测 `observeEvent` 等于"模块是对的，
						 * 但可能压根没被调用"，本项目已经栽过一次（`TurnGate` 没被
						 * `handleFinal` 调用，类单测照样全绿）。
						 *
						 * 这条与 `feed()` 是同源思路：`feed()` 走真实 `handleFinal`，
						 * `feedEvent()` 走真实 `handleEvent`。两者都**不许绕过接线层**。
						 *
						 * 注意：`tool/call` 事件在 `handleEvent` 里只触发提问旁听那一条
						 * （`switch` 里没有它的分支），所以喂进去不会污染 turn 状态。
						 *
						 * @param event - 会话事件（形状 `{ type, seq, time, data }`）。
						 * @returns 喂完之后问答桥的诊断快照（便于一步断言计数）。
						 */
						feedEvent: (event) => {
							controller.session.handleEvent(event);
							return controller.questions.inspect();
						},
						/** 立即提交当前这一轮（等同单击语音球），返回是否真的提交了。 */
						submit: () => controller.submitTurn(),
						/**
						 * 模拟"agent 回完话，回答落地"——直接走 `handleTurnEnd` 的**主路径**
						 * （`AGENT_MESSAGE` → 播报 → `SPEAK_END`）。
						 *
						 * ## 为什么必须单独有这么一个钩子
						 *
						 * 真机上跑回环时，`turn/end` 的 text 常常是**空的**：模型没配好、
						 * 或这一轮只调了工具。空文本走的是另一条分支（`notice` + `REPLY`），
						 * 于是"播报期归错状态"这个 bug **在真机上一条断言都碰不到** ——
						 * 它藏那么久的直接原因就是这个。要确定性地覆盖主路径，只能直接
						 * 把一段有文字的 turn/end 送进去。
						 *
						 * @param text - 回答文本。
						 * @returns 播报完成后 resolve。
						 */
						turnEnd: (text) =>
							controller.handleTurnEnd({ text: String(text ?? ""), reason: null, turn: null }),
						/**
						 * 直接把状态机拨到某个状态（**仅测试用**，不触发订阅者）。
						 *
						 * ## 为什么需要
						 *
						 * 要复现"回答落地时正处在思考中"这个场景，本来得先真的提交一轮、
						 * 等状态进 `thinking`。但真机上那一轮会**同时**产生一个空文本的
						 * `turn/end`（模型没配好、或只调了工具），它会抢先走完
						 * `reply → speak-end`，把状态带离 `thinking` —— 断言于是变成
						 * 一场和真实事件流的赛跑，偶发假失败。
						 *
						 * 把状态直接摆好再喂回答，可以**确定性地**只测控制器这一段接线，
						 * 不掺进会话层。会话层到控制器的那段接线由既有流程覆盖，各测各的。
						 *
						 * @param state - 目标状态名（`STATES` 里的值）。
						 * @returns 拨好之后的状态。
						 */
						forceState: (state) => {
							controller.machine.state = String(state ?? "");
							return controller.machine.get();
						},
						snapshot: () => controller.getSnapshot(),
						/**
						 * 用一段合成静音 WAV 走**当前引擎的实际识别链**，返回结果或异常。
						 *
						 * 为什么需要：`/asr/status` 与 `speech()/ears()` 只证明"模型/探测
						 * 可用"，证明不了"说话时真的调到了内置 API"。V2.1 曾因构造时序
						 * 把 recognizer 的 via 快照成 remote，探测字段全绿但一说话就抛
						 * speech-unavailable —— 只有真喂一段音频才抓得住这种漂移。
						 *
						 * @param seconds - 静音时长（默认 1 秒）。
						 * @returns `{ engine, via, ok, text?, error? }`，异常不外抛。
						 */
						feedAudio: async (seconds = 1) => {
							const engineName = controller.getSnapshot().engine;
							const via = engineName === "sensevoice" ? controller.speechVia : engineName === "ears" ? controller.earsVia : "-";
							try {
								const frames = Math.max(1, Math.round(16000 * (Number(seconds) > 0 ? Number(seconds) : 1)));
								const wav = new Uint8Array(44 + frames * 2);
								const view = new DataView(wav.buffer);
								const ascii = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
								ascii(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); ascii(8, "WAVE");
								ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
								view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
								view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
								ascii(36, "data"); view.setUint32(40, frames * 2, true);
								const text = await controller.engine.recognize(new Blob([wav], { type: "audio/wav" }));
								return { engine: engineName, via, ok: true, text: text ?? "" };
							} catch (error) {
								return { engine: engineName, via, ok: false, error: error?.message ?? String(error) };
							}
						},
						/**
						 * 状态迁移轨迹（最近的 `旧>新:事件` 列表）。
						 *
						 * 判"播报期到底停在哪个状态"必须看它 —— 轮询快照会漏掉短促的
						 * 中间状态，"播报归错状态"这类 bug 正是这样躲过测试的。
						 * @param count - 取尾部多少条（默认全部，最多 50）。
						 */
						trace: (count) => (typeof count === "number" && count > 0 ? trace.slice(-count) : trace.slice()),
						/** 最近几次错误的调用来源（排障"念出来了却又报错"）。 */
						fails: () => controller.failLog ?? [],
						/** 最近几次 `prompt()` 的原始返回（排障"提交到底被接受没有"）。 */
						prompts: () => controller.session?.promptLog ?? [],
						/**
						 * 轮次门槛状态（排障"说了半天没反应 / 提交太早"）。
						 *
						 * `pending=false` 且 `fragments=0` 却"感觉说了话"，
						 * 通常是那几句被回声抑制吃掉了 —— 对照 `echo()` 看。
						 */
						turn: () => controller.turnGate?.inspect() ?? null,
						/**
						 * 设置面板「停止时长」的动作钩子（真机探针走真实 setter，不绕过接线）。
						 * @returns 实际生效的阈值（毫秒）。
						 */
						setStopDuration: (ms) => controller.setStopSilence(ms),
						/** 停止时长诊断面：有效值 / 用户偏好 / 宿主基准值，三者分开才看得出覆盖关系。 */
						stopDuration: () => ({
							effectiveMs: controller.stopSilenceMs ?? null,
							preferenceMs: controller.stopSilencePreference ?? null,
							baseMs: controller.baseSilenceMs ?? null,
						}),
						/** 回声抑制状态：`suppressed` 大于 0 说明确实拦下了自说自话。 */
						echo: () => controller.echoGuard?.inspect() ?? null,
						/** AEC 声学回声消除与尾音闸状态（NLMS / 回声包络 / 拦截帧数）。 */
						aec: () => controller.aec?.inspect() ?? null,
						/**
						 * V2.6 文本级打断诊断面（名字避开既有的 `interrupt` 动作）。
						 * `armRemainingMs` 大于 0 表示还在 500ms 武装延迟内。
						 */
						bargeInfo: () => ({
							enabled: controller.bargeEnabled(),
							status: controller.machine.get(),
							wanted: controller.engine?.wanted ?? null,
							armRemainingMs: Math.max(0, (controller.bargeArmUntil ?? 0) - Date.now()),
							spokenChunks: (controller.spokenChunks ?? []).map((row) => row.text),
							log: (controller.bargeLog ?? []).slice(),
							/**
							 * V2.7（需求：容易被环境打断）诊断字段。
							 *
							 * `minChars` 是**生效**的打断字数下限（配置值或内置默认 4）。
							 * 必须摊开：门槛是这次修缺陷的核心旋钮，而"配了没生效"
							 * 在本项目是有前科的（`readConfig()` 白名单漏挂 → 参数静默
							 * 失效，判据 `!== false` 还碰巧成立）。
							 *
							 * `rejected` 是**被门槛挡下**的片段流水（最近 12 条）。
							 * 它与上面的 `log`（真的打断了）回答的是**相反**的问题，
							 * 合并会让"环境噪声频繁打断"与"真插话被挡住"两种相反故障
							 * 看起来一模一样 —— 而"被挡"在界面上完全不可观测。
							 */
							minChars: bargeMinChars(controller.config),
							/**
							 * V2.8：生效的豁免词表。用户实测报「打不断」时，第一件要问的
							 * 就是"我说的那句话在不在豁免表里" —— 表内容不摊开，
							 * 就只能靠离线跑判据，真机上没法确认。
							 */
							cues: BARGE_CUES.slice(),
							intents: BARGE_INTENTS.slice(),
							rejected: (controller.bargeRejectedLog ?? []).slice(),
						}),
						/** V2.6 话头快照：排障"说了继续却没接上"到底是没存还是没读。 */
						threadInfo: () => ({
							scope: controller.threadScope(),
							snapshot: controller.threadMemory?.load(controller.threadScope()) ?? null,
							resumeHint: controller.getSnapshot().resumeHint ?? "",
						}),
						/**
						 * V2.8：识别子进程预热诊断面（用户反馈②「语音接收慢、前几句会漏」）。
						 *
						 * ## 为什么必须能观测
						 *
						 * 预热的收益是"少等 2.8s"，而它的失败在用户侧**完全无感** ——
						 * 失败与成功都是"能识别，只是首句慢"。没有这条流水，
						 * "接线断了（根本没发请求）"与"发了但宿主失败"与"跑通了"三者
						 * 在真机上无法区分。`log` 里每条带 `ms`，可直接对照冷启动基准。
						 *
						 * `warmAsr()` 也作为**动作钩子**暴露：探针走真实调用路径，
			                 * 而不是伪造一条流水（伪造流水会让接线变异抓不住）。
						 */
						asrWarm: () => ({
							engine: controller.getSnapshot().engine ?? null,
							log: (controller.asrWarmLog ?? []).slice(),
						}),
						/** 动作钩子：立刻预热一次（走真实 `warmAsr()`）。 */
						warmAsr: (engine = "") => controller.warmAsr(String(engine ?? "")),
						/**
						 * 测试缝：模拟"已经念到第 1 句"，不等待真实 TTS。
						 * 只写播报光标，不改状态机 —— 打断判据仍走真实 `handleFinal`。
						 */
						seedSpokenChunk: (fullText, chunkText = fullText) => {
							controller.currentSpeechFullText = String(fullText ?? "");
							controller.spokenChunks = [];
							controller.recordSpokenChunk(String(chunkText ?? ""), 0);
							return controller.spokenChunks.map((row) => row.text);
						},
						/**
						 * 测试缝：直接取一次续话提示（走真实 `takeResumeHint`，会消费快照）。
						 * 用它把"快照存在"与"提示真的接进润色上下文"两段分开验证。
						 */
						resumeHintFor: (text) => controller.takeResumeHint(String(text ?? "")),
						/**
						 * dsh-ears 探测结论（排障"本地 Whisper 配了却不通"）。
						 *
						 * 为什么必须有这一条：`engine` 从 `ears` 掉到别的引擎时，
						 * 界面上球**照旧还在**、只是识别走了另一条路 —— 光看界面
						 * 完全看不出来。而"本地 Whisper 到底有没有接上"还要再分两层：
						 *
						 *   - `available`：`dshEars.transcribe` 通不通；
						 *   - `needsWav`：当前后端是不是**只吃 16 kHz PCM16 WAV** 的那种。
						 *
						 * 第二层是本项目最贵的一课：模型下好了、运行时也正常、
						 * 后端也选了本地 Whisper，但发出去的是 webm/opus，
						 * 宿主侧 `assertPcm16Wav` 直接拒 —— 报错还完全指不到"格式"。
						 * 留着这条，真机上一条断言就能确认"它知道该转 WAV"。
						 *
						 * @returns `{ available, needsWav, backends }`。
						 */
						ears: () => ({
							available: controller.earsAvailable,
							via: controller.earsVia,
							needsWav: controller.earsNeedsWav === true,
							backends: controller.earsBackends ?? [],
							// 各条取法的命中情况：命名空间取不到时靠它定位方向。
							paths: controller.earsPaths ?? [],
							// ctx 有没有那几个口：区分"没这个方法"与"服务还没注册上来"。
						shape: controller.earsShape ?? null,
					}),
					/**
					 * DSH 官方 speech 识别（SenseVoice）的探测结论（只读，供真机断言）。
					 *
					 * 与 `ears()` 同一思路：把可用性、语言清单、命名空间各取法的命中
					 * 情况摊开，才能区分"没装 bundle"与"装了但注册名不同 / 取太早"。
					 */
					speech: () => ({
						available: controller.speechAvailable === true,
						via: controller.speechVia,
						languages: Array.isArray(controller.speechLanguages) ? controller.speechLanguages.slice() : [],
						paths: Array.isArray(controller.speechPaths) ? controller.speechPaths : [],
					}),
					/**
					 * V2.1：直接问本插件的内置识别 API（绕过 remote 探测），供真机断言
					 * "两个外部插件都没装时，识别仍然可用"。
					 */
					localAsr: async () => {
						try {
							return await asrStatus();
						} catch (error) {
							return { available: false, error: String(error?.message ?? error) };
						}
					},
						/** 当前 ASR 偏好与生效引擎（真机验证 UI 选择持久化用）。 */
						asr: () => ({
							preference: controller.asrPreference ?? null,
							engine: controller.getSnapshot().engine,
						}),
						/**
						 * 切识别引擎（真机验证"换引擎后唤醒短档还在不在"）。
						 *
						 * V2.4.4 的报障就是这个：`swapEngine()` 建了新引擎，却只在
						 * **状态迁移**时下发过唤醒短档，于是新引擎拿常规档（2000 字节
						 * 下限）听「壹号」，短片段被静默丢掉。探针必须能主动触发这条路径。
						 */
						selectAsr: (engine, language) => controller.selectAsr(engine, language),
						/**
						 * V2.4.2 唤醒链路诊断面（真机断言"接线对了没有"）。
						 *
						 * ⚠️ 名字必须是 `wakeInfo` 而不是 `wake`：`wake()` 是**手动唤醒
						 * 动作钩子**（上面第 68 行），6 个既有冒烟/探针脚本都靠它把
						 * off → standby → active。第一版我把诊断面也叫 `wake`，直接
						 * 覆盖了动作钩子，结果所有脚本的"先唤醒"静默失效（拿回一个
						 * 对象而不是执行唤醒）—— 这类覆盖不会报错，只会让断言假绿/假红。
						 * 调试面新增字段一律先查同名。
						 *
						 * 纯单测只能证明 `findWake` / `HttpAsrEngine` 各自对，证不了
						 * controller 有没有在状态迁移时真的把档位切过去 —— 而这次报障
						 * 恰恰是「每一层单看都对，接起来唤不醒」。所以把这几个内部事实
						 * 摊开给探针读：
						 *   - `profile`：当前 VAD 档（wake / normal）；
						 *   - `keepWakeWord`：休眠常听是否开着；
						 *   - `wanted`：麦克风此刻是否开着；
						 *   - `preference`：localStorage 里存的开关（null = 没选过）。
						 */
						wakeInfo: () => ({
							status: controller.machine.get(),
							profile: controller.engine?.profile ?? null,
							keepWakeWord: controller.keepWakeWord,
							engineWanted: controller.engine?.wanted ?? null,
							preference: globalThis.localStorage?.getItem?.("xfv:v1:keep-wake-word") ?? null,
							word: controller.config.wake.word,
							aliases: controller.config.wake.aliases.slice(),
						}),
						/** 设置面板开关的透传（真机验证"关掉后休眠真关麦"）。 */
						setKeepWakeWord: (value) => controller.setKeepWakeWord(value),
						/**
						 * V2.4.7 唤醒应答诊断面（真机断言"喊完到底出没出声"）。
						 *
						 * 为什么必须有：本次报障的症状是「界面有字、耳朵没声」。只看
						 * `snapshot()` / `trace()` 都证明不了"播报器被调过" ——
						 * `speaker.speak()` 是异步的、还可能静默失败（无
						 * `speechSynthesis`、系统 TTS 被占用、音量归零）。把应答流水
						 * 摊开之后，三种完全不同的故障可以一步区分：
						 *   - 流水为空          → 唤醒分支压根没进（接线问题）；
						 *   - `action:"deduped"` → 进了但被去重吃掉（去重窗口太宽）；
						 *   - `action:"disabled"` → 用户把开关关了（配置问题）；
						 *   - `action:"error"`  → 播报器抛错（环境问题，带 message）。
						 * 只有 `action:"spoken"` 才是"真的调了播报器并正常返回"。
						 *
						 * ⚠️ 名字必须避开 `wake`（动作钩子），见上面 `wakeInfo` 的说明。
						 */
						wakeAck: () => ({
							log: controller.wakeAckLog.slice(),
							lastAt: controller.lastWakeAckAt,
							speaking: controller.wakeAckSpeaking === true,
							enabled: controller.config?.wake?.ackEnabled !== false,
							ackText: controller.config?.wake?.ackText ?? null,
						}),
						/**
						 * V2.4.8 工单确认闸诊断面（真机断言"到底有没有拦住直接派单"）。
						 *
						 * ## 为什么必须有
						 *
						 * 工单链路的失败方向**全是静默的**，而每一种的修法都不同：
						 *   - 流水为空               → 闸没生效（配置关了 / 接线漏了）；
						 *   - 只有 `asked` 没有下文  → 用户没答 / 答了但没被认出来；
						 *   - `superseded`           → 新指令把工单顶了（可能是设计如此，
						 *                              也可能是判据把"确认"误判成"未明确"）；
						 *   - `expired`              → 超时（也许时限太短）；
						 *   - `dispatched` 但没派成  → 派单层的问题（看 `error` / 委托日志）。
						 *
						 * 只看界面（面板上那行工单文字）区分不出这些 —— 工单从面板上
						 * 消失的时候，是"确认了"还是"作废了"看起来完全一样。
						 *
						 * ⚠️ 名字避开 `ask` / `feed` / `submit` 这些**动作钩子**（见
						 * `wakeInfo` 的长注释：曾因重名让 6 个脚本静默失效）。
						 */
						workOrder: () => ({
							pending: controller.workOrderView(),
							log: controller.workOrderLog.slice(),
							enabled: controller.config?.confirm?.enabled !== false,
							/**
							 * `confirm` 配置块**是不是真的到了客户端**。
							 *
							 * ## 为什么必须单独有一条
							 *
							 * `enabled: config?.confirm?.enabled !== false` 在配置**整块缺失**
							 * 时也返回 `true`（`undefined !== false` 成立）—— 也就是说
							 * "闸开着"这个结论在"宿主压根没下发配置"时**照样成立**。
							 * 真机探针因此拿到一条**假绿**：实际是 `readConfig()` 的合并
							 * 白名单漏了 `confirm`，各项参数全是 `null`，而"开关默认开"
							 * 那一条却始终是绿的（V2.4.8 实测如此）。
							 *
							 * `configured` 直接回答"配置块在不在"，把这条假绿堵掉。
							 */
							configured: controller.config?.confirm !== undefined && controller.config?.confirm !== null,
							timeoutMs: controller.config?.confirm?.timeoutMs ?? null,
							template: controller.config?.confirm?.template ?? null,
							maxTaskChars: controller.config?.confirm?.maxTaskChars ?? null,
							/** 是否正在念旁白（工单 / 作废回执）——"念了却没听见"要靠它区分。 */
							asideSpeaking: controller.asideSpeaking === true,
						}),
						/**
						 * V2.5 结果确认诊断面（真机断言"播报完到底有没有追问、认没认出来"）。
						 *
						 * ## 为什么必须有
						 *
						 * 与 `workOrder()` 同一条理由，但这条链路的**每一环都在浏览器**
						 * 而终点在宿主数据库 —— 断在哪一环，只看界面完全分不出：
						 *   - 流水为空            → 汇报压根没走 `drainInteractions`
						 *                           （或 `kind` 不是 `report`、或
						 *                           `tasks.announce=false`）；
						 *   - 只有 `dup`          → `announce` 到了但宿主说"不是第一次"
						 *                           （重复播报 —— 说明另一处也在调）；
						 *   - 只有 `announced`    → 追问念了，用户没答 / 答了没被认出；
						 *   - `unclear`           → 判据没认出那句表态（看 `matched`）；
						 *   - `expired`           → 10 分钟窗口过了（也许根本没人在）；
						 *   - `dropped`           → 状态迁走把它清了；
						 *   - `error`             → `announce`/`reply` 抛错（带 `message`）。
						 *
						 * ⚠️ 名字避开 `ask` / `feed` / `submit` / `wake` 这些**动作钩子**
						 * （见 `wakeInfo` 的长注释：曾因重名让 6 个脚本静默失效）。
						 */
						tasks: () => ({
							pending: controller.taskConfirmView(),
							log: controller.taskConfirmLog.slice(),
							/**
							 * 追问开关（配置整块缺失时 `!== false` **也成立** → 假绿）。
							 * 与 `workOrder().enabled` 同坑，所以下面配一条 `configured`。
							 */
							announce: controller.config?.tasks?.announce !== false,
							/**
							 * `tasks` 配置块**是不是真的到了客户端**。
							 *
							 * `readConfig()` 的白名单每加一个顶层配置块都要挂一行；
							 * 漏挂时客户端拿到 `undefined`，而 `announce !== false`
							 * 在 `undefined` 时**也成立** —— "追问开着"碰巧对、功能
							 * 看着正常，但 `confirmWindowMs` 静默退回 10 分钟兜底值。
							 * 这条专堵那个假绿（V2.4.8 的 `confirm.configured` 同款）。
							 */
							configured: controller.config?.tasks !== undefined && controller.config?.tasks !== null,
							confirmWindowMs: controller.config?.tasks?.confirmWindowMs ?? null,
							/** 是否正在念旁白（追问本身走 `speakAside`，不关麦）。 */
							asideSpeaking: controller.asideSpeaking === true,
						}),
						/**
						 * V2.7 本地规则库诊断面（真机断言"常用话到底有没有被本地接住"）。
						 *
						 * ## 为什么必须有
						 *
						 * 规则库命中时**完全不发网络请求**，而界面上看到的回复与
						 * "模型答的"长得一模一样。没有这条面，两件事都无从判断：
						 *   - 正向：那句「你好」是不是真的走了本地（而不是侥幸被模型答了）；
						 *   - 反向：**某句真指令是不是被规则库吞了**（最坏失败 ——
						 *     用户说了「你好，帮我查一下任务 7」，若判据退化成了子串包含，
						 *     它会被当问候回掉，用户真正的指令凭空消失，界面却看着正常）。
						 *
						 * `configured` 与 `workOrder()` / `tasks()` 同坑同解：`enabled`
						 * 的判据是 `!== false`，配置整块缺失时**也成立** → 假绿；
						 * 而用户显式设的 `enabled: false`（排查"是不是规则库吞了话"时
						 * 唯一的逃生口）若因白名单漏挂而失效，排查路径就被堵死了。
						 *
						 * ⚠️ 名字避开 `ask` / `feed` / `submit` / `wake` 这些**动作钩子**
						 * （见 `wakeInfo` 的长注释：曾因重名让 6 个脚本静默失效）。
						 */
						smallTalkInfo: () => ({
							enabled: controller.smallTalkEnabled(),
							configured: controller.config?.smallTalk !== undefined && controller.config?.smallTalk !== null,
							/** 命中流水（最近 12 条）：`id` / `matched` / `text`。 */
							log: (controller.smallTalkLog ?? []).slice(),
						}),
						/**
						 * V2.5 任务进度**现查**（需求 2 的排障入口）。
						 *
						 * ## 为什么这里必须是"动作"而不是纯读快照
						 *
						 * 需求 2 的进度**不走语音直答**（见 `runtime.js` 的 `tasks()` 注释：
						 * 用户的"那个报表到哪了"走正常指令链路进根助手，靠
						 * `registerTaskMemory` 注入的进度段回答）。所以"进度到底对不对"
						 * 在**语音链路上不可直接观测** —— 只能看它进了上下文之后模型
						 * 怎么答，而那是 LLM 的行为，探针断言不了。
						 *
						 * 这个入口把**宿主库里的真值**直接摊开，让探针能一步断言：
						 *   - `counts` 与 `items` 的条数是否自洽；
						 *   - 有没有卡在 `announced`（播报了但没人确认）的任务；
						 *   - `speech` 是不是一句能直接念的话（空串 = 没有未了结任务，
						 *     与"读库失败"必须区分得开 —— 后者会 503）。
						 *
						 * ⚠️ 名字避开 `ask` / `feed` / `submit` / `wake` 这些**动作钩子**
						 * （见 `wakeInfo` 的长注释：曾因重名让 6 个脚本静默失效）。
						 * `tasksInfo` 刻意与上面的 `tasks()`（纯读诊断）区分开。
						 *
						 * @returns `/tasks` 的原始响应；失败时返回 `{ ok:false, error }`。
						 */
						tasksInfo: async () => {
							try {
								return await fetchTasks();
							} catch (error) {
								return { ok: false, error: String(error?.message ?? error) };
							}
						},
						/**
						 * 需求变更：点名任务链路的自省（`pendingAppend` + 流水 + 直查）。
						 *
						 * ## 为什么必须有这条线
						 *
						 * 这条链路的失败方向**全是静默的** —— 用户说了"任务 7 追加：换成
						 * hg38"，而宿主可能因为判据没认出来回了 `none`（那句话被当成普通
						 * 指令派出去）、编号不存在、挂起了但没人点头、点头了但宿主拒绝
						 * 重派。界面上**一种都区分不出来**（用户只知道自己说了一句话，
						 * 然后什么也没发生）。
						 *
						 * `log` 是唯一能区分"没认出来"与"认出来了但没挂上"的证据。
						 *
						 * ## 名字避开既有钩子
						 *
						 * `tasks()` 已经存在（结果确认链路），所以这里叫 `taskRef()` ——
						 * 同名会**静默覆盖**（本项目踩过：一次重名让 6 个脚本失效）。
						 *
						 * @returns `{ pending, log, configured }`。
						 */
						taskRef: () => ({
							/** 正等用户点头的追加（`null` = 没有）。 */
							pending: controller.appendView(),
							/** 点名/追加流水（最多 20 条，见 `taskRefLog` 的注释）。 */
							log: controller.taskRefLog.slice(),
							/**
							 * `tasks` 配置块到了没有。与 `workOrder().enabled` 同坑：
							 * `enabled !== false` 在 `undefined` 时**也成立**，所以只读一个
							 * 布尔量分不出"功能开着"与"配置根本没下发"。
							 */
							configured: controller.config?.tasks !== undefined && controller.config?.tasks !== null,
							/** 追加核对窗口（毫秒）；null = 用了兜底值。 */
							confirmWindowMs: controller.config?.tasks?.confirmWindowMs ?? null,
						}),
						/**
						 * 识别流水（V2.4.4）：每段音频的字节数/耗时/原文/是否丢弃/是否命中。
						 *
						 * 为什么必须有：待机态不显示识别结果，"唤不醒"在界面上永远只有
						 * 一个表现。有了这条线才能区分「没录到」「被字节下限丢掉」
						 * 「识别成别的字」—— 三者修法完全不同。
						 */
						asrLog: () => controller.asrLog.slice(),
						/**
						 * 重新下发监听策略并回报结果（验证换引擎后唤醒短档还在不在）。
						 * @returns `{ listen, wake, profile }`。
						 */
						enginePolicy: () => {
							const policy = controller.syncEngineListening();
							return { ...policy, profile: controller.engine?.profile ?? null, engine: controller.snapshot?.engine ?? null };
						},
						/** 唤醒自检：录一段、走当前引擎识别、回报听到了什么。 */
						selfCheck: (ms) => controller.selfCheckWake(ms),
						/**
						 * 再探一次 dsh-ears（排障"时序竞争"用）。
						 *
						 * 为什么需要：`detectEars()` 在 `apply` 之后**只跑一次**，
						 * 探不到就永久降级。如果真相是"本插件 apply 早于 dsh-ears
						 * 注册服务"，那"晚点再探一次能探到"就是这个假设的直接证据
						 * —— 而这条证据靠 `snapshot()` 永远看不出来。
						 *
						 * @returns 重探后的引擎名与探测结论。
						 */
						retryEars: async () => {
							await controller.detectEars();
							return { engine: controller.getSnapshot().engine, ears: globalThis.__xfvDebug.ears() };
						},

						/**
						 * V1.7：当前状态快照（只读）。供真浏览器探针验证"命令是否被识别"
						 * —— routeVia / heard / lastReport 这些字段只在快照里，DOM 上不全有。
						 */
						snapshot: () => controller.getSnapshot(),

						// ── 跨会话（需求 ②）─────────────────────────────────────────
						//
						// 这四条都是控制器公开方法的**透传**，不额外暴露内部结构：
						// 验"切过去了"和"切完话真的进新会话"必须分开断言 ——
						// 前者只看 `sessionId`，后者要看 `prompts()` 里那条 prompt 的
						// 落点，而落点只能通过 `ask()` 真跑一轮才能确认。
						/** 列出可投喂的会话（本地投影，不发请求）。 */
						sessions: () => controller.listSessions(),
						/** 拉一次宿主最新列表（RPC）。 */
						refreshSessions: () => controller.refreshSessions(),
						/** 切到指定会话；返回是否成功。 */
						switchSession: (id) => controller.switchSession(String(id ?? "")),
						/** 新建会话并切过去；返回新 id 或 null。 */
						newSession: (options) => controller.newSession(options ?? {}),
						/** 切回常驻助手。 */
						backToAssistant: () => controller.backToAssistant(),
						/** 当前绑定的人类可读描述 + 原始 mode（断言用）。 */
						sessionTarget: () => ({
							...controller.session.describe(),
							mode: controller.session.mode,
							pinnedId: controller.session.pinnedId,
						}),
						// ── 提问应答（只做「模型提问」，不碰「工具审批」）──────────────
						//
						// 这几条让"念问题 → 语音作答 → 提交"能被真机验证。分开暴露
						// 而不是只给一个 `answer()`，是因为**每一步都可能单独坏**：
						// 桥没接上（`question()` 恒为 null）、匹配没命中（`tryAnswer`
						// 返回 false）、提交被拒（`submit` 的 reason）。合成一个方法的话，
						// 失败时只能看到"没生效"，不知道坏在哪一层。
						/** 当前等答的问题（`null` = 没有）。 */
						question: () => controller.getSnapshot().question,
						/**
						 * 问答桥是否已记下当前会话 id。
						 *
						 * 语义要读准：`attach(sessionId, binding)` **无条件**先记 `sessionId`
						 * 再去试投影，所以这条只说明"会话绑过了"，**不等于投影接上了**
						 * （投影在 `questionBridge().projectionAttached`）。
						 *
						 * 而"到底能不能收到问题"也**不看这两条** —— 主路径是事件流
						 * （`observeEvent`），它连 `attach` 都不需要。判"收到没有"要看
						 * `questionBridge()` 的 `known` / `announced`。
						 */
						questionsAttached: () => controller.questions.sessionId !== null,
						/**
						 * 问答桥的内部计数（排障"念不出来"到底是哪一层断的）。
						 *
						 * | 字段 | 含义 |
						 * |---|---|
						 * | `projectionAttached` | 投影是否接上（timed 模式才有意义） |
						 * | `known` | 事件流已发现的提问调用数 |
						 * | `announced` | 已播报的提问数 |
						 * | `answered` | 已提交作答数 |
						 * | `states` | 各 callId 的权威 state（只有 timed 投影会给） |
						 */
						questionBridge: () => controller.questions.inspect(),
						/**
						 * 把一段文本当成"对当前问题的回答"走一遍（**不发声、不改状态**）。
						 *
						 * 与 `ask()` 的区别：`ask()` 直接提交给模型；这条走
						 * `tryAnswerQuestion`（匹配 → 提交作答），用于验证匹配与提交。
						 * @param text - 模拟的识别文本。
						 * @returns 是否被当作回答处理。
						 */
						answerQuestion: (text) => controller.tryAnswerQuestion(String(text ?? "")),
						/**
						 * 最近一次"把文本当回答"的判定结果（排障"为什么没答上"）。
						 *
						 * `answerQuestion()` 只返回布尔，于是"没匹配上"和"匹配了但提交被拒"
						 * 在真机上**看起来一样** —— 本项目反复踩这个坑。这里把内部判定
						 * 摊开：`outcome` ∈ `no-question` / `no-match` / `multi-question` /
						 * `not-answerable` / `failed` / `submitted`。
						 * @returns `{ text, outcome, reason?, selected? }` 或 `null`。
						 */
						lastAnswerAttempt: () => controller.lastAnswerAttempt ?? null,
						/**
						 * 清掉"当前待答问题"（**仅测试用**）。
						 *
						 * 为什么需要：`answerWith` 读的是快照里的 `question`，喂过一条
						 * `tool/call` 之后它就非空了 —— 想测"无问题时如实报 `no-question`"
						 * 这条分支，就必须先能把它清掉。
						 */
						clearQuestion: () => {
							controller.patch({ question: null });
							return true;
						},
						/**
						 * 直接按选项作答（跳过文本匹配），用于验证提交链路本身。
						 * @param selected - 选项标签数组。
						 */
						answerWith: (selected) => {
							const current = controller.getSnapshot().question;
							if (current === null || current === undefined) return Promise.resolve({ ok: false, reason: "no-question" });
							const first = current.questions[0];
							if (first === undefined) return Promise.resolve({ ok: false, reason: "no-question" });
							return controller.questions.submit(current.callId, {
								answers: [{ id: first.id, selected: Array.isArray(selected) ? selected.map(String) : [] }],
							});
						},
						/**
						 * 模拟"助手刚念了一句话"，用于验证回声抑制。
						 * @param text - 刚播报的文本。
						 */
						remember: (text) => controller.echoGuard?.remember(String(text ?? "")),
						/**
						 * 事件窗口的水合状态（排障"历史被当成新事件")。
						 *
						 * 常驻 agent 的历史**不是**在 retain 时同步就位的：绑定时窗口可能
						 * 还是空的（水位线 = −1），随后历史整批灌入，于是旧的 `turn/end`
						 * 会被当成刚发生的事处理。
						 */
						hydration: () => {
							const session = controller.session;
							const binding = session?.binding;
							const snap = binding?.eventSource?.getSnapshot?.();
							const entries = snap?.entries ?? [];
							return {
								bindEntryCount: session?.bindEntryCount ?? null,
								cursorAtBind: session?.cursorAtBind ?? null,
								boundAt: session?.boundAt ?? null,
								floorTime: session?.floorTime ?? null,
								skippedHistory: session?.skippedHistory ?? null,
								cursorNow: session?.cursor ?? null,
								entryCountNow: entries.length,
								snapshotKeys: snap === null || typeof snap !== "object" ? null : Object.keys(snap),
								snapshotMeta: snap === null || typeof snap !== "object" ? null : safeMeta(snap),
							};
						},
						/**
						 * 事件窗口的原始条目（`seq` / `time` / `type`）。
						 *
						 * 用来判定"事件自带的 `time` 是不是可靠的过去/现在分界"：
						 * 若历史事件的 `time` 一律早于 `boundAt`，就可以用 `time` 做水位线，
						 * 不必依赖"绑定时窗口里有没有东西"这个不可靠的前提。
						 * @param count - 取尾部多少条（默认 60）。
						 */
						rawWindow: (count) => {
							const binding = controller.session?.binding;
							const entries = binding?.eventSource?.getSnapshot?.()?.entries ?? [];
							const limit = typeof count === "number" && count > 0 ? count : 60;
							return entries
								.slice(-limit)
								.filter((entry) => entry?.type === "event")
								.map((entry) => ({
									seq: entry.event?.seq ?? null,
									time: entry.event?.time ?? null,
									type: entry.event?.type ?? null,
									timeType: typeof entry.event?.time,
								}));
						},
						/**
						 * 播报账本（需求②）：已播到哪、记住了哪些内容、是不是真落盘了。
						 *
						 * ## 为什么必须暴露这条
						 *
						 * "刷新后不再重复播报"这件事**只有跨会话才观察得到** —— 单测里
						 * 建两次控制器可以覆盖逻辑，但真机上"到底有没有写进 localStorage"
						 * （隐私模式 / 配额满 / 被别的插件清了）只能靠这条看。
						 * `persistent: false` 就是那类静默降级的直接证据。
						 *
						 * @returns `{ ledger, seq }`。
						 */
						playback: () => ({
							ledger: controller.ledger?.snapshot?.() ?? null,
							seq: controller.seqWatermark?.snapshot?.() ?? null,
							interactionCursor: controller.interactionCursor ?? null,
							reportCursor: controller.reportCursor ?? null,
							interactionsAvailable: controller.interactionsAvailable === true,
						}),
						/**
						 * 清掉播报账本（**仅测试用**）：让"首次打开"这条路径可复现。
						 * @returns 清完之后的账本快照。
						 */
						resetPlayback: () => {
							controller.ledger?.clear?.();
							controller.seqWatermark?.clear?.();
							controller.interactionCursor = undefined;
							controller.reportCursor = undefined;
							controller.cursorSeeded = false;
							return globalThis.__xfvDebug.playback();
						},
						// 最近 40 条会话事件（type + 摘要），排障 turn 为何空转用。
						// 注意事件负载在 `data` 下（见 session.js handleEvent 的说明）。
						events: () => {
							const binding = controller.session?.binding;
							const snap = binding?.eventSource?.getSnapshot?.();
							const entries = snap?.entries ?? [];
							return entries
								.slice(-40)
								.filter((entry) => entry?.type === "event")
								.map((entry) => {
									const event = entry.event;
									const payload = event?.data !== null && typeof event?.data === "object" ? event.data : event;
									const brief =
										event?.type === "assistant/message"
											? `text=${(payload?.message?.content ?? [])
													.filter((block) => block?.type === "text")
													.map((block) => block.text)
													.join(" ")
													.slice(0, 120)}`
											: event?.type === "turn/end"
												? `reason=${JSON.stringify(payload?.reason ?? null)}`
												: event?.type?.startsWith("agent/inbox")
													? `data=${JSON.stringify(payload).slice(0, 400)}`
													: "";
									return `${event?.seq} ${event?.type} ${brief}`.trim();
								});
						},
					};
				}
			}

			/** 取控制器（可能为 `null`）。 */
			function getController() {
				return current;
			}

			/**
			 * 取事件窗口快照里与"水合进度"相关的浅层字段（只读、防异常、限长）。
			 * @param snapshot - `getSnapshot()` 的返回。
			 * @returns 精简后的键值（值一律转成字符串或数字）。
			 */
			function safeMeta(snapshot) {
				const meta = {};
				for (const key of Object.keys(snapshot)) {
					if (key === "entries") continue;
					const value = snapshot[key];
					const type = typeof value;
					meta[key] = type === "string" || type === "number" || type === "boolean" ? value : type;
				}
				return meta;
			}

			/** 清除引用（插件卸载时调用）。 */
			function clearController() {
				current = null;
				if (typeof globalThis !== "undefined" && "__xfvDebug" in globalThis) {
					delete globalThis.__xfvDebug;
				}
			}

			__exports({ setController, getController, clearController });
		});

		__def("core/ledger.js", (__exports, __req) => {
			/**
			 * 播报水位（客户端持久化）—— 需求②：让助手记住"已经播报到哪个位置"。
			 *
			 * ## 这一层解决什么
			 *
			 * 真机症状：助手前面汇报过的内容，**再次打开页面时又播报一遍**。
			 *
			 * 根因是水位**全在内存里**，刷新即归零：
			 *
			 * | 水位 | 位置 | 刷新后 |
			 * |---|---|---|
			 * | `interactionCursor` | controller | 归零 → 首帧种子 |
			 * | `reportCursor` | controller | 归零 → 首帧种子 |
			 * | `cursor`（会话 seq） | session | 归零 → 靠 `floorTime` 兜 |
			 * | `announced`（提问） | QuestionBridge | 归零 → 投影重放就重念 |
			 *
			 * 而服务端的队列（`reportQueue` / `interactionQueue`）**活在宿主进程里**，
			 * 页面刷新不会清空它。两条合起来就是"用户刷新一次，听到一遍旧的"。
			 *
			 * ## 为什么"首帧 seed 成 latest"不够
			 *
			 * 现有实现就是靠首帧 `after=latest` 跳过历史的。它挡得住"整批历史涌入"，
			 * 但有两个洞：
			 *
			 *   1. **同一毫秒 / 游标回退**：`latest` 只对齐到"服务端当前游标"，
			 *      而服务端游标是 `max(Date.now(), …)` —— 刷新发生在两次播报之间时，
			 *      已经把上次播报过的条目重新纳入增量窗口（真机上见过的表现是
			 *      "最后一条汇报又念一遍"）；
			 *   2. **降级双通道**：`/reports` 与 `/interactions` 是同一条汇报的两个
			 *      端点。首帧两端各拉一次，谁先到谁念 —— 于是同一条汇报有可能被念两遍
			 *      （代码里那句 `if (this.interactionsAvailable) return` 只在**第二轮**
			 *      之后才生效）。
			 *
			 * 所以这里做两件更硬的事：
			 *
			 *   - **持久化游标**（毫秒水位，跨刷新、跨 DSH 重启有效，因为是墙钟）；
			 *   - **持久化"已播过的 key 集合"** —— 同一条互动（按 `kind + key` 认）
			 *     无论从哪条通道、被投递几次，一辈子只播一次。
			 *
			 * ## 追补窗口
			 *
			 * 光有游标会带来反问题：用户关页面一整天，回来时水位停在一整天前，
			 * 服务端那 200 条队列会被一次性念完 —— 比重复播报更糟。
			 * 所以带一个**追补窗口**（默认 10 分钟）：比这个窗口老的条目**记账但不播**
			 * （游标照常推进），只有窗口内的才真念出来。
			 *
			 * ## 存储要有兜底
			 *
			 * `localStorage` 在隐私模式、配额满、非浏览器环境里都可能抛。任何一次
			 * 读写异常都不能让语音链路崩掉，所以 `createSafeStorage` 把全部操作包住，
			 * 失败时退化成**内存实现**（功能降级到"本次会话内有效"，绝不影响出声）。
			 */

			/** 存储键前缀（带版本号，将来换结构时不会读到老格式）。 */
			const PREFIX = "xfv:v1:";

			/**
			 * 追补窗口默认值（毫秒）。
			 *
			 * 10 分钟是"用户去倒了杯水回来"的量级：这个范围内的内容多半还没听到，
			 * 补播有价值；再老的补播就是噪音了（而且服务端队列本来也留不了那么久）。
			 */
			const CATCHUP_WINDOW_MS = 10 * 60 * 1000;

			/** 已播 key 的记忆条数上限（防止 localStorage 无界增长）。 */
			const LEDGER_LIMIT = 200;

			/** 游标合理性上限：超过"现在 + 5 分钟"的游标一律视为损坏。 */
			const CURSOR_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

			/**
			 * 纯内存的键值存储（`localStorage` 不可用时的兜底）。
			 *
			 * 有意做成与 `localStorage` 同形状（`getItem` / `setItem` / `removeItem`），
			 * 这样"有没有持久化"这件事对上层完全透明 —— 上层不需要写两条分支。
			 *
			 * @returns 存储对象。
			 */
			function memoryStorage() {
				const map = new Map();
				return {
					getItem: (key) => (map.has(key) ? map.get(key) : null),
					setItem: (key, value) => {
						map.set(key, String(value));
					},
					removeItem: (key) => {
						map.delete(key);
					},
				};
			}

			/**
			 * 取一个**不会抛**的存储。
			 *
			 * `localStorage` 的存在性本身就可能抛（某些环境的 `window` 代理），
			 * 所以连"取它"都要包在 try 里。拿不到就用内存实现。
			 *
			 * @param raw - 候选存储（默认 `globalThis.localStorage`）。
			 * @returns `{ storage, persistent, reason }`。
			 */
			function resolveStorage(raw) {
				let candidate = raw;
				if (candidate === undefined) {
					try {
						candidate = globalThis.localStorage ?? undefined;
					} catch {
						candidate = undefined;
					}
				}
				if (
					candidate !== undefined &&
					candidate !== null &&
					typeof candidate.getItem === "function" &&
					typeof candidate.setItem === "function"
				) {
					return { storage: candidate, persistent: true, reason: "" };
				}
				return { storage: memoryStorage(), persistent: false, reason: raw === undefined ? "no-local-storage" : "storage-unusable" };
			}

			/**
			 * 创建带容错与 JSON 编解码的存储门面。
			 *
			 * @param raw - 候选存储。
			 * @returns `{ read(key, fallback), write(key, value), drop(key), persistent, reason }`。
			 */
			function createSafeStorage(raw) {
				const { storage, persistent, reason } = resolveStorage(raw);
				return {
					/**
					 * 读一个 JSON 对象。
					 * @param key - 键。
					 * @param fallback - 读不到/坏了时的返回值。
					 * @returns 解析结果或 `fallback`。
					 */
					read(key, fallback) {
						try {
							const text = storage.getItem(key);
							if (typeof text !== "string" || text === "") return fallback;
							const parsed = JSON.parse(text);
							return parsed === null || typeof parsed !== "object" ? fallback : parsed;
						} catch {
							// 坏数据（用户手改 / 跨版本残留）当作"没有"，不抛。
							return fallback;
						}
					},
					/**
					 * 写一个 JSON 对象。
					 * @param key - 键。
					 * @param value - 值。
					 * @returns 是否写入成功。
					 */
					write(key, value) {
						try {
							storage.setItem(key, JSON.stringify(value));
							return true;
						} catch {
							// 配额满 / 隐私模式：记账失败不该影响播报本身。
							return false;
						}
					},
					/**
					 * 删除一个键。
					 * @param key - 键。
					 */
					drop(key) {
						try {
							storage.removeItem(key);
						} catch {
							// 删不掉也无所谓（下次读到坏值会走 fallback）。
						}
					},
					persistent,
					reason,
				};
			}

			/**
			 * 生成一条互动的"身份"（用于跨刷新去重）。
			 *
			 * 优先用服务端给的原生 id（汇报的 `key`/`jobId`、审批的 `id`、
			 * 提问的 `callId`）—— 那些是服务端保证唯一的东西。都没有时才退回
			 * 文本哈希，这样至少"同一句话不会念两遍"。
			 *
			 * @param entry - 互动条目。
			 * @returns 稳定字符串（空条目返回空串）。
			 */
			function entryIdentity(entry) {
				const kind = String(entry?.kind ?? "");
				const key = String(entry?.key ?? entry?.jobId ?? entry?.callId ?? "").trim();
				if (key !== "") return `${kind}:${key}`;
				const speech = String(entry?.speech ?? "").trim();
				if (speech === "") return "";
				return `${kind}:#${hashText(speech)}`;
			}

			/**
			 * 短文本哈希（FNV-1a 变体，32 位十六进制）。
			 *
			 * 只用来给"没有 id 的条目"一个稳定身份，不做加密用途 —— 所以不引 crypto
			 * （客户端 bundle 是同步求值，拿不到异步 API）。
			 *
			 * @param text - 文本。
			 * @returns 8 位十六进制串。
			 */
			function hashText(text) {
				const value = String(text ?? "");
				let hash = 2166136261;
				for (let index = 0; index < value.length; index += 1) {
					hash ^= value.charCodeAt(index);
					hash = Math.imul(hash, 16777619) >>> 0;
				}
				return hash.toString(16).padStart(8, "0");
			}

			/**
			 * 创建"播报账本"：持久化游标 + 已播 key 集合。
			 *
			 * @param options - `{ scope, storage, limit, now }`。
			 *   `scope` 让账本按助手实例隔离（多个 DSH_HOME 共用 origin 时不互相污染）。
			 * @returns 账本对象。
			 */
			function createPlaybackLedger(options = {}) {
				const store = createSafeStorage(options.storage);
				const scope = String(options.scope ?? "default").trim() || "default";
				const limit = Number.isFinite(options.limit) ? Math.max(1, options.limit) : LEDGER_LIMIT;
				const storageKey = `${PREFIX}played:${scope}`;

				let cursor = 0;
				/** 已播 key（有序，超限从头部丢，保留最近的）。 */
				let keys = [];
				const seen = new Set();

				// 载入：坏数据一律当"没有记录"（宁可多播一次，也不要因为一条坏 JSON
				// 让助手从此再也不播报 —— 那是静默失效，最难查）。
				const loaded = store.read(storageKey, null);
				if (loaded !== null) {
					const savedCursor = Number(loaded.cursor);
					cursor = Number.isFinite(savedCursor) && savedCursor > 0 ? savedCursor : 0;
					// 游标"跑到未来"只可能是时钟回拨或数据被改坏 —— 重置，
					// 否则服务端永远没有 `at > cursor` 的条目，播报会彻底哑掉。
					const ceiling = (Number.isFinite(options.now) ? options.now : Date.now()) + CURSOR_FUTURE_TOLERANCE_MS;
					if (cursor > ceiling) cursor = 0;
					const savedKeys = Array.isArray(loaded.keys) ? loaded.keys : [];
					for (const item of savedKeys) {
						const value = String(item ?? "");
						if (value === "" || seen.has(value)) continue;
						seen.add(value);
						keys.push(value);
					}
					if (keys.length > limit) keys = keys.slice(-limit);
				}

				/** 落盘（每次变更后调一次；写入失败只是丢持久化，不影响本轮播报）。 */
				const flush = () => {
					store.write(storageKey, { cursor, keys: keys.slice(-limit) });
				};

				return {
					/** 已播到的时间水位（毫秒）。0 = 还没有记录。 */
					get cursor() {
						return cursor;
					},
					/** 记住的 key 条数（自省用）。 */
					get size() {
						return keys.length;
					},
					/**
					 * 对齐水位（**不播报**）。
					 *
					 * 用在"服务端当前游标"上：首次使用（本地无记录）时把水位推到
					 * 服务端当前位置，这样页面一打开不会把历史全念一遍。
					 *
					 * @param value - 服务端游标。
					 * @returns 是否真的写入了。
					 */
					seed(value) {
						const next = Number(value);
						if (!Number.isFinite(next) || next <= cursor) return false;
						cursor = next;
						flush();
						return true;
					},
					/**
					 * 推进水位（播报/记账之后调）。
					 * 只前进不后退 —— 服务端重启后游标归零，倒退会把旧条目重新纳入窗口。
					 * @param value - 服务端游标。
					 * @returns 是否真的写入了。
					 */
					advance(value) {
						const next = Number(value);
						if (!Number.isFinite(next) || next <= cursor) return false;
						cursor = next;
						flush();
						return true;
					},
					/**
					 * 该条是否还没播过（**会记账**）。
					 *
					 * 记账与判定合一，避免"判了没记"导致下一次又问一遍。
					 *
					 * @param entry - 互动条目。
					 * @returns `true` = 该播。
					 */
					claim(entry) {
						const id = entryIdentity(entry);
						if (id === "") return true; // 认不出身份就别拦（宁可多播，不可漏播）。
						if (seen.has(id)) return false;
						seen.add(id);
						keys.push(id);
						if (keys.length > limit) {
							const dropped = keys.splice(0, keys.length - limit);
							for (const value of dropped) seen.delete(value);
						}
						flush();
						return true;
					},
					/** 只读查询（不记账）。 */
					has(entry) {
						const id = entryIdentity(entry);
						return id === "" ? false : seen.has(id);
					},
					/**
					 * 自省快照（真机排障 / `__xfvDebug` 用）。
					 * @returns `{ scope, cursor, size, keys, persistent, reason }`。
					 */
					snapshot() {
						return { scope, cursor, size: keys.length, keys: keys.slice(-12), persistent: store.persistent, reason: store.reason };
					},
					/** 清空（仅测试/用户手动重置用）。 */
					clear() {
						cursor = 0;
						keys = [];
						seen.clear();
						store.drop(storageKey);
					},
				};
			}

			/**
			 * 创建"会话 seq 水位"存储（需求②的另一半）。
			 *
			 * ## 为什么会话那条也得持久化
			 *
			 * 会话事件的去重靠 `seq`（`session.js` 的水位线），而 `seq` **只在内存里**。
			 * 页面刷新后水位从"当前窗口最大 seq"重算 —— 注释里说过历史不一定在
			 * retain 时同步就位，窗口为空时水位是 −1，随后历史整批灌入，只剩
			 * `floorTime`（`绑定时刻 − 2s`）这道时间闸兜着。
			 *
			 * 时间闸有个洞：`event.time` **不是数字**时它整条被跳过 —— 而"跳过"的意思是
			 * **放行**（`if (time !== null && time < floorTime)`，`time` 为 null 直接不判）。
			 * 于是没有时间戳的历史事件会被当新事件处理，助手把旧回答又念一遍。
			 *
			 * 而 `seq` 是按会话单调的整数，**天生跨刷新可比** —— 比时间戳硬得多。
			 *
			 * @param options - `{ storage }`。
			 * @returns `{ read(sessionId), write(sessionId, seq), snapshot(), clear() }`。
			 */
			function createSeqWatermark(options = {}) {
				const store = createSafeStorage(options.storage);
				const storageKey = `${PREFIX}seq`;
				let marks = {};
				const loaded = store.read(storageKey, null);
				if (loaded !== null && loaded.marks !== null && typeof loaded.marks === "object") {
					for (const [key, value] of Object.entries(loaded.marks)) {
						const seq = Number(value);
						if (typeof key === "string" && key !== "" && Number.isFinite(seq)) marks[key] = seq;
					}
				}
				const flush = () => store.write(storageKey, { marks });

				return {
					/**
					 * 取某个会话"已处理到"的 seq。
					 * @param sessionId - 会话 id。
					 * @returns seq（没记录时 `null`）。
					 */
					read(sessionId) {
						const id = String(sessionId ?? "");
						const value = marks[id];
						return Number.isFinite(value) ? value : null;
					},
					/**
					 * 记下某个会话"已处理到"的 seq（只前进）。
					 * @param sessionId - 会话 id。
					 * @param seq - 序号。
					 * @returns 是否真的写入了。
					 */
					write(sessionId, seq) {
						const id = String(sessionId ?? "");
						const next = Number(seq);
						if (id === "" || !Number.isFinite(next) || next < 0) return false;
						const current = marks[id];
						if (Number.isFinite(current) && current >= next) return false;
						marks[id] = next;
						flush();
						return true;
					},
					/**
					 * 清掉某个会话的记录（换会话/会话被删时用）。
					 * @param sessionId - 会话 id。
					 * @returns 是否删掉了。
					 */
					drop(sessionId) {
						const id = String(sessionId ?? "");
						if (!(id in marks)) return false;
						delete marks[id];
						flush();
						return true;
					},
					/** 自省快照。 */
					snapshot() {
						return { marks: { ...marks }, persistent: store.persistent, reason: store.reason };
					},
					/** 清空（仅测试用）。 */
					clear() {
						marks = {};
						store.drop(storageKey);
					},
				};
			}

			/**
			 * 一条互动是否在**追补窗口**内（窗口内的才真播，更老的只记账）。
			 *
			 * @param entry - 互动条目（读 `at`）。
			 * @param options - `{ now, windowMs }`。
			 * @returns 是否该出声。
			 */
			function withinCatchup(entry, options = {}) {
				const windowMs = Number.isFinite(options.windowMs) ? Math.max(0, options.windowMs) : CATCHUP_WINDOW_MS;
				if (windowMs === 0) return true; // 显式关掉窗口 = 全都补播。
				const at = Number(entry?.at);
				if (!Number.isFinite(at)) return true; // 没有时间戳就不敢拦（宁可多播）。
				const now = Number.isFinite(options.now) ? options.now : Date.now();
				return now - at <= windowMs;
			}

			__exports({ CATCHUP_WINDOW_MS, LEDGER_LIMIT, memoryStorage, resolveStorage, createSafeStorage, entryIdentity, hashText, createPlaybackLedger, createSeqWatermark, withinCatchup });
		});

		__def("core/listen-policy.js", (__exports, __req) => {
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
			 *   - 「壹号」两个字只有 0.4–0.6 秒，webm/opus 编出来常常不到 2000 字节；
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
			function listeningPolicy(options = {}) {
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
			function applyListeningPolicy(engine, policy, options = {}) {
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

			__exports({ listeningPolicy, applyListeningPolicy });
		});

		__def("core/machine.js", (__exports, __req) => {
			/**
			 * 语音会话状态机（纯函数 + 极简订阅容器）。
			 *
			 * ## 为什么单独拆出来
			 *
			 * 语音助手的 bug 几乎都长在"状态跳错"上：休眠时还在听、播报完没回到待机、
			 * 用户在播报中插话结果两句叠在一起。这些都不是 IO 问题，是状态迁移问题。
			 * 把迁移表抽成纯函数后，可以脱离浏览器、脱离麦克风、脱离 DSH 直接跑测试。
			 *
			 * ## 迁移表怎么读
			 *
			 * `TRANSITIONS[当前状态][事件] = 下一个状态`。未列出的组合一律**保持原状态**
			 * （显式忽略），而不是抛错：语音链路上乱序事件是常态（识别器回调晚于
			 * 用户手动点击），一次抛错会打断整个链路。
			 *
			 * ## 几个刻意的决定
			 *
			 * - `standby` **不会**因空闲而休眠。需求是"一直在线待机"：待机是系统的
			 *   **静止态**（刚启用、或唤醒后 12s 没开口退回），不该自己往下走。
			 * - **播报结束后回 `active`（正在听），而不是 `standby`**。这是"不必重新
			 *   喊唤醒词"的落点：助手说完就直接进入可续话的听写态，用户接着说话即可
			 *   （含"不对，我是说…"这类纠正）。它由 `active` 里那 60s 静默计时收尾 ——
			 *   所以"播报完没语音输入 60 秒才休眠"这条需求在这里成立。
			 *
			 *   历史：这一格曾经指向 `standby`，结果是**每回答完一轮就要重新喊"壹号"**，
			 *   多轮对话被硬切成一句一唤醒。回 `standby` 会让计时**根本不武装**
			 *   （`onTransition` 进 `STANDBY` 只清计时、不重排），所以症状不是"早睡"
			 *   而是"永不睡、但必须重新唤醒" —— 两个极端都错，方向还相反。
			 * - `thinking` 收到 `idle` 也不休眠：模型可能正在跑一个长任务，
			 *   这时候睡掉会把回答丢掉（`turn/end` 事件随之被忽略）。
			 * - **`thinking` 必须能收 `agent-message`**：回答落地就是这条路
			 *   （`handleTurnEnd` → `AGENT_MESSAGE`）。漏了这格，播报期会一直卡在
			 *   「思考中」，播完的 `speak-end` 更是无处可去 —— 表现为助手说完后
			 *   状态再也不动、听不进下一句。这是把"播报"归错状态的那类经典 bug。
			 * - `sleeping` / `standby` 收到 `agent-message` 直接进 `speaking`：需求 5 的
			 *   "被 agent 消息唤醒后播报"，所以是**先播报**，播完同样落到 `active`
			 *   （用户可以直接接话）。这一条对所有来源统一 —— 无论播报是用户指令的
			 *   答复、还是 agent 主动推的消息。
			 */
			const { EVENTS, STATES } = __req("core/constants.js");

			/** 迁移表。 */
			const TRANSITIONS = {
				[STATES.OFF]: {
					[EVENTS.START]: STATES.STANDBY,
				},
				[STATES.STANDBY]: {
					[EVENTS.WAKE]: STATES.ACTIVE,
					[EVENTS.STOP]: STATES.OFF,
					[EVENTS.SLEEP]: STATES.SLEEPING,
					// 待机时也可能收到 agent 消息（例如后台任务跑完了），直接播报。
					[EVENTS.AGENT_MESSAGE]: STATES.SPEAKING,
				},
				[STATES.ACTIVE]: {
					[EVENTS.COMMAND]: STATES.THINKING,
					[EVENTS.SLEEP]: STATES.SLEEPING,
					[EVENTS.STOP]: STATES.OFF,
					// 一句话都没听到就超时，回待机继续等唤醒词。
					[EVENTS.IDLE]: STATES.STANDBY,
					[EVENTS.AGENT_MESSAGE]: STATES.SPEAKING,
				},
				[STATES.THINKING]: {
					[EVENTS.REPLY]: STATES.SPEAKING,
					// 回答落地：`handleTurnEnd` 走的就是这条（先 AGENT_MESSAGE 再播报）。
					// 漏了这格，播报期间会一直显示「思考中」，播完的 speak-end 更无处可去。
					[EVENTS.AGENT_MESSAGE]: STATES.SPEAKING,
					// V2.6：思考期开口打断 —— 丢弃这一轮思考，把这句新话当作新一轮。
					// 与 `SPEAKING` 的 `INTERRUPT` 同款：落到「正在听」，让新话进正常轮次门槛。
					//
					// ⚠️ 只有 `agent.steer` 为**假**时才走这条（判据在 controller 的
					// THINKING 分支）。`steer=true` 时语音是"插话纠偏"，注入当前 turn、
					// **不**丢弃思考，因此不发这个事件 —— 否则会把正在跑的任务白杀掉。
					[EVENTS.INTERRUPT]: STATES.ACTIVE,
					[EVENTS.ERROR]: STATES.ACTIVE,
					[EVENTS.WAKE]: STATES.ACTIVE,
					[EVENTS.STOP]: STATES.OFF,
					[EVENTS.SLEEP]: STATES.SLEEPING,
				},
				[STATES.SPEAKING]: {
					// 播完回**正在听**：助手说完就接着能听，不必再喊一次唤醒词。
					// 收尾交给 `active` 的 60s 静默计时（"播报完没语音输入 60 秒才休眠"）。
					// 目标若写成 `standby`，计时**不会**被武装 → 变成"每轮都要重新唤醒"
					// 却又永不休眠，是本需求报的那个 bug。
					[EVENTS.SPEAK_END]: STATES.ACTIVE,
					// 用户主动打断（单击语音球）= "我要说话"：同样进听写。
					// 与上面的自动收尾落到同一状态，但语义不同 —— 那 700ms 回声静默期
					// 两者都要走（见 controller 的 `onTransition`）。
					[EVENTS.WAKE]: STATES.ACTIVE,
					[EVENTS.SLEEP]: STATES.SLEEPING,
					[EVENTS.STOP]: STATES.OFF,
					// 用户抢话打断播报（V2.6）：落到「正在听」，让这句话进正常轮次门槛。
					// 与手动 `WAKE` 分开命名，流水里能分清是"听出用户插话"还是"点了球"。
					[EVENTS.INTERRUPT]: STATES.ACTIVE,
					// 播报被新的 agent 消息打断：立刻改念新的（后到者优先）。
					[EVENTS.AGENT_MESSAGE]: STATES.SPEAKING,
				},
				[STATES.SLEEPING]: {
					[EVENTS.WAKE]: STATES.ACTIVE,
					// 手动点击 / 提示音唤醒：不直接进 active 听，而是先回到待机，
					// 由调用方决定要不要再进 active（避免一唤醒就录进环境噪声）。
					[EVENTS.RESUME]: STATES.STANDBY,
					[EVENTS.AGENT_MESSAGE]: STATES.SPEAKING,
					[EVENTS.START]: STATES.STANDBY,
					[EVENTS.STOP]: STATES.OFF,
				},
			};

			/**
			 * 计算下一个状态。
			 * @param current - 当前状态。
			 * @param event - 事件名。
			 * @returns 下一个状态（未定义迁移时返回当前状态）。
			 */
			function nextState(current, event) {
				const row = TRANSITIONS[current];
				if (row === undefined) return current;
				const next = row[event];
				return next === undefined ? current : next;
			}

			/**
			 * 极简状态容器。
			 *
			 * 不用 React state 持有状态：状态要被非 React 的音频回调读写，
			 * 放进 React 会立刻遇到闭包陈旧（stale closure）问题。
			 * 容器只做「当前值 + 订阅」，渲染层用 `useSyncExternalStore` 或
			 * 自行 `useState` + 订阅同步。
			 */
			class VoiceMachine {
				/**
				 * @param initial - 初始状态。
				 */
				constructor(initial = STATES.OFF) {
					this.state = initial;
					this.listeners = new Set();
				}

				/** 当前状态。 */
				get() {
					return this.state;
				}

				/**
				 * 派发一个事件。
				 * @param event - 事件名。
				 * @returns `{ from, to, changed }`，便于调用方做副作用（播提示音、开关麦克风）。
				 */
				send(event) {
					const from = this.state;
					const to = nextState(from, event);
					const changed = to !== from;
					if (changed) {
						this.state = to;
						for (const listener of this.listeners) {
							try {
								listener(to, from, event);
							} catch (error) {
								// 单个订阅者抛错不能掐断广播，否则一个组件崩掉全链路都停。
								console.error("[voice-assistant] 状态订阅者异常", error);
							}
						}
					}
					return { from, to, changed };
				}

				/**
				 * 订阅状态变化。
				 * @param listener - `(to, from, event) => void`。
				 * @returns 取消订阅函数。
				 */
				subscribe(listener) {
					this.listeners.add(listener);
					return () => {
						this.listeners.delete(listener);
					};
				}
			}

			__exports({ TRANSITIONS, nextState, VoiceMachine });
		});

		__def("core/questions.js", (__exports, __req) => {
			/**
			 * 提问旁听 + 语音作答（**只做 `ask_user_question`，不碰工具权限审批**）。
			 *
			 * ## 为什么不做工具审批
			 *
			 * `approval/request`（工具权限）与 `user-questions/request`（模型提问）是两条
			 * 独立的 seam。工具审批放行的是**有副作用的操作**（跑 bash、写文件），
			 * 语音误听（环境人声、电视、识别错字）会造成真实损害；而模型提问只是
			 * "要一个信息"，答错最多重问一次。用户的决定是：**只做后者**。
			 *
			 * ## 为什么"旁听"而不是注册应答者
			 *
			 * DSH 把两个 waterfall（`approval/request` / `user-questions/request`）
			 * 都**转发到了浏览器**（`@deepseek-ai/dsh-api-remotes` 的
			 * `API_REMOTE_FORWARDED_EVENTS`，`lib/types/remote-events.js:18,46`），
			 * 官方 UI（`dsh-client-ui-approval` / `dsh-client-ui-user-questions`）
			 * 就是在客户端用 `ctx.remote.$on(...)` 注册应答者的。而 `dsh-user-approval`
			 * 的 README 明确写着：
			 *
			 *   > 同级监听器的顺序**不是**策略优先级机制。
			 *
			 * 也就是说：我再注册一个**会返回结果**的应答者，无法保证排在官方 UI 之后 ——
			 * 一旦排在前面，就会把本该显示在界面上的问题抢过来（用户看不到问题卡，
			 * 只能靠听）。那是把功能做坏，不是做出来。
			 *
			 * 所以本模块走**纯增量**路径：只旁听、不参与决策。
			 *
			 * ## ⚠️ 重大修正：投影旁听在**默认配置下完全收不到问题**
			 *
			 * 本模块最初**只订阅 `userQuestions` 投影**旁听。真机端到端 spike 里
			 * `question()` 恒为 `null`，追下去发现是**设计前提错误**，不是接线 bug：
			 *
			 * `dsh-user-questions/lib/types/projection.js:209`（`applyUserQuestionEvent`
			 * 的 `tool/call` 分支）第一行就是：
			 *
			 * ```js
			 * if (!fold.timed || event.data.name !== ASK_USER_QUESTION_TOOL) return fold;
			 * ```
			 *
			 * 而 `fold.timed` 由 `request/header` 里记下的 **tool schema 是否声明
			 * `timeout` 参数**决定（`isTimedAskUserQuestionSchema`）。`dsh-tool-ask-user`
			 * 的 `Config.mode` 默认是 **`legacy`**，legacy schema **不声明 `timeout`**
			 * → **投影恒空**。README 也确认：「Shipped presets use blocking mode」。
			 *
			 * 两条独立证据（都在 `tools/research/`）：
			 *   1. `probe-question-projection.mjs` —— 直接 import 真机发布的
			 *      `projection.js`，喂合成的 legacy / timed 事件序列：
			 *      **legacy 恒空、timed 才进**（4/4 PASS）。
			 *   2. `probe-ask-user-logs.mjs` —— 扫盘上 26 个会话日志：
			 *      **真有 15 次 `ask_user_question` 调用**，但 27 处 schema
			 *      **全部是 legacy**（无 `timeout` 属性）。
			 *
			 * 也就是说：**问题真的在发生，但一个都不会进投影**。
			 *
			 * ## 正解：读**原始会话事件流**的 `tool/call`
			 *
			 * 投影是"加工过的视图"（要过 `timed` 闸门）；**原始事件流不受这个闸门限制**，
			 * 两种模式都记 `tool/call`。而且本插件的 `VoiceSession` **已经订阅了这条流**
			 * （就是处理 `turn/start` / `turn/end` 的那条），不需要任何新增注册。
			 *
			 * 实探到的形状（`probe-tool-call-shape.mjs`，取真机日志原文）：
			 *
			 * ```json
			 * {"type":"tool/call","seq":140,"time":1793934196418,
			 *  "data":{"turn":1,"step":15,"callId":"call_00_gIOIJXseCDA0cwab79mr2983",
			 *          "name":"ask_user_question",
			 *          "arguments":"{\"questions\":[{\"id\":\"platform\",...}]}"}}
			 * ```
			 *
			 * 两个要点：
			 *   - **`arguments` 是 JSON 字符串**，得自己 `JSON.parse`；
			 *   - 模型参数用 **`multi_select`**（下划线），转成内部统一的 `multiSelect`。
			 *
			 * 于是本模块现在有**两条来源**，互为补充：
			 *
			 * | 来源 | 覆盖 | 作用 |
			 * |---|---|---|
			 * | 事件流 `tool/call` | **全部**（legacy + timed） | **主路径**：发现新问题、播报 |
			 * | `userQuestions` 投影 | 仅 timed | **补充**：拿权威的 `state`（`open`/`continued`） |
			 *
			 * 只靠事件流也能播报（`state` 一律按 `open` 保守处理），投影在就用来升级。
			 *
			 * ## 天然的第二层护栏：`answer()` 只收 `continued`
			 *
			 * 实测（`dsh-user-questions/lib/index.js:560` `answer()`）：
			 * 它只在 `continued(agent)` 里找 callId，**`open` 状态一律返回 `false`**。
			 * 而 `open` 正是"工具调用还开着、界面问题卡还在、用户能直接点"的窗口；
			 * 一旦 120s 计时窗口超时（`dsh-tool-ask-user` 默认 120 秒）或界面关掉，
			 * 问题转 `continued` —— **那才是本模块唯一会作答的时刻**。
			 *
			 * 换句话说：**只要界面还能答，我就插不进去**。这是 DSH 给的护栏，
			 * 不是我加的判断（我也有 `state === "continued"` 的显式判断，
			 * 但那是为了不白试一次，不是唯一一道防线）。
			 *
			 * ## 实测出来的契约（全部有真机证据，不是从类型猜的）
			 *
			 * | 事实 | 证据 |
			 * |---|---|
			 * | `faceOf(k)` 返回 `{ subscribe, getSnapshot }` | bundle `publishContinuedQuestions` |
			 * | 投影形状 `{ active: [{ callId, state, questions }] }` | 同上，取 `projected?.active` |
			 * | `state` ∈ `open` \| `continued` | 同上，`row.state === "continued"` |
			 * | 作答 `remote.userQuestions.answer(sessionId, callId, answer)` | 同上，`rpcFor` |
			 * | 返回是**结果对象** `{ ok, value }` / `{ ok:false, error }` | 同上，`unwrap()` 先判 `ok` |
			 * | `answer` 形如 `{ answers: [{ id, selected: [], custom? }] }` | `dsh-user-questions/lib/types/types.d.ts` |
			 * | 官方 UI 也用 `sessions.binding(id)` 取同一条 binding | 同上，`Object.values(snapshot.byId)…sessions.binding` |
			 * | **legacy 模式的提问不进投影** | `projection.js:209` + `probe-question-projection.mjs` |
			 * | **事件流 `tool/call` 两种模式都有** | `probe-tool-call-shape.mjs`（真机日志原文） |
			 * | `arguments` 是 **JSON 字符串**；模型写 `multi_select` | 同上 |
			 *
			 * 这份表是用 `tools/research/probe-user-questions.mjs` 实探出来的
			 * （拉真机批量包 + 定位调用点）。**不要凭类型声明改这里的形状** ——
			 * `faceOf()` 的返回类型在声明里就是 `unknown`，猜错的表现是静默失效。
			 */

			/** 本模块关心的工具名（只有它会被旁听）。 */
			const ASK_USER_QUESTION_TOOL = "ask_user_question";

			/**
			 * 从一条会话事件里读出 `ask_user_question` 的调用。
			 *
			 * 只认 `tool/call`；事件负载在 `data` 下（本项目的通用坑，见 session.js）。
			 * `arguments` 是 **JSON 字符串**，解析失败一律返回 `null`（模型参数畸形时
			 * 那次调用本来也没到工具，没有卡片可显示）。
			 *
			 * @param event - 会话事件（形状 `{ type, seq, time, data }`）。
			 * @returns `{ callId, questions }`，或 `null`（不是提问调用 / 读不出来）。
			 */
			function questionCallOf(event) {
				if (event === null || typeof event !== "object") return null;
				if (event.type !== "tool/call") return null;
				const payload = event.data !== null && typeof event.data === "object" ? event.data : event;
				if (payload?.name !== ASK_USER_QUESTION_TOOL) return null;
				const callId = typeof payload.callId === "string" ? payload.callId : "";
				if (callId === "") return null;
				const raw = payload.arguments;
				const parsed = parseArguments(raw);
				if (parsed === null) return null;
				const list = Array.isArray(parsed.questions) ? parsed.questions : [];
				const questions = list.map(normalizeQuestion).filter((item) => item !== null);
				if (questions.length === 0) return null;
				return { callId, questions };
			}

			/**
			 * 解析工具参数：主形态是 JSON 字符串，同时兼容已经是对象的情况。
			 * @param raw - `arguments` 字段。
			 * @returns 解析后的对象，或 `null`。
			 */
			function parseArguments(raw) {
				if (typeof raw === "string") {
					try {
						const parsed = JSON.parse(raw);
						return parsed !== null && typeof parsed === "object" ? parsed : null;
					} catch {
						// 模型参数畸形：那次调用本来也没到工具。
						return null;
					}
				}
				return raw !== null && typeof raw === "object" ? raw : null;
			}

			/**
			 * 把模型写的 `ask_user_question` 参数转成本模块的内部形状。
			 *
			 * 两处**必须转**的差异（都是实探出来的，不是猜的）：
			 *   - `multi_select` → `multiSelect`：模型 schema 用下划线，
			 *     而投影/服务层用驼峰（`projection.js` 的 `questionsOf` 就这么转）；
			 *   - `options[].description` 缺省时补 `""`，免得下游到处判 undefined。
			 *
			 * @param item - 模型写的一条问题。
			 * @returns 内部形状；`id` 或 `question` 缺失时返回 `null`。
			 */
			function normalizeQuestion(item) {
				if (item === null || typeof item !== "object") return null;
				const id = typeof item.id === "string" ? item.id : "";
				if (id === "") return null;
				const question = typeof item.question === "string" ? item.question : "";
				if (question === "") return null;
				const options = Array.isArray(item.options)
					? item.options
							.map((option) => (option !== null && typeof option === "object" ? option : null))
							.filter((option) => option !== null && typeof option.label === "string")
							.map((option) => ({
								label: option.label,
								description: typeof option.description === "string" ? option.description : "",
							}))
					: [];
				return {
					id,
					question,
					header: typeof item.header === "string" ? item.header : "",
					options,
					multiSelect: item.multi_select === true || item.multiSelect === true,
				};
			}

			/**
			 * 念问题时最多念几个选项。选项多到念不完时，只念前几个并提示"还有更多"。
			 *
			 * 依据：一次 `ask_user_question` 常见 2–5 个选项；超过 5 个时用户也记不住，
			 * 不如提示去看界面。
			 */
			const MAX_SPOKEN_OPTIONS = 5;

			/**
			 * 把一句问题念成人话。
			 *
			 * 不念 `question.id`（那是给模型对答案用的稳定标识，念出来纯噪音），
			 * 但**要念 `header`**：模型常把"要不要继续 / 用哪个方案"这类限定放在
			 * header 里，缺了它选项会失去语境。
			 *
			 * @param item - `{ question, header?, detail?, options? }`。
			 * @param ordinal - 第几个问题（多问题批次时前缀"第一问"）。
			 * @param total - 本批问题总数。
			 * @returns 念给用户的文本。
			 */
			function speakQuestion(item, ordinal, total) {
				const head = typeof item?.header === "string" && item.header.trim() !== "" ? `${item.header.trim()}：` : "";
				const body = typeof item?.question === "string" ? item.question.trim() : "";
				const prefix = total > 1 ? `第${["一", "二", "三", "四", "五"][ordinal] ?? String(ordinal + 1)}问，` : "";
				let text = `${prefix}${head}${body}`;

				const options = Array.isArray(item?.options) ? item.options : [];
				if (options.length > 0) {
					const labels = options.slice(0, MAX_SPOKEN_OPTIONS).map((option) => String(option?.label ?? "").trim()).filter((label) => label !== "");
					if (labels.length > 0) {
						text += `。选项：${labels.map((label, index) => `${["一", "二", "三", "四", "五"][index]}是${label}`).join("，")}`;
						if (labels.length < options.length) text += `等 ${options.length} 个`;
						text += "。";
					}
				} else {
					text += "。这是开放问题，直接说就行。";
				}
				// 念完提示怎么答 —— 用户不知道"可以语音答"就不会答。
				text += "要选哪个直接说。";
				return text;
			}

			/**
			 * 把用户的语音回答匹配到某个选项。
			 *
			 * ## 匹配顺序为什么是"先精确后模糊"
			 *
			 * 先比选项**原文**再比序号，是因为中文识别常把"一"写成"1"、把序号
			 * 听成别的字，但**选项原文**（通常是"允许"、"方案 A"这类实义词）识别
			 * 准确率高得多。反过来先看序号，会把"我要第二个方案"这种话里的
			 * 数字当成序号，实际用户想要的是那个方案本身。
			 *
			 * 支持的表达式（覆盖实测常见的说话方式）：
			 *   - 选项原文：「方案 A」「允许」「用第一个」
			 *   - 文本序号：「一 / 第一 / 第一个 / 1 / 第 1 个」
			 *   - 序数词：「首个 / 最后一个 / 第二个」
			 *   - 明确否定：「都不选 / 跳过 / 不用」（→ 空 selected，即"跳过"）
			 *
			 * @param text - 用户说的话（已归一化）。
			 * @param options - 选项数组。
			 * @param multiSelect - 是否多选。
			 * @returns `{ selected, custom, matched }`；`matched` 为 `false` 表示没匹配上。
			 */
			function matchAnswer(text, options, multiSelect = false) {
				const said = normalize(text);
				const list = Array.isArray(options) ? options : [];
				if (said === "") return { selected: [], custom: "", matched: false };

				// 「跳过」是协议认的形态（`selected: []` 且无 `custom`），也是唯一安全的
				// 默认 —— 用户说"不用了"时绝不能替他随便选一个。
				if (/(^|不)(跳过|都不用|都不选|不用了|算了)|^跳过$/.test(said)) {
					return { selected: [], custom: "", matched: true, skip: true };
				}

				const matched = [];
				for (let index = 0; index < list.length; index += 1) {
					const label = normalize(String(list[index]?.label ?? ""));
					if (label === "") continue;
					// 选项原文匹配：**双向包含**（用户可能只说了选项的一部分，
					// 例如选项是"允许一次"而用户说"允许"；也可能把选项念全）。
					if (label === said || said.includes(label) || label.includes(said)) {
						matched.push(String(list[index].label));
						if (!multiSelect) break;
					}
				}
				if (matched.length > 0) {
					return { selected: matched, custom: "", matched: true };
				}

				// 序号匹配：中文数字与阿拉伯数字都认（识别对数字的写法不稳定）。
				const ordinals = [
					["一", "1", "第一", "第一个", "首个"],
					["二", "2", "第二", "第二个", "次个"],
					["三", "3", "第三", "第三个"],
					["四", "4", "第四", "第四个"],
					["五", "5", "第五", "第五个"],
				];
				// 「最后一个」单独判，避免选项多于 5 个时漏掉。
				if (/最后(一)?个/.test(said) && list.length > 0) {
					return { selected: [String(list[list.length - 1].label)], custom: "", matched: true };
				}
				for (let index = 0; index < ordinals.length && index < list.length; index += 1) {
					if (ordinals[index].some((token) => said.includes(token))) {
						return { selected: [String(list[index].label)], custom: "", matched: true };
					}
				}

				// 有选项但没匹配上：**不猜**。返回未匹配，由调用方再问一次或交回界面。
				if (list.length > 0) return { selected: [], custom: "", matched: false };
				// 开放问题：用户说什么就是什么。
				return { selected: [], custom: String(text ?? "").trim(), matched: true };
			}

			/**
			 * 归一化：去掉空格、把中文数字统一成阿拉伯数字、去掉标点。
			 *
			 * 与 `echo.js` 的 `normalizeForEcho` 分开写：那个面向"同音比对"，
			 * 这个面向"口令匹配"，两者要保留的东西不同（这里必须**保留数字**，
			 * 同音比对则要抹掉）。
			 *
			 * @param text - 原始文本。
			 * @returns 归一化文本。
			 */
			function normalize(text) {
				return String(text ?? "")
					.replace(/\s+/g, "")
					.replace(/[，。！？、,.!?~～]/g, "")
					.toLowerCase();
			}

			/**
			 * 提问旁听桥。
			 *
			 * 生命周期：`attach(binding)` / `detach()`。
			 *
			 * ## 两条来源的分工
			 *
			 *   - **事件流（主）**：`observeEvent(event)` 由会话桥在**每条**会话事件上调用
			 *     （它本来就在处理 `turn/start` / `turn/end`）。`tool/call` 里发现
			 *     `ask_user_question` 就播报。**这条不受 `timed` 限制**，所以是主路径。
			 *   - **投影（补充）**：若 `userQuestions` 投影存在，订阅它拿到权威的
			 *     `state`（`open` / `continued`）—— 只有 `continued` 才能作答。
			 *     投影为空（legacy 模式）也不影响播报，只是 `state` 保守按 `open`。
			 *
			 * 换会话时必须重建：`tool/call` 的 `callId` 是**按会话**的，
			 * 投影更是按会话的。沿用旧的会念出别的会话的问题。
			 */
			class QuestionBridge {
				/**
				 * @param options - `{ ctx, onQuestion, onResolved, log, warn, ledger }`。
				 *   `onQuestion(payload)` 让上层去播报；`payload` 形如
				 *   `{ sessionId, callId, state, questions }`。
				 *   `ctx` 必须有：作答要走 `ctx.remote.userQuestions.answer(...)`。
				 *   `ledger`（可选）是控制器的播报账本 —— 用来把"已经念过哪个问题"
				 *   **持久化**，见下面 `markAnnounced`。
				 */
				constructor(options = {}) {
					this.ctx = options.ctx ?? null;
					this.onQuestion = options.onQuestion ?? (() => {});
					this.onResolved = options.onResolved ?? (() => {});
					this.log = options.log ?? (() => {});
					this.warn = options.warn ?? (() => {});
					/**
					 * 播报账本（可选）。
					 *
					 * ## 为什么提问也要落账本（需求②的第三处漏口）
					 *
					 * `announced` 原来只在内存里，而 `attach()` 里的 `reconcile()`
					 * **有意**要在绑定前先跑一遍（原注释：「页面刚刷新、问题在历史里
					 * 也该被念出来」）。两句合起来的真机表现就是：
					 *
					 *   1. 助手念了一次问题；
					 *   2. 用户刷新页面；
					 *   3. 投影里那个问题仍是 `active`（120 秒计时窗口还没到，
					 *      或者用户压根没答）→ `announced` 已归零 → **又念一遍**。
					 *
					 * 同一个坑的另外两个出口（互动流游标、会话 seq）已经在
					 * `ledger.js` 堵上了，这里是第三处，共用同一份账本。
					 */
					this.ledger = options.ledger ?? null;

					/** 当前绑定的会话 id（`null` = 未绑定）。 */
					this.sessionId = null;
					/** 投影的退订函数。 */
					this.unsubscribe = null;
					/** 已对哪些 callId 播报过（防重复念同一批问题）。 */
					this.announced = new Set();
					/** 已提交作答的 callId（防重复提交，DSH 会以 REPLY_QUEUED 拒绝第二次）。 */
					this.answered = new Set();
					/** 已知的问题内容（投影可能拿不到 questions，靠事件流兜底）。 */
					this.known = new Map();
					/** 投影给出的权威 state（`continued` 才可作答）。 */
					this.states = new Map();
					/**
					 * 是否见过 timed 投影。
					 *
					 * 用来在诊断里一眼区分"投影可用但为空（timed 无问题）"与
					 * "投影结构上收不到（legacy）"—— 后者是**正常的**，
					 * 本机默认就是它，不该报警。
					 */
					this.projectionSeen = false;
				}

				/**
				 * 接入一条会话。
				 *
				 * @param sessionId - 会话 id。
				 * @param binding - `sessions.retain()` / `binding()` 给的绑定。
				 * @returns 是否接入成功（接入不上不是错误，事件流那条仍会工作）。
				 */
				attach(sessionId, binding) {
					this.detach();
					this.sessionId = sessionId;
					const face = binding?.session?.projections?.faceOf?.("userQuestions");
					if (face === undefined || face === null || typeof face.getSnapshot !== "function") {
						// 提问投影不在（精简 profile / 未装 dsh-user-questions）：
						// 静默跳过。**不 warn** —— 这是合法的可选能力，装机不同而已。
						// 事件流那条不依赖投影，照常工作。
						this.log("提问投影不可用（不影响事件流旁听）");
						return false;
					}
					this.face = face;
					this.projectionSeen = true;
					// `reconcile` 必须在订阅前先跑一遍，把"当前还挂着的问题"接上。
					//
					// ⚠️ 需求② 修正了这里的理由。原来的注释是「页面刚刷新、问题在历史里
					// 也该被念出来」—— 那句正是重复播报的来源，且是**有意为之**的：
					// `announced` 刷新即归零，于是每次刷新都把同一个 `active` 问题念一遍。
					//
					// 现在的口径是：**接上，但只念没念过的**。判定交给
					// `markAnnounced`（内存集合 + 持久账本），所以「真·新问题」照念，
					// 「刷新后重放的旧问题」被账本拦下。
					this.reconcile();
					if (typeof face.subscribe === "function") {
						this.unsubscribe = face.subscribe(() => this.reconcile());
					}
					this.log(`提问旁听已接入（session ${String(sessionId).slice(0, 8)}）`);
					return true;
				}

				/**
				 * 标记"这个问题已经念过"，并判断这次到底该不该念。
				 *
				 * 内存集合 + 持久账本**两个一起查、一起记**：
				 *   - 内存集合管"本次页面生命周期内"（快，且不依赖存储）；
				 *   - 持久账本管"跨刷新"（这才是需求②要的）。
				 *
				 * 账本认不出身份时（理论上 callId 非空就一定认得，这里是兜底）
				 * 一律放行 —— 宁可多念一次，也不要把真问题吞掉。
				 *
				 * @param callId - 提问调用 id。
				 * @returns `true` = 这次该念（并已记账）。
				 */
				markAnnounced(callId) {
					const id = String(callId ?? "").trim();
					if (id === "") return true;
					if (this.announced.has(id)) return false;
					// 账本判定：`claim` 判定与记账合一，返回 false 说明**上一个页面**已经念过。
					if (this.ledger !== null && this.ledger.claim({ kind: "question", key: id }) === false) {
						// 账本说念过 —— 补进内存集合，免得本次会话里再走一遍账本判定。
						this.announced.add(id);
						return false;
					}
					this.announced.add(id);
					return true;
				}

				/**
				 * 观察一条会话事件（**主路径**）。
				 *
				 * 由会话桥在每条事件上调用。这里只关心 `tool/call` 的
				 * `ask_user_question` —— 那条不受 `timed` 闸门限制，
				 * 是 legacy 模式下**唯一**能发现问题的途径。
				 *
				 * @param event - 会话事件。
				 * @returns 是否识别出一个新的提问调用。
				 */
				observeEvent(event) {
					const call = questionCallOf(event);
					if (call === null) return false;
					this.known.set(call.callId, call.questions);
					if (this.answered.has(call.callId)) return false;
					if (!this.markAnnounced(call.callId)) return false;
					// 事件流拿不到 `state`（那是投影才知道的）→ 保守按 `open`：
					// 先播报（有价值），作答与否由 `tryAnswerQuestion` 按投影定。
					const state = this.states.get(call.callId) ?? "open";
					try {
						this.onQuestion({ sessionId: this.sessionId, callId: call.callId, state, questions: call.questions });
					} catch (error) {
						this.warn("播报提问失败", error?.message ?? error);
					}
					return true;
				}

				/**
				 * 读一次投影，把"还没播报过的"问题交出去播报，并刷新权威 `state`。
				 *
				 * 只处理 `active`（能作答的）—— `settled` 是已经答完的历史，
				 * 念它等于把陈年旧事当新闻播。
				 */
				reconcile() {
					const face = this.face;
					if (face === undefined || face === null) return;
					let snapshot;
					try {
						snapshot = face.getSnapshot();
					} catch (error) {
						this.warn("读提问投影失败", error?.message ?? error);
						return;
					}
					const active = Array.isArray(snapshot?.active) ? snapshot.active : [];
					for (const row of active) {
						const callId = typeof row?.callId === "string" ? row.callId : "";
						if (callId === "") continue;
						const state = row.state === "continued" ? "continued" : "open";
						// 权威 state 优先于事件流的保守值。
						this.states.set(callId, state);
						if (this.answered.has(callId)) continue;
						// 投影里的 questions 可能比事件流更全（例如页面刷新后
						// 事件流没重放过）→ 以投影为准补上。
						const questions = Array.isArray(row.questions) && row.questions.length > 0 ? row.questions : this.known.get(callId);
						if (!Array.isArray(questions) || questions.length === 0) continue;
						this.known.set(callId, questions);
						if (!this.markAnnounced(callId)) continue;
						try {
							this.onQuestion({ sessionId: this.sessionId, callId, state, questions });
						} catch (error) {
							this.warn("播报提问失败", error?.message ?? error);
						}
					}
					// 已经不在 active 里的（被答掉/被撤销）：清掉记录，避免集合无限长。
					// 注意**只清内存集合**，不动持久账本 —— 账本要留着跨刷新拦截
					// "问题还挂在 active 上没答"这一种重放（上面 markAnnounced 的场景）。
					const live = new Set(active.map((row) => (typeof row?.callId === "string" ? row.callId : "")));
					for (const callId of this.announced) {
						if (!live.has(callId) && this.answered.has(callId)) this.announced.delete(callId);
					}
					for (const callId of this.states.keys()) {
						if (!live.has(callId)) this.states.delete(callId);
					}
				}

				/**
				 * 提交一个回答。
				 *
				 * @param callId - 要回答的调用。
				 * @param answer - `{ answers: [{ id, selected, custom? }] }`。
				 * @returns `{ ok, reason }`；`ok:false` 时 `reason` 说明为什么（如实回报，不静默）。
				 */
				async submit(callId, answer) {
					// ## 为什么用 `ctx.get("…")` 而不是 `ctx.remote.userQuestions`
					//
					// **真机踩出来的**：`ctx.remote.userQuestions` 这种嵌套访问会被
					// cordis 的代理拦下，未在 `inject` 声明过就抛
					// `cannot get property "remote.userQuestions" without inject`
					// （`cordis/lib/index.js:1257`）。症状很隐蔽：**同步抛在
					// `try` 外面**（那句 `service.answer` 之前），所以连
					// `{ok:false, reason}` 都返回不了，直接变成浏览器里一条
					// "Uncaught (in promise)"。
					//
					// **为什么不能把它加进插件 `inject`**：官方 UI 声明了
					// `["sessions","remote","remote.userQuestions",…]`
					// （`dsh-client-ui-user-questions/lib/client.js:1973`），但我们**不能**照抄 ——
					// `inject` 是"必须就绪才启动"，精简 profile 没装
					// `dsh-user-questions` 时，整个语音球会因为等一个可选服务而
					// **永远不激活**。代价（整个 UI 消失）远大于收益（作答不可用）。
					//
					// 正解是 cordis 给的免 inject 读取口 `ctx.reflect.get(name)`
					// —— 它的文档原文就是 "Read a service from the store **without the
					// inject requirement**"。注意传的是**服务全名**（带点号的
					// `remote.userQuestions`，它是注册名而不是嵌套属性）。
					const ctx = this.ctx;
					let service;
					try {
						// `ctx.get` 与 `ctx.reflect.get` 是同一条路（mixin 把 reflect 的
						// 方法挂到了 ctx 上）；两个都试一遍是为了兼容只有其一的 ctx。
						service = ctx?.get?.("remote.userQuestions") ?? ctx?.reflect?.get?.("remote.userQuestions");
					} catch (error) {
						// 取服务本身抛错（代理的护栏）→ 如实回报，不让异常逃出去。
						return { ok: false, reason: `remote-unavailable: ${String(error?.message ?? error)}` };
					}
					if (service === undefined || service === null || typeof service.answer !== "function") {
						return { ok: false, reason: "remote-userQuestions-unavailable" };
					}
					if (this.sessionId === null) return { ok: false, reason: "no-session" };
					// 同一问题只提交一次。DSH 对第二次会以 `REPLY_QUEUED` 拒绝（实测
					// `dsh-user-questions/lib/index.js` 的 `answer()`），先发的那次已经
					// 把答复排进了 inbox —— 再发一次除了在界面上刷一条无意义的报错，
					// 没有任何作用。
					if (this.answered.has(callId)) return { ok: false, reason: "already-answered" };
					try {
						const result = await service.answer(this.sessionId, callId, answer);
						// 实测：返回是**结果对象** `{ ok, value }` / `{ ok:false, error }`，
						// 不是裸布尔。官方 UI 的 `unwrap()` 就是这个形状。
						if (result !== null && typeof result === "object" && result.ok === false) {
							const failure = result.error ?? {};
							return { ok: false, reason: String(failure.message ?? failure.code ?? "answer-rejected") };
						}
						// `ok:true` 但 `value:false` = 这个问题已不在 `continued`（多半界面已经答了）。
						const value = result !== null && typeof result === "object" ? result.value : undefined;
						if (value === false) return { ok: false, reason: "not-answerable" };
						this.answered.add(callId);
						this.onResolved({ callId, answer });
						return { ok: true, reason: "" };
					} catch (error) {
						return { ok: false, reason: String(error?.message ?? error) };
					}
				}

				/** 释放订阅与状态（换会话/卸载时调用）。 */
				dispose() {
					if (typeof this.unsubscribe === "function") {
						try {
							this.unsubscribe();
						} catch {
							// 退订失败无所谓。
						}
					}
					this.unsubscribe = null;
					this.face = undefined;
					this.sessionId = null;
					this.announced.clear();
					this.answered.clear();
					this.known.clear();
					this.states.clear();
				}

				/**
				 * 释放会话相关状态，但**保留** `ctx`（桥对象本身还要继续用）。
				 *
				 * 与 `dispose()` 的区别只在语义：`dispose()` 是"整个桥不要了"，
				 * 这个是"换了一条会话，重来"。当前两者做的事一样，分开是为了
				 * 以后给 `dispose()` 加资源释放时不会误伤换会话路径。
				 */
				detach() {
					this.dispose();
				}

				/**
				 * 诊断快照（只读，供 `__xfvDebug` 用）。
				 * @returns 计数与关键状态。
				 */
				inspect() {
					return {
						sessionId: this.sessionId ?? null,
						projectionAttached: this.face !== undefined,
						projectionSeen: this.projectionSeen,
						announced: this.announced.size,
						answered: this.answered.size,
						known: this.known.size,
						states: Object.fromEntries(this.states),
					};
				}
			}

			__exports({ ASK_USER_QUESTION_TOOL, questionCallOf, speakQuestion, matchAnswer, normalize, QuestionBridge });
		});

		__def("core/runtime.js", (__exports, __req) => {
			/**
			 * 运行期：配置读取、本机 API 调用、日志。
			 *
			 * ## 配置从哪来
			 *
			 * 宿主半通过 `webserver/index-inject` 把归一化配置编成
			 * `globalThis.__VOICE_ASSISTANT_CONFIG__` 塞进首帧，早于本 bundle 求值。
			 * 因此这里**同步读取**即可，不需要 await —— 首屏就能显示正确的唤醒词与位置。
			 *
			 * 拿不到时（纯前端调试、宿主半未装）用 `FALLBACK` 兜底：功能降级为
			 * "浏览器语音 + 规则清理"，但界面能正常渲染并明确提示未连上宿主。
			 */
			const { API_PREFIX } = __req("core/constants.js");

			/** 宿主缺失时的兜底配置（字段与 `lib/config.js` 的 clientConfig 对齐）。 */
			const FALLBACK = {
				wake: { word: "壹号", aliases: ["一号", "1号", "壹號", "伊号", "依号"], inlineCommand: true },
				language: "zh-CN",
				sleep: { idleTimeoutMs: 60000, keepWakeWord: true, chime: true },
				asr: { engine: "webspeech", httpReady: false, httpModel: "whisper-1", maxSegmentMs: 15000 },
				tts: { engine: "browser", voice: "", rate: 1, httpReady: false, httpModel: "tts-1", localReady: false },
				polish: { enabled: true, style: "clean", timeoutMs: 8000, available: false, model: "" },
				session: { mode: "dedicated", requestedMode: "dedicated", title: "壹号语音会话", workspace: "", label: "壹号 · 常驻助手" },
				agent: { enabled: false, sessionId: "", personaActive: false, steer: true },
				// 两层架构：宿主缺失时路由视为关闭（没有 worker 可切）。
				routing: { enabled: false, workers: [], reportPollMs: 1500 },
				answers: { questionTimeoutMs: 60000, chime: true, repeatOnce: true },
				// 需求④统一互动流：宿主缺失时视为关闭（没有宿主就没有审批/汇报可播）。
				interactions: { enabled: false, announceApprovals: true, announceQuestions: true, pollMs: 1500, catchupWindowMs: 600000 },
				// 全局记忆。宿主缺失时一律视为未生效 —— 它本来就只能在宿主侧注册，
				// 这里给 `global:false` 是为了让面板有一句确定的"未开启"而不是 `undefined`。
				memory: { global: false, active: false },
				// 轮次门槛：宿主缺失时也必须有一份可用默认值，否则客户端会以
				// `undefined` 建 `TurnGate`（退化成内置默认，但界面显示会缺字段）。
				turn: { silenceMs: 3000, maxTurnMs: 300000, echoGuard: true, steerWhileThinking: false, bargeMinChars: 4 },
				/**
				 * V2.4.8 工单确认闸。默认与 `lib/config.js` 的 `normalizeConfig()` 对齐
				 * （`enabled: true` / 20s / 60 字），宿主缺失时也应该先确认再派单 ——
				 * 派单有副作用，"多问一句"永远比"派错一次"便宜。
				 */
				confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60 },
				/**
				 * V2.5 任务持久化（需求 3）。默认与 `lib/config.js` 对齐（念完追问、
				 * 窗口 10 分钟）。宿主缺失时也**保持追问** —— 追问是结果闭环的必要一步，
				 * 少了它任务会永远停在"专家跑完"这个中间态上。
				 */
				tasks: { announce: true, confirmWindowMs: 600000 },
				/**
				 * V2.7 本地规则库（常用闲聊 / 基础控制的免 LLM 应答）。
				 * 宿主缺失时**保持开着** —— 它不依赖宿主，纯本地判定，没有理由关。
				 */
				smallTalk: { enabled: true },
				ui: { position: "bottom-right", accent: "#2f6bff", showTranscript: true },
				capabilities: { polishAvailable: false, asrHttpReady: false, ttsHttpReady: false, agentAvailable: false },
			};

			/** 宿主配置的全局变量名（与 `index.js` 的 `CLIENT_CONFIG_GLOBAL` 一致）。 */
			const GLOBAL = "__VOICE_ASSISTANT_CONFIG__";

			/**
			 * 读取并补全配置。
			 *
			 * 逐层合并而不是整体替换：宿主半未来新增字段时，旧客户端仍能拿到
			 * 完整的默认值，不会因为某个子对象缺失整块 `undefined` 崩掉。
			 *
			 * @returns 合并后的配置。
			 */
			function readConfig() {
				const injected =
					typeof globalThis !== "undefined" && globalThis[GLOBAL] !== null && typeof globalThis[GLOBAL] === "object"
						? globalThis[GLOBAL]
						: null;
				const base = FALLBACK;
				if (injected === null) return { config: base, fromHost: false };
				return {
					fromHost: true,
					config: {
						wake: { ...base.wake, ...(injected.wake ?? {}) },
						language: injected.language ?? base.language,
						sleep: { ...base.sleep, ...(injected.sleep ?? {}) },
						asr: { ...base.asr, ...(injected.asr ?? {}) },
						tts: { ...base.tts, ...(injected.tts ?? {}) },
						polish: { ...base.polish, ...(injected.polish ?? {}) },
						session: { ...base.session, ...(injected.session ?? {}) },
						agent: { ...base.agent, ...(injected.agent ?? {}) },
						routing: { ...base.routing, ...(injected.routing ?? {}) },
						answers: { ...base.answers, ...(injected.answers ?? {}) },
						interactions: { ...base.interactions, ...(injected.interactions ?? {}) },
						memory: { ...base.memory, ...(injected.memory ?? {}) },
						turn: { ...base.turn, ...(injected.turn ?? {}) },
						/**
						 * V2.4.8 工单确认闸。
						 *
						 * ⚠️ 这一层**必须**在白名单里，否则宿主下发了也会被静默丢掉：
						 * `readConfig()` 是**逐层合并**而非整体替换（这样宿主新增字段时
						 * 旧客户端不会整块 `undefined` 崩掉），代价是**每加一个顶层配置块
						 * 都要在这里挂一行**。漏挂的症状很隐蔽 —— `config.confirm` 是
						 * `undefined`，而 `orderGateEnabled` 的判据是
						 * `config.confirm?.enabled !== false`。`undefined !== false`
						 * **成立**，于是"闸开着"碰巧是对的，功能看起来正常；
						 * 但 `timeoutMs` / `template` / `maxTaskChars` 全部读不到
						 * （调试面报 `null`），用户自定义的时限与文案**静默失效**。
						 * 真机探针正是靠"时限读到 null"抓到它的。
						 */
						confirm: { ...base.confirm, ...(injected.confirm ?? {}) },
						/**
						 * V2.5 任务持久化（需求 3）。
						 *
						 * ⚠️ 与上面 `confirm` 同一条纪律：**每加一个顶层配置块都要在这里
						 * 挂一行**。漏挂的症状同样是"看着正常、参数静默失效" ——
						 * `tasks.announce` 读成 `undefined`，而判据若写成
						 * `!== false` 就碰巧成立，追问照发；但 `confirmWindowMs` 读成
						 * `undefined`，确认窗口退化成代码里的兜底常量，用户改的配置
						 * **一点作用都没有**。诊断面 `__xfvDebug.tasks().configured`
						 * 专堵这条假绿。
						 */
						tasks: { ...base.tasks, ...(injected.tasks ?? {}) },
						/**
						 * V2.7 本地规则库。
						 *
						 * ⚠️ 与 `confirm` / `tasks` 同一条纪律：**每加一个顶层配置块都要在
						 * 这里挂一行**。漏挂时 `config.smallTalk` 是 `undefined`，而
						 * `smallTalkEnabled()` 的判据是 `!== false` —— `undefined !== false`
						 * **成立**，于是"功能开着"碰巧是对的、看起来一切正常，但用户
						 * 显式设的 `enabled: false`（排查"是不是规则库吞了话"时唯一的
						 * 逃生口）**静默失效**，那条排查路径就被堵死了。
						 */
						smallTalk: { ...base.smallTalk, ...(injected.smallTalk ?? {}) },
						ui: { ...base.ui, ...(injected.ui ?? {}) },
						capabilities: { ...base.capabilities, ...(injected.capabilities ?? {}) },
					},
				};
			}

			/** 统一日志前缀，便于在混杂的控制台里过滤。 */
			function log(...args) {
				console.log("[壹号]", ...args);
			}

			/** 统一告警前缀。 */
			function warn(...args) {
				console.warn("[壹号]", ...args);
			}

			/** 客户端请求默认超时（毫秒）：避免宿主重启或断流时 fetch 永久挂死状态机。 */
			const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

			/**
			 * 调本机 API（带超时与可选外部 AbortSignal）。
			 *
			 * @param path - 相对前缀的路径，如 `/polish`。
			 * @param options - `{ method, body, headers, timeoutMs?, signal? }`。
			 * @returns 解析后的响应；非 2xx 时抛错（`error` 字段作为 message）。
			 */
			async function request(path, options = {}) {
				const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
					? options.timeoutMs
					: DEFAULT_REQUEST_TIMEOUT_MS;
				const externalSignal = options.signal ?? null;
				let controller = null;
				let timer = null;
				let onExternalAbort = null;
				if (typeof AbortController === "function") {
					controller = new AbortController();
					if (externalSignal?.aborted) {
						controller.abort(externalSignal.reason);
					} else if (externalSignal && typeof externalSignal.addEventListener === "function") {
						onExternalAbort = () => controller.abort(externalSignal.reason);
						externalSignal.addEventListener("abort", onExternalAbort, { once: true });
					}
					timer = setTimeout(() => {
						try {
							controller.abort(new Error("request-timeout"));
						} catch {
							controller.abort();
						}
					}, timeoutMs);
				}
				try {
					const fetchInit = {
						method: options.method ?? "POST",
						headers: options.headers,
						body: options.body,
					};
					if (controller !== null) fetchInit.signal = controller.signal;
					const response = await fetch(`${API_PREFIX}${path}`, fetchInit);
					if (!response.ok) {
						let detail = `http-${response.status}`;
						try {
							const payload = await response.json();
							if (typeof payload?.error === "string") detail = payload.error;
							if (typeof payload?.detail === "string") detail += `: ${payload.detail}`;
						} catch {
							// 响应不是 JSON（例如 405 纯文本），保留状态码即可。
						}
						throw new Error(detail);
					}
					return response;
				} finally {
					if (timer !== null) clearTimeout(timer);
					if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === "function") {
						externalSignal.removeEventListener("abort", onExternalAbort);
					}
				}
			}

			/**
			 * 请求转录润色。
			 * @param text - 原始转录。
			 * @param context - 可选背景（V2.6 话头断点）。只进宿主润色的系统提示，
			 *   不混进用户原话，避免模型把断点当正文输出。
			 * @returns `{ text, via, reason? }`。
			 */
			async function polish(text, context = "") {
				const response = await request("/polish", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(typeof context === "string" && context !== "" ? { text, context } : { text }),
				});
				return response.json();
			}

			/**
			 * 请求意图路由（两层架构第一层）。
			 * @param text - 已润色的指令文本。
			 * @returns `{ worker, task, via, ms? }`；失败时由调用方降级。
			 */
			async function route(text) {
				const response = await request("/route", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text }),
				});
				return response.json();
			}

			/**
			 * 联合请求润色 + 意图路由（单次 LLM 往返）。
			 * @param text - 原始转录文本。
			 * @param context - 可选话头断点背景。
			 */
			async function polishAndRoute(text, context = "") {
				const response = await request("/polish-and-route", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(typeof context === "string" && context !== "" ? { text, context } : { text }),
				});
				return response.json();
			}

			/**
			 * V2.1：探测本项目内置识别后端（SenseVoice / Whisper）是否就绪。
			 *
			 * 不依赖任何 DSH 插件是否安装 —— 这是插件自己的 HTTP API。
			 * @returns `{ ok, enabled, sensevoice, whisper, dataRoot }`；不可用时抛错由调用方吞。
			 */
			async function asrStatus() {
				const response = await request("/asr/status", { method: "GET" });
				return response.json();
			}

			/**
			 * V2.1：把归一化后的 16 kHz PCM16 WAV 交给本项目内置识别。
			 *
			 * @param engine - `sensevoice` / `whisper`。
			 * @param audioBase64 - 纯 base64（不含 data URI 前缀）。
			 * @param language - 语言提示。
			 * @returns `{ text, via, engine }`。
			 */
			async function asrTranscribe(engine, audioBase64, language = "auto") {
				const response = await request("/asr/local", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ engine, audioBase64, language }),
					timeoutMs: 30000,
				});
				return response.json();
			}

			/**
			 * 二进制 WAV 直传内置识别：省去浏览器 base64 编码与 JSON 包裹开销。
			 *
			 * @param engine - `sensevoice` / `whisper`。
			 * @param wavBytes - 16 kHz 单声道 PCM16 WAV 字节。
			 * @param language - 语言提示。
			 * @returns `{ text, via, engine }`。
			 */
			async function asrTranscribeWav(engine, wavBytes, language = "auto") {
				const query = new URLSearchParams({ engine: String(engine ?? ""), language: String(language ?? "auto") });
				const response = await request(`/asr/local?${query.toString()}`, {
					method: "POST",
					headers: { "content-type": "audio/wav" },
					body: wavBytes,
					timeoutMs: 30000,
				});
				return response.json();
			}

			/**
			 * V2.8：预热内置识别的子进程（把冷启动提前）。
			 *
			 * @param engine - `sensevoice` / `whisper`；不传则宿主按配置推断。
			 * @returns `{ ok, engine, ms, pid?, already?, error? }`；链路不通时 `null`。
			 */
			async function asrWarm(engine = "") {
				try {
					const body = engine === "" ? {} : { engine };
					const response = await request("/asr/warm", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
						timeoutMs: 60000,
					});
					return await response.json();
				} catch (error) {
					warn("ASR 预热失败（不影响识别，只是首句仍慢）", error?.message ?? error);
					return null;
				}
			}

			/**
			 * V1.3：把任务委托给 worker 后台执行（当场返回，不切会话）。
			 * @param worker - worker id。
			 * @param task - 路由改写后的任务文本。
			 * @returns `{ ok, jobId?, workerId, label?, error? }`。
			 */
			async function delegate(worker, task, sessionId = "") {
				const payload = { worker, task };
				if (sessionId !== "") payload.sessionId = sessionId;
				const response = await request("/delegate", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload),
				});
				return response.json();
			}

			/**
			 * V1.7：列出专家（管理命令用）。
			 * @returns `{ ok, workers, custom, tombstones, problems, dir }`。
			 */
			async function listExperts() {
				const response = await request("/experts", { method: "GET" });
				return response.json();
			}

			/**
			 * V1.7：新增一位专家。
			 * @param spec - `{ id?, label, description, persona?, skills? }`。
			 * @returns `{ ok, expert?, speech?, error? }`。
			 */
			async function addExpert(spec) {
				const response = await request("/experts", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(spec),
				});
				return response.json();
			}

			/**
			 * V1.7：删除一位专家（内置专家写墓碑）。
			 * @param id - 专家 id。
			 * @returns `{ ok, id?, mode?, speech?, error? }`。
			 */
			async function removeExpert(id) {
				const response = await request(`/experts/${encodeURIComponent(id)}`, { method: "DELETE" });
				return response.json();
			}

			/** V1.8：列出专家会话（不传 id = 全部）。 */
			async function listSessions(workerId = "") {
				const suffix = workerId === "" ? "" : `/${encodeURIComponent(workerId)}`;
				const response = await request(`/sessions${suffix}`, { method: "GET" });
				return response.json();
			}

			/** V1.8：为专家开新会话。 */
			async function createSession(workerId, label = "") {
				const response = await request(`/sessions/${encodeURIComponent(workerId)}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ label }),
				});
				return response.json();
			}

			/** V1.8：切换专家的活跃会话。 */
			async function switchSession(workerId, sessionId) {
				const response = await request(`/sessions/${encodeURIComponent(workerId)}/switch`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId }),
				});
				return response.json();
			}

			/**
			 * V2.4 需求④：改一个专家会话的状态（活跃 / 挂起 / 完结）。
			 *
			 * 这是**唯一**的状态写入口 —— 界面上勾选、语音命令都走它，落到宿主同一个
			 * 状态机。任务派发路径不会调它（需求④：状态变更必须由用户确认）。
			 *
			 * @param workerId - 专家 id。
			 * @param sessionId - 目标会话。
			 * @param status - `"active"` / `"suspended"` / `"finished"`。
			 * @returns `{ ok, session?, error?, speech? }`。
			 */
			async function setSessionStatus(workerId, sessionId, status) {
				const response = await request(`/sessions/${encodeURIComponent(workerId)}/status`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId, status }),
				});
				return response.json();
			}

			/** V2.4 需求③：手动给专家会话改名。 */
			async function renameSession(workerId, sessionId, label) {
				const response = await request(`/sessions/${encodeURIComponent(workerId)}/rename`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId, label }),
				});
				return response.json();
			}

			/** V1.8：关闭专家的一个会话。 */
			async function closeSession(workerId, sessionId) {
				const response = await request(`/sessions/${encodeURIComponent(workerId)}/${encodeURIComponent(sessionId)}`, {
					method: "DELETE",
				});
				return response.json();
			}

			/**
			 * V1.3：按 after 游标取回 worker 的完成要点（按完成时间升序）。
			 * @param after - 毫秒时间戳，或 `"latest"`（首帧只取游标、不重放历史）。
			 * @returns `{ reports: [{seq,at,label,summary,ok,speech,...}], cursor }`。
			 */
			async function reports(after) {
				const query = after === undefined || after === null ? "" : `?after=${encodeURIComponent(String(after))}`;
				const response = await request(`/reports${query}`, { method: "GET", timeoutMs: 8000 });
				return response.json();
			}

			/**
			 * 需求④：按 `at` 游标取回**统一互动流**（权限审核 / 模型提问 / 结果汇报）。
			 *
			 * 与 `reports()` 并存而不是取而代之：`reports` 仍被既有调用与冒烟脚本
			 * 使用；这条流是"需要用户知道的事"的更宽口径。两者数据有重叠（汇报），
			 * 但客户端只**播报其中一条**（见 controller 的 `interactionCursor` 注释），
			 * 否则同一条汇报会被念两遍。
			 *
			 * @param after - 毫秒时间戳，或 `"latest"`（首帧只取游标、不重放历史）。
			 * @returns `{ interactions: [{seq,at,kind,key,label,speech,detail}], cursor }`。
			 */
			async function interactions(after) {
				const query = after === undefined || after === null ? "" : `?after=${encodeURIComponent(String(after))}`;
				const response = await request(`/interactions${query}`, { method: "GET", timeoutMs: 8000 });
				return response.json();
			}

			/**
			 * V2.5 结果确认（需求 3）：把用户对**已播报结果**的原话交给宿主判定。
			 *
			 * ## 为什么把原话发上去、不由客户端判
			 *
			 * 「这句是确认完成，还是不满意要重做」的词表必须**只有一处**
			 * （`lib/task-status.js` 的 `classifyTaskReply`）。客户端再写一份必然漂移，
			 * 而漂移的后果是"界面上说已确认、库里还停在待播报"，两边永远对不上。
			 * 与工单闸同一条纪律：**判据在宿主、措辞在宿主，客户端只发原话、只念返回的话**。
			 *
			 * @param id - 任务 id（汇报里带的 `jobId`）。
			 * @param text - 用户原话。
			 * @returns `{ ok, action, matched, reason?, task?, speech }`。
			 */
			async function taskReply(id, text) {
				const response = await request(`/tasks/${encodeURIComponent(String(id))}/reply`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text: String(text ?? "") }),
				});
				return response.json();
			}

			/**
			 * V2.5 结果确认（需求 3）：告诉宿主「结果已经真的念出来了」。
			 *
			 * 「结果播报完成」是需求 4 里的一个**独立状态**，而宿主不知道浏览器何时
			 * 念完 —— 所以由客户端在播报返回后回调它。宿主据此 `run_done` → `announced`
			 * 并回一句**追问**（"可以确认完成吗？"），客户端接着念。
			 *
			 * 幂等：已经播报过时宿主返回 `first:false` 且 `speech` 为空，
			 * 不会把同一条汇报重播一遍（客户端轮询/重试都可能重复调用）。
			 *
			 * @param id - 任务 id。
			 * @param speech - 客户端实际念出的文案（入库存档，排障"到底念了什么"）。
			 * @returns `{ ok, first, task?, speech }`。
			 */
			async function taskAnnounce(id, speech = "") {
				const response = await request(`/tasks/${encodeURIComponent(String(id))}/announce`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ speech: String(speech ?? "") }),
				});
				return response.json();
			}

			/**
			 * 需求变更：**点名一个任务**（"任务 7 怎么样了" / "给任务 7 追加：换成 hg38"）。
			 *
			 * ## 为什么客户端只发原话、不做任何解析
			 *
			 * 用户裁定的规则是「任务边界由用户指定」，而判定"这句在指哪个任务"要靠
			 * 词表与编号解析（`parseTaskRef`），**词表只能有一份**。客户端自己再认一遍
			 * "任务"两个字，就又多出一份判据 —— 漂移的后果是"客户端认为是查询、宿主
			 * 认为是追加"，两边对同一句话的处置不同（本项目反复吃过这个亏）。
			 *
			 * 所以客户端把**用户原话**整句发上去，宿主判定并回一句可直接念的话术。
			 *
			 * ## 三种 kind 的处置（调用方按它走）
			 *
			 * - `none`   → 不是点名，**继续走普通指令链路**（这轮不该被消费）；
			 * - `query`  → 念 `speech`，这一轮被消费（用户就是想听进度）；
			 * - `append` → 念 `speech`（核对句），等用户点头后再调 `taskAppend`。
			 *
			 * @param text - 用户原话。
			 * @returns `{ ok, kind, short, rest, matched, found?, accepted?, task?, speech? }`。
			 */
			async function taskRef(text) {
				const response = await request("/tasks/ref", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text: String(text ?? "") }),
				});
				return response.json();
			}

			/**
			 * 需求变更：**确认之后真正追加**（同一 task id 补要求并重跑）。
			 *
			 * 与工单闸完全同构：`taskRef` 只做判定与念核对句（无副作用），本函数在
			 * 用户点头之后才落库并重派。合成一步的话，识别错的追加会**直接改掉**任务
			 * 正文并重跑 —— 用户还没来得及看见就走了。
			 *
			 * @param id - 任务 id（从 `taskRef` 的 `task.id` 取）。
			 * @param addition - 已切好的追加正文（`taskRef` 返回的 `rest`）。
			 * @returns `{ ok, id, short, task?, speech, error? }`。
			 */
			async function taskAppend(id, addition) {
				const response = await request(`/tasks/${encodeURIComponent(String(id))}/append`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ addition: String(addition ?? "") }),
				});
				return response.json();
			}

			/**
			 * V2.5 进度汇总（需求 2）：未了结的任务 + 可直接念的 `speech`。
			 *
			 * ## ⚠️ 这个函数**目前没有调用方**（诚实记录，别误以为是死代码疏忽）
			 *
			 * 需求 2 的「便于告诉用户进度」**已经有出口，而且比这个更好**：
			 * 用户的"任务到哪了"是一句自然语言，走的是正常指令链路 →
			 * 根助手（壹号）。而宿主侧 `registerTaskMemory()` 已经把进度**主动
			 * 注入了它的上下文**（每次组装 prompt 现读任务库）。
			 *
			 * 为什么不让客户端规则匹配"进度"字样、直接念这个接口的 `speech`：
			 *   1. **判据会重复**：`renderProgressSpeech` 已经写在宿主，客户端再
			 *      按关键词拦一道，就又多出一份"什么算问进度"的判据（本项目反复
			 *      吃过判据漂移的亏）；
			 *   2. **问答被截断**：用户很少只问"进度"两个字 —— "刚才那个报表到哪了"
			 *      后面往往跟着"顺便把日期的口径改成上季度"。规则拦下来只会念一段
			 *      固定文案，**后半句直接丢掉**；
			 *   3. **语气对不上**：走 LLM 才能顺着他刚才那句话回答，而不是播报
			 *      一段模板。
			 *
			 * 留着它是为了**探针与排障**（真机上一步拿到"库里现在有几个任务、
			 * 卡在哪儿"），以及将来若要做"面板上的进度卡片"可直接复用它。
			 * 若哪天决定改成语音直答，**判据必须落在宿主**（同 `/tasks` 的纪律）。
			 *
			 * @returns `{ ok, total, counts, items, speech }`。
			 */
			async function tasks() {
				const response = await request("/tasks", { method: "GET" });
				return response.json();
			}

			/**
			 * V1.6：取专家工作态（卡通桌宠的忙闲 + 当前任务）。
			 * @returns `{ at, workers:[{id,label,busy,task,...}], activeCount }`；失败返回 null。
			 */
			async function activities() {
				try {
					const response = await request("/activities", { method: "GET", timeoutMs: 8000 });
					return await response.json();
				} catch {
					return null;
				}
			}

			/**
			 * 请求上游转写（仅 http 引擎使用）。
			 * @param blob - 音频。
			 * @param language - 语言提示。
			 * @returns `{ text }`。
			 */
			async function transcribe(blob, language) {
				const response = await request("/asr", {
					method: "POST",
					headers: {
						"content-type": blob.type === "" ? "audio/webm" : blob.type,
						"x-voice-language": language,
					},
					body: blob,
					timeoutMs: 30000,
				});
				return response.json();
			}

			/**
			 * 请求上游合成（仅 http 引擎使用）。
			 * @param text - 要念的文本。
			 * @param options - `{ signal? }`。
			 * @returns `{ blob }`。
			 */
			async function synthesize(text, options = {}) {
				const response = await request("/tts", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text }),
					timeoutMs: 12000,
					signal: options?.signal ?? null,
				});
				return { blob: await response.blob() };
			}

			/**
			 * 请求本机 WAV 合成（Windows SAPI5 宿主直出 WAV，供 WebAudio 播放与信号级回音相减）。
			 * @param text - 要念的文本。
			 * @param options - `{ rate?, voice?, signal? }`。
			 * @returns `{ blob }`。
			 */
			async function synthesizeLocal(text, options = {}) {
				const response = await request("/tts/local", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						text,
						rate: options.rate ?? 1,
						voice: options.voice ?? "",
					}),
					timeoutMs: 12000,
					signal: options?.signal ?? null,
				});
				return { blob: await response.blob() };
			}

			/**
			 * 探测宿主健康状态（含能力自省）。
			 * @returns 健康体；失败返回 `null`。
			 */
			async function health() {
				try {
					const response = await request("/health", { method: "GET", timeoutMs: 8000 });
					return await response.json();
				} catch {
					return null;
				}
			}

			__exports({ readConfig, log, warn, polish, route, polishAndRoute, asrStatus, asrTranscribe, asrTranscribeWav, asrWarm, delegate, listExperts, addExpert, removeExpert, listSessions, createSession, switchSession, setSessionStatus, renameSession, closeSession, reports, interactions, taskReply, taskAnnounce, taskRef, taskAppend, tasks, activities, transcribe, synthesize, synthesizeLocal, health });
		});

		__def("core/session.js", (__exports, __req) => {
			/**
			 * 会话桥（客户端）：把语音指令送进 DSH 会话，并把回答读出来。
			 *
			 * ## 会话从哪来：常驻 agent 优先
			 *
			 * `persistent`（默认）：retain 宿主在 DSH 层创建的**常驻 agent**会话
			 * （`config.agent.sessionId`，由宿主半 `lib/agent.js` 在启动时建好）。
			 * 语音链路不创建、也不需要打开任何 UI 会话 —— 用户对着电脑说话就行。
			 * 拿不到常驻 agent（精简 profile、宿主创建失败）时降级为 `dedicated`：
			 * 自建「壹号语音会话」，行为与旧版一致。
			 *
			 * ## 为什么 retain 而不是 binding
			 *
			 * `ctx.sessions.binding(id)` 只借"已经存在"的绑定，会话被其他视图释放后
			 * 就会失效（语音链路会在几分钟后静默断掉）。`retain` 显式持有一份引用，
			 * 生命周期归本插件所有，直到插件卸载。
			 *
			 * ## 只念新的
			 *
			 * 订阅 `eventSource` 前先把当前窗口的最大 `seq` 记为水位线。否则会话一打开，
			 * 历史里的所有 assistant 消息会被一次性念出来 —— 这是接入 TTS 时最经典的
			 * 翻车现场。常驻模式同样要水位线：agent 跨休眠续存，历史只会长。
			 */
			const { assistantTextOf } = __req("core/text.js");
			const { log, warn } = __req("core/runtime.js");

			/** 事件水位线的初始值（早于任何真实 seq）。 */
			const NO_SEQ = -1;

			/**
			 * 历史回放的时间容差（毫秒）。
			 *
			 * 判据是"事件的 `time` 是否早于绑定时刻"。留这段余量是为了容忍
			 * 浏览器与 DSH 服务的时钟差（远程访问时可能差几秒）：没有余量的话，
			 * 时钟快 1s 的浏览器会把**刚发生的新事件**也判成历史而丢掉。
			 * 历史动辄早几分钟，2s 余量远小于两者间隔，不会漏放历史。
			 */
			const HISTORY_SKEW_MS = 2000;

			/** 语音会话桥。 */
			class VoiceSession {
				/**
				 * @param options - `{ ctx, config, onTurnStart, onTurnEnd, onQuestionCall, onStatus, onError }`。
				 */
				constructor(options) {
					this.ctx = options.ctx;
					this.config = options.config;
					/**
					 * 会话 eq 水位的持久化存储（需求②，可空）。
					 *
					 * 由控制器注入（`createSeqWatermark()`）—— 放在这里而不是自己 new，
					 * 是为了让单测能把一个内存实现塞进来，也让"存储可不可用"这件事
					 * 有一个统一的出处。
					 */
					this.seqWatermark = options.seqWatermark ?? null;
					/** 绑定时采用持久化水位时的值（`null` = 用的是窗口水位，排障用）。 */
					this.savedCursorUsed = null;
					this.onTurnStart = options.onTurnStart ?? (() => {});
					this.onTurnEnd = options.onTurnEnd ?? (() => {});
					/**
					 * 发现一次 `ask_user_question` 调用时回调（主路径，见 `handleEvent`）。
					 *
					 * 为什么不走 `onTurnStart` 之类既有回调转一手：`tool/call` 与 turn
					 * 边界是**正交**的 —— 一次 turn 里可能既有工具调用又有最终回答，
					 * 混进 turn 回调会让"提问"和"回答"的语义互相污染。
					 */
					this.onQuestionCall = options.onQuestionCall ?? (() => {});
					this.onStatus = options.onStatus ?? (() => {});
					this.onError = options.onError ?? (() => {});

					this.sessionId = null;
					/** 会话来源：`persistent`（常驻 agent）| `dedicated` | `dedicated-fallback` | `switched`。 */
					this.mode = "";
					this.reference = null;
					this.binding = null;
					this.unsubscribe = null;
					/** 已处理到的事件序号。 */
					this.cursor = NO_SEQ;
					/** 当前 turn 里累积的 assistant 文本（按 step 覆盖，取最后一段）。 */
					this.turnText = "";
					this.ensuring = null;
					/**
					 * 显式指定的绑定目标（`switchTo` 设的）。
					 *
					 * 与 `sessionId` 的区别：`sessionId` 是"已经绑上了谁"，这个是"接下来要绑谁"。
					 * 分开是为了让 `createAndBind` 能区分三种意图 —— 跟随常驻 agent、自建一个、
					 * 还是绑死用户点名的那个。有了它，`switchTo` 不必重写整段绑定逻辑。
					 */
					this.pinnedId = null;
					/**
					 * 当前 pin 是否由**路由层**设置（区别于用户手动跨会话切换）。
					 *
					 * 两者都把 `mode` 置为 `switched`，但语义相反：
					 *   - 用户手动 pin（`routerPinned === false`）：比自动路由更强的意图
					 *     表达，路由让位，直到用户切回常驻助手；
					 *   - 路由 pin（`routerPinned === true`）：**每条指令都该重新路由**，
					 *     下一条话可能该换专家。
					 * 没有这个标记，第一次路由之后 `mode` 恒为 `switched`、路由被自己的
					 * 产物关掉（真机冒烟抓到：`smoke-questions` 报"期望 persistent
					 * 实际 switched"，即第一条指令路由后全部后续指令不再路由）。
					 */
					this.routerPinned = false;
					/**
					 * 最近几次 `prompt()` 的**原始**返回与异常（环形，保留 8 条）。
					 *
					 * 为什么留这个：`ask()` 把失败统一转成 `Error` 抛给上层，上层再包一层
					 * 人话提示。原始返回里那些 `ok:false` 的 `code` / `message` 就丢了，
					 * 而"提交到底被没被接受"恰恰只能从原始返回判断。排障时靠它一眼看清
					 * 「是提交被拒了」还是「提交成功、错误另有来源」。
					 */
					this.promptLog = [];
				}

				/**
				 * 确保会话就绪（幂等；并发调用共享同一次创建）。
				 *
				 * @param options - `{ open }`：是否在界面上打开该会话。
				 * @returns 会话绑定，或 `null`（DSH 会话服务不可用）。
				 */
				async ensure(options = {}) {
					if (this.binding !== null) {
						if (options.open === true) this.openInUi();
						return this.binding;
					}
					if (this.ensuring !== null) return this.ensuring;

					this.ensuring = this.createAndBind(options).finally(() => {
						this.ensuring = null;
					});
					return this.ensuring;
				}

				/** 是否应使用常驻 agent 会话。 */
				usingPersistent() {
					return (
						this.config.session?.mode === "persistent" &&
						this.config.agent?.enabled === true &&
						typeof this.config.agent?.sessionId === "string" &&
						this.config.agent.sessionId !== ""
					);
				}

				/**
				 * 真正创建/绑定会话。
				 *
				 * persistent 模式：直接 retain 常驻 agent 的 sessionId；retain 失败
				 * （会话不存在/宿主没建成）就降级为自建会话，别让语音链路整体断掉。
				 * @param options - `{ open }`。
				 */
				async createAndBind(options) {
					const sessions = this.ctx.get("sessions");
					if (!sessions) {
						this.onError(new Error("sessions-service-unavailable"));
						return null;
					}
					try {
						if (this.sessionId === null && this.pinnedId !== null) {
							// 用户点名要绑的那个（跨会话切换）。优先级最高 —— 连常驻 agent 都让位。
							this.sessionId = this.pinnedId;
							this.mode = "switched";
							log("绑定指定会话", this.sessionId);
						}
						if (this.sessionId === null && this.usingPersistent()) {
							this.sessionId = this.config.agent.sessionId;
							this.mode = "persistent";
							log("使用常驻 agent 会话", this.sessionId);
						}
						if (this.sessionId === null) {
							const created = await sessions.create(
								this.config.session.workspace !== "" ? { cwd: this.config.session.workspace } : {},
							);
							this.sessionId = created;
							this.mode = "dedicated";
							log("已创建语音会话", created);
						}

						let reference;
						try {
							reference = sessions.retain(this.sessionId, { source: "voice-assistant" });
						} catch (error) {
							// 只有**常驻会话**失败才降级自建（agent 可能没建成）；
							// 用户点名的会话绑不上就是绑不上，降级会悄悄换走目标、更糟。
							if (this.mode !== "persistent") throw error;
							warn("常驻 agent 会话不可用，降级为自建会话", error);
							this.sessionId = null;
							this.mode = "dedicated-fallback";
							return this.createAndBind(options);
						}
						this.reference = reference;
						let binding = reference.binding;
						if (binding === undefined || binding === null) {
							try {
								binding = await reference.ready;
							} catch (error) {
								binding = reference.binding;
								if (binding === undefined || binding === null) throw error;
							}
						}
						this.binding = binding;
						this.bindEvents(binding);
						if (options.open === true) this.openInUi();
						this.onStatus({ kind: "session-ready", sessionId: this.sessionId });
						return binding;
					} catch (error) {
						warn("会话准备失败", error);
						this.onError(error instanceof Error ? error : new Error(String(error)));
						return null;
					}
				}

				/** 在界面上打开语音会话（用户能看到逐句文本）。 */
				openInUi() {
					if (this.sessionId === null) return;
					const workspace = this.ctx.get("uiWorkspace");
					if (workspace && typeof workspace.openSession === "function") {
						try {
							workspace.openSession(this.sessionId);
						} catch (error) {
							// 打开失败不影响语音链路本身，只是用户看不到文本。
							warn("打开语音会话失败", error);
						}
					}
				}

				/** ── 跨会话：列出 / 切换 / 新建 ─────────────────────────────────── */

				/**
				 * 列出可以"把语音指令投过去"的会话。
				 *
				 * 只读 `ctx.sessions.list` 的快照（本地投影，不发请求）；需要更新的
				 * 列表时调 `refresh()`，那是宿主往返，由调用方决定要不要付这个代价。
				 *
				 * 过滤掉两类：
				 *   - `origin === 'subagent'`：子代理会话，按普通 id 投喂会被宿主拒
				 *     （`session/agent-busy`），列出来只会让用户选了报错；
				 *   - `blank === true`：空白会话，还没内容，投进去等于新建。
				 *
				 * @returns `{ id, title, cwd, running, current }[]`，最近的在前。
				 */
				listTargets() {
					const sessions = this.ctx.get("sessions");
					const snapshot = sessions?.list?.getSnapshot?.();
					const state = snapshot?.state ?? snapshot;
					const ids = Array.isArray(state?.ids) ? state.ids : [];
					const byId = state?.byId !== null && typeof state?.byId === "object" ? state.byId : {};
					const out = [];
					for (const id of ids) {
						const row = byId[id];
						if (row === null || row === undefined) continue;
						if (row.origin === "subagent") continue;
						if (row.blank === true) continue;
						out.push({
							id: row.id ?? id,
							title: typeof row.displayTitle === "string" && row.displayTitle !== "" ? row.displayTitle : String(row.title ?? id),
							cwd: typeof row.cwd === "string" ? row.cwd : "",
							running: row.running === true,
							// 常驻模式下列表里那个就是当前目标；否则比 pinnedId/sessionId。
							current: this.binding !== null && (row.id ?? id) === this.sessionId,
						});
					}
					return out;
				}

				/**
				 * 把语音指令的目标**切到**另一个会话。
				 *
				 * ## 切换必须重建整条订阅链，不能只换 sessionId
				 *
				 * 水位线（`cursor`）与时间地板（`floorTime`）都是**相对某一条会话**算的：
				 *   - `cursor` 是那条会话的 seq，换会话后毫无意义；
				 *   - `floorTime` 是"绑定时刻 − 2s"，专为拦住那条会话的历史回放。
				 * 只换 id 不重置这两样，新会话的历史就会整批灌进来被当成新事件念出去 ——
				 * 正是本项目已经踩过的那类"翻车现场"（见 `bindEvents` 的长注释）。
				 * 所以这里先 `dispose()` 释放旧引用与订阅，再走一遍完整的 `ensure()`。
				 *
				 * @param sessionId - 目标会话 id。
				 * @param options - `{ router?: boolean }`：由路由层发起的切换置 `routerPinned`。
				 * @returns 是否切换成功。
				 */
				async switchTo(sessionId, options = {}) {
					const id = typeof sessionId === "string" ? sessionId.trim() : "";
					if (id === "") return false;
					if (this.binding !== null && this.sessionId === id) {
						// 目标没变也要刷新归属：用户手动 pin 之后路由想切回同一会话时，
						// 归属必须翻成路由的（否则后续指令会被"用户手动 pin"挡住不路由）。
						if (options.router === true) this.routerPinned = true;
						return true;
					}
					this.dispose();
					this.sessionId = null;
					this.mode = "";
					this.cursor = NO_SEQ;
					this.turnText = "";
					this.pinnedId = id;
					this.routerPinned = options.router === true;
					const binding = await this.ensure({ open: false });
					if (binding === null) {
						// 切不过去就退回常驻会话，别把用户留在"没有目标"的状态。
						this.pinnedId = null;
						this.routerPinned = false;
						this.sessionId = null;
						await this.ensure({ open: false });
						return false;
					}
					this.onStatus({ kind: "session-switched", sessionId: this.sessionId });
					return true;
				}

				/**
				 * 当前绑定的人类可读描述（界面用）。
				 *
				 * `sessionId` 是 8 位十六进制串，直接显示给用户等于没显示。这里把它
				 * 翻成"常驻助手 / 某个会话的标题 / 语音专用会话"，用户才看得懂
				 * 现在说的话会进哪儿 —— 跨会话功能唯一真正重要的信息就是这个。
				 *
				 * @returns `{ mode, label, id }`。
				 */
				describe() {
					const id = this.sessionId;
					if (id === null || id === undefined) return { mode: "", label: "尚未建立", id: null };
					if (this.mode === "persistent") return { mode: this.mode, label: "壹号 · 常驻助手", id };
					if (this.mode === "dedicated-fallback") return { mode: this.mode, label: "语音专用会话（常驻不可用，已降级）", id };
					if (this.mode === "dedicated") return { mode: this.mode, label: "语音专用会话", id };
					const row = this.listTargets().find((item) => item.id === id);
					if (row !== undefined) return { mode: this.mode, label: row.title, id };
					return { mode: this.mode, label: String(id).slice(0, 8), id };
				}

				/**
				 * 新建一个会话，并把语音目标切过去。
				 *
				 * 用 `ctx.sessions.create()`（宿主侧创建）而不是 `uiWorkspace.startSession()`：
				 * 后者要往编辑器草稿里放文本、依赖 UI 导航选中，语音链路没有"当前选中"
				 * 这个概念（`uiWorkspace` 也不暴露读面）。直接 create + switchTo 更确定：
				 * 建好就绑上，随后 `ask()` 的指令自然落进这个新会话。
				 *
				 * @param options - `{ cwd, title }`。
				 * @returns 新会话 id，或 `null`（服务不可用/创建失败）。
				 */
				async createAndSwitch(options = {}) {
					const sessions = this.ctx.get("sessions");
					if (sessions === null || sessions === undefined || typeof sessions.create !== "function") {
						this.onError(new Error("sessions-service-unavailable"));
						return null;
					}
					const cwd = typeof options.cwd === "string" && options.cwd.trim() !== "" ? options.cwd.trim() : this.config.session.workspace;
					try {
						const created = await sessions.create(cwd === "" ? {} : { cwd });
						const id = typeof created === "string" ? created : created?.sessionId;
						if (typeof id !== "string" || id === "") throw new Error("create-returned-no-id");
						const ok = await this.switchTo(id);
						if (!ok) return null;
						this.onStatus({ kind: "session-created", sessionId: id, title: options.title ?? "" });
						return id;
					} catch (error) {
						warn("新建会话失败", error);
						this.onError(error instanceof Error ? error : new Error(String(error)));
						return null;
					}
				}

				/** 切回常驻助手会话（跨会话聊完之后的"回家"）。 */
				async switchToPersistent() {
					if (!this.usingPersistent()) return false;
					this.dispose();
					this.sessionId = null;
					this.mode = "";
					this.cursor = NO_SEQ;
					this.turnText = "";
					this.pinnedId = null;
					this.routerPinned = false;
					const binding = await this.ensure({ open: false });
					return binding !== null;
				}

				/**
				 * 订阅事件窗口。
				 *
				 * ## 为什么光有 seq 水位线不够（真机实测踩坑）
				 *
				 * 常驻 agent 的**历史是异步水合的**，不是在 `retain()` 返回时就位：
				 *
				 * ```
				 * retain() 返回 → getSnapshot().entries === []   → 水位线 = -1
				 *        ↓ 84ms
				 * 116 条历史整批灌入（seq 0..115，含几分钟前的 turn）
				 * ```
				 *
				 * 水位线按"窗口里有多大 seq"算，窗口是空的就只能定成 −1，于是**没挡住任何东西**。
				 * 紧接着历史里那条**上一轮失败的 `turn/end`**（`reason.kind === "error"`）
				 * 被当成刚发生的事重放 —— 现象极具误导性：
				 * **回答念出来了，界面却同时挂着一条陈年报错**，而且每次刷新页面都复现。
				 *
				 * 实测证据（`__xfvDebug.hydration()` + `fails()`）：
				 * `bindEntryCount:0`、`cursorAtBind:-1`、绑定后 84ms 触发 `fail()`，
				 * 而 `prompt()` 的原始返回是 `{"ok":true,"value":{"accepted":true}}` —— 提交本身成功。
				 *
				 * ## 改用事件自带的 `time` 当前置地板
				 *
				 * 每条事件都有服务端时间戳（`{ type, seq, time, data }`），它**不受水合时机影响**：
				 * 历史事件的 `time` 一律远早于我们绑定的时刻，新事件一律晚于。
				 * 所以判据是：
				 *
				 * ```
				 * time < boundAt - HISTORY_SKEW_MS  →  历史回放：只推进游标，不触发回调
				 * ```
				 *
				 * ## 这套判据的适用前提（重要）
				 *
				 * 它依赖「浏览器时钟 ≈ 服务端时钟」。设 δ = 浏览器时钟 − 服务端时钟：
				 *
				 * | 情形 | 结果 |
				 * |---|---|
				 * | `δ ≈ 0`（本机 / 同机部署） | 正确：历史被拦、新事件放行 |
				 * | `δ > +2s`（浏览器偏快） | **新事件也会被当历史拦掉** |
				 * | `δ < 0`（浏览器偏慢） | 历史可能漏放（不会漏掉新事件） |
				 *
				 * 本插件面向的是**同机部署**（`127.0.0.1:3080`，浏览器与服务在同一台机器，
				 * δ 基本为 0），所以取 2s 余量足够。两处保险：
				 * ① seq 水位线仍然生效 —— 窗口在绑定时已就绪（非本机首次加载之外的多数情形）
				 * 时由它兜住，时间地板只是补"窗口为空"那个缺口；
				 * ② 若真要用于远程访问且两端时钟差很大，应把 `HISTORY_SKEW_MS` 调大，
				 * 或改为由服务端下发"水合完成"标记（见第九节升级路线）。
				 *
				 * 兜底：若某个旧 `turn/start`…`turn/end` 整段因时钟差漏放，
				 * 它同样是**完整**漏放，`turnText` 非空 → 会念出陈年回答。
				 * 也就是说本机制**防的是"历史整批涌入"，防不了时钟严重错位** ——
				 * 后者属于环境问题，不该用逻辑去猜。
				 *
				 * @param binding - 会话绑定。
				 */
				bindEvents(binding) {
					const source = binding.eventSource;
					if (!source || typeof source.subscribe !== "function") return;

					// 先取水位线，再做订阅：两次调用之间到达的事件会被下一次回调看到。
					const initial = source.getSnapshot();
					const initialEntries = initial?.entries ?? [];
					this.cursor = maxSeq(initialEntries, NO_SEQ);
					this.turnText = "";
					// 诊断留痕：绑定时窗口里有没有东西，决定了水位线可不可信。
					this.boundAt = Date.now();
					this.bindEntryCount = countEvents(initialEntries);
					// ## 需求②：持久化水位
					//
					// 窗口为空时 `this.cursor` 是 −1，随后历史整批灌入；那道时间地板
					// （`floorTime`）对**没有 `time` 字段的事件**是**放行**的
					// （`if (time !== null && time < floorTime)`，`time` 为 null 就不判）。
					// 于是没有时间戳的历史会被当新事件处理，助手把旧回答又念一遍。
					//
					// `seq` 是**按会话单调的整数**，天生跨刷新可比 —— 比时间戳硬得多。
					// 这里从持久化水位里取"上回处理到哪"，取它和窗口最大 seq 的较大值：
					// 窗口里有内容时用它（更可信），窗口为空时靠持久化记录兜住。
					const savedSeq = this.seqWatermark?.read(this.sessionId);
					if (Number.isFinite(savedSeq) && savedSeq > this.cursor) {
						this.cursor = savedSeq;
						this.savedCursorUsed = savedSeq;
					} else {
						this.savedCursorUsed = null;
					}
					this.cursorAtBind = this.cursor;
					/** 历史回放的时间地板（见方法注释）。 */
					this.floorTime = this.boundAt - HISTORY_SKEW_MS;
					/** 被判定为历史回放而拦下的事件数（诊断用）。 */
					this.skippedHistory = 0;

					this.unsubscribe = source.subscribe(() => {
						const snapshot = source.getSnapshot();
						const entries = snapshot?.entries ?? [];
						for (const entry of entries) {
							if (entry === null || typeof entry !== "object") continue;
							if (entry.type !== "event") continue;
							const event = entry.event;
							const seq = typeof event?.seq === "number" ? event.seq : null;
							if (seq !== null && seq <= this.cursor) continue;
							// 历史回放：推进游标（避免反复评估）但不触发回调。
							const time = typeof event?.time === "number" ? event.time : null;
							if (time !== null && time < this.floorTime) {
								this.skippedHistory += 1;
								this.advanceCursor(seq);
								continue;
							}
							// ## 需求②：没有时间戳的事件不能默认放行
							//
							// 旧实现只判 `time !== null`，于是 `time` 缺失的事件**直接放行**
							// （见上面那句 `time !== null && …`）。刷新时代价是水位归零、
							// 历史整批灌入，其中的无时间戳事件会被当成新事件念出来 ——
							// 表现就是"前面汇报过的内容再打开又播一遍"。
							//
							// 绑定时刻已有一批历史（`bindEntryCount > 0`）说明窗口是
							// "带着历史"进来的：这时 `seq <= cursorAtBind` 的一律算历史。
							// 反过来窗口为空（本机首次加载）时不能这么判 —— 那时后续
							// 整批灌入的都是要处理的新事件。
							if (time === null && this.bindEntryCount > 0 && seq !== null && seq <= this.cursorAtBind) {
								this.skippedHistory += 1;
								this.advanceCursor(seq);
								continue;
							}
							this.advanceCursor(seq);
							this.handleEvent(event);
						}
					});
				}

				/**
				 * 推进事件水位（需求②：落持久化，让"处理到哪"跨刷新有效）。
				 * @param seq - 事件序号（`null` = 该事件没有 seq，忽略）。
				 */
				advanceCursor(seq) {
					if (seq === null || !Number.isFinite(seq) || seq <= this.cursor) return;
					this.cursor = seq;
					// 落盘失败只是丢持久化，不该影响本轮处理（`write` 内部只前进不后退）。
					try {
						this.seqWatermark?.write(this.sessionId, seq);
					} catch {
						// 存储不可用：退化成旧的"仅内存"行为，不抛。
					}
				}

				/**
				 * 处理单个会话事件。
				 *
				 * ## 负载在 `data` 里（实测踩坑）
				 *
				 * DSH 的会话事件形状是 `{ type, seq, time, data }` —— **业务字段全在
				 * `data` 下**，顶层只有 type/seq/time。早期版本按扁平结构读
				 * （`event.turn` / `event.reason` / `event.message`），结果全部拿到
				 * `undefined`：turn 边界照常触发（type 是对的）但 reason 永远为空、
				 * assistant 文本永远是空串 —— 现象是"回答念不出来"却又"看不出哪里错"。
				 *
				 * 这里统一先解一层 `data`，同时**兼容扁平形态**（老版本/测试桩），
				 * 免得把已有桩件全打翻。
				 *
				 * @param event - 会话事件。
				 */
				handleEvent(event) {
					if (event === null || typeof event !== "object") return;
					const payload = event.data !== null && typeof event.data === "object" ? event.data : event;
					// 提问旁听走**同一条事件流**（在 switch 之前，因为它与 turn 边界正交：
					// `tool/call` 发生在 turn 中间，不该等 turn 结束才处理）。
					//
					// 为什么必须从这里读、而不是只订阅 `userQuestions` 投影：
					// 投影对 `tool/call` 先判 `fold.timed`，而 `timed` 由 tool schema
					// 是否声明 `timeout` 决定；`dsh-tool-ask-user` 默认 `mode: legacy`
					// → **投影恒空**。原始事件流没有这道闸门。详见 questions.js 顶部。
					if (event.type === "tool/call") this.onQuestionCall(event);
					switch (event.type) {
						case "turn/start":
							this.turnText = "";
							this.onTurnStart({ turn: payload.turn });
							break;
						case "assistant/message": {
							// 每个 step 一条 assistant/message；取**最后一条**作为本 turn 的回答，
							// 因为多步任务里真正给用户看的结论在最后。
							// assistantTextOf 自己兼容 {data:{message}} 与 {message} 两种形态。
							const text = assistantTextOf(event);
							if (text.trim() !== "") this.turnText = text;
							break;
						}
						case "turn/end":
							this.onTurnEnd({ turn: payload.turn, reason: payload.reason, text: this.turnText });
							this.turnText = "";
							break;
						default:
							break;
					}
				}

				/**
				 * 把一句（已润色的）指令送进会话。
				 *
				 * @param text - 指令文本。
				 * @param mode - `"queue"`（默认，开新 turn）或 `"steer"`（插进正在跑的 turn）。
				 * @returns 是否被宿主接受。
				 */
				async ask(text, mode = "queue") {
					// 常驻 / 切换模式下都不自动打开 UI：语音就是"不占会话"的使用方式；
					// 想看记录可以自己点开（dedicated 模式仍自动打开，沿用旧行为）。
					const binding = await this.ensure({ open: this.mode === "dedicated" });
					if (binding === null) return false;
					const content = String(text ?? "").trim();
					if (content === "") return false;
					try {
						const result = await binding.session.prompt([{ type: "text", text: content }], mode);
						this.recordPrompt(mode, content, result, null);
						if (result !== null && typeof result === "object" && result.ok === false) {
							const failure = result.error ?? {};
							throw new Error(String(failure.message ?? failure.code ?? "prompt-rejected"));
						}
						return true;
					} catch (error) {
						this.recordPrompt(mode, content, undefined, error);
						warn(mode === "steer" ? "插话提交失败" : "指令提交失败", error);
						this.onError(error instanceof Error ? error : new Error(String(error)));
						return false;
					}
				}

				/**
				 * 记一条 `prompt()` 的原始结果。
				 * @param mode - `queue` | `steer`。
				 * @param content - 提交的文本。
				 * @param result - `prompt()` 的原始返回（异常时为 `undefined`）。
				 * @param error - 抛出的异常，或 `null`。
				 */
				recordPrompt(mode, content, result, error) {
					this.promptLog.push({
						at: Date.now(),
						mode,
						text: content.slice(0, 80),
						ok: error === null ? result?.ok ?? "(非对象)" : "(throws)",
						error: error === null ? undefined : String(error?.message ?? error),
						raw: error === null ? safeJson(result) : undefined,
					});
					if (this.promptLog.length > 8) this.promptLog.shift();
				}

				/**
				 * 思考中插话纠偏：steer 进正在运行的 turn（agent 在下一个 step 边界消费）。
				 * @param text - 纠偏文本。
				 * @returns 是否被接受。
				 */
				async steer(text) {
					return this.ask(text, "steer");
				}

				/** 中断当前 turn（用户说"停"或点击打断时用）。 */
				async cancel() {
					if (this.binding === null) return;
					try {
						await this.binding.session.cancel();
					} catch (error) {
						warn("取消失败", error);
					}
				}

				/** 释放引用与订阅。 */
				dispose() {
					if (typeof this.unsubscribe === "function") {
						try {
							this.unsubscribe();
						} catch {
							// 已经释放。
						}
						this.unsubscribe = null;
					}
					if (this.reference !== null) {
						try {
							this.reference.release();
						} catch (error) {
							warn("释放会话引用失败", error);
						}
						this.reference = null;
					}
					this.binding = null;
				}
			}

			/**
			 * 取事件窗口里最大的 seq。
			 * @param entries - `SessionEventLikeEntry[]`。
			 * @param fallback - 无 seq 时的兜底。
			 */
			function maxSeq(entries, fallback) {
				let max = fallback;
				for (const entry of entries) {
					if (entry === null || typeof entry !== "object" || entry.type !== "event") continue;
					const seq = entry.event?.seq;
					if (typeof seq === "number" && seq > max) max = seq;
				}
				return max;
			}

			/**
			 * 数一数窗口里有多少条真正的事件（诊断用）。
			 * @param entries - 事件窗口条目。
			 * @returns 事件条数。
			 */
			function countEvents(entries) {
				let total = 0;
				for (const entry of entries) {
					if (entry !== null && typeof entry === "object" && entry.type === "event") total += 1;
				}
				return total;
			}

			/**
			 * 安全序列化（用于诊断日志，任何异常都不该影响主链路）。
			 * @param value - 任意值。
			 * @returns 截断后的 JSON 字符串。
			 */
			function safeJson(value) {
				if (value === undefined) return "(undefined)";
				try {
					const text = JSON.stringify(value);
					return typeof text === "string" ? text.slice(0, 400) : String(value);
				} catch {
					return "(unserializable)";
				}
			}

			__exports({ VoiceSession });
		});

		__def("core/silence-preference.js", (__exports, __req) => {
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
			const SILENCE_PREFERENCE_KEY = "xfv:v1:stop-silence-ms";

			/** 面板可选档位（毫秒），升序。最小档与宿主夹取下界一致。 */
			const STOP_DURATION_OPTIONS = [500, 1000, 2000, 3000, 5000];

			/** 「跟随配置」在 `<select>` 里的哨兵值（0 不在合法档位里）。 */
			const FOLLOW_CONFIG = 0;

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
			function normalizeSilencePreference(value) {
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
			function readSilencePreference(store) {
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
			function writeSilencePreference(value, store) {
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
			function formatSeconds(ms) {
				const seconds = ms / 1000;
				return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
			}

			/** 面板选项（含「跟随配置」一项，供 UI 直接渲染）。 */
			function stopDurationOptions(effectiveMs) {
				const base = Number.isFinite(effectiveMs) && effectiveMs > 0 ? formatSeconds(effectiveMs) : "0.5";
				return [
					{ value: String(FOLLOW_CONFIG), label: `跟随配置（${base} 秒）` },
					...STOP_DURATION_OPTIONS.map((ms) => ({ value: String(ms), label: `静音 ${formatSeconds(ms)} 秒` })),
				];
			}

			__exports({ SILENCE_PREFERENCE_KEY, STOP_DURATION_OPTIONS, FOLLOW_CONFIG, normalizeSilencePreference, readSilencePreference, writeSilencePreference, formatSeconds, stopDurationOptions });
		});

		__def("core/small-talk.js", (__exports, __req) => {
			/**
			 * 本地规则库：常用闲聊与基础控制的**免 LLM** 应答（V2.7）。
			 *
			 * ## 它省掉的是什么
			 *
			 * 说一句「你好」，在当前链路上要走**三跳含 LLM 的往返**才算完：
			 *
			 * ```
			 * 识别 ─▶ /polish（润色，LLM，实测往返 0.3–0.9s）
			 *      ─▶ /route （路由，LLM，实测往返 1.0–1.5s；冷启动约 6.0s）
			 *      ─▶ 根 agent（壹号，又一轮 LLM）
			 * ```
			 *
			 * 三跳里每一跳都在"想"，而「你好」根本不需要想。用户的主观感受就是
			 * **"说句你好要等好几秒"**。规则库把这一类话在**本地**接住：零网络往返、
			 * 零 LLM，命中的那一句当场就有回复。这是本模块存在的唯一理由。
			 *
			 * ## 为什么判据是"整串恰好命中"而不是子串包含
			 *
			 * 与 `work-order.js` 同一条纪律（那里踩过子串包含把「我不确认」判成
			 * 「确认」的坑）。这里的方向更危险：**子串包含会把真指令吃掉** ——
			 * 若「你好」做子串匹配，那么
			 *
			 *   「你好，帮我查一下任务 7」→ 判成问候 → 用户真正的指令**就此消失**，
			 *   而且界面上看起来"助手答了话"，用户很难怀疑是规则库吞的。
			 *
			 * 所以只认**归一化后整串**恰好等于某条已知说法；尾部允许跳过不携带
			 * 语义的助词（「你好呀」→「你好」），但**绝不做子串包含**
			 * （`tests/small-talk.test.mjs` 有专门的对照断言钉住这一条）。
			 *
			 * ## ⚠️ 回复必须 ≥ 4 个净字符（否则自回声挡不住）
			 *
			 * `echo.js` 的文本级回声防线有 **4 字下限**（`MIN_ECHO_LENGTH`），
			 * 短于它的文本**根本不参与比对**。而规则库的回复是**要用嘴念出去的** ——
			 * 念出去的每个字都可能被麦克风录回来。若回复只有 2–3 字
			 * （「再见」「不客气」），录回来时越不过下限，会被当成**用户的新指令**
			 * 再走一轮 —— 变成助手自己跟自己说话，而且停不下来。
			 *
			 * 这与工单闸「确认吗」只有 3 字属同一类坑（见 `controller.speakAside()`
			 * 的长注释）。所以本文件**每一条回复都 ≥ 4 个净字符**，
			 * `tests/small-talk.test.mjs` 有一条对照把整个词表逐条量一遍。
			 *
			 * ## 与工单闸 / 结果确认的耦合（改词表前必读）
			 *
			 * 调用点排在**所有上下文判据之后**：
			 *
			 *   点名任务 → 追加确认 → 工单闸 → 结果确认 → 提问回答 → **规则库** → 普通指令
			 *
			 * 这是刻意的：前面那几个判据回答的是"用户在回助手刚说过的话"，语境比
			 * "通用闲聊"强得多。与此同时，本词表**刻意不收**工单闸的词表词
			 * （`CONFIRM_WORDS` / `CANCEL_WORDS` 里的「好」「好的」「确认」「可以」
			 * 「对」「不是」「算了」…）—— 否则用户对工单说一句「好的」，会在这里
			 * 被当成闲聊回掉，工单**永远等不到确认**。`tests/small-talk.test.mjs`
			 * 有一组交叉断言（两个词表不得相交）把这个约束钉死。
			 */

			/**
			 * 可在**串尾**跳过的助词（只影响尾部，不影响中间）。
			 *
			 * 与 `work-order.js` 的 `FILLER_WORDS` 同源但更窄：这里只需要处理
			 * 「你好呀」「谢谢你啊」这类**尾缀语气词**，不需要在成分之间穿针
			 * （本模块的每条规则都是整句，不是词的组合）。
			 *
			 * `不` / `没` **绝不能**进来 —— 「不好」剥不出「好」是对的，但
			 * 「你好不好」若被剥成「你好」，问候判定就会吃掉一个**真问题**。
			 */
			const FILLER_WORDS = ["一下", "呀", "啊", "吧", "啦", "哦", "噢", "嗯", "哪", "了", "嘛", "哈", "呗", "哟", "喽"];
			/** 按长度降序，保证多字助词先被尝试（否则 `一` 会先吃掉 `一下` 的头）。 */
			const FILLER_SORTED = [...FILLER_WORDS].sort((a, b) => b.length - a.length);

			/**
			 * 规则表。`action` 决定命中之后做什么：
			 *   - `reply` → 只出声回一句（不动状态机）；
			 *   - `sleep` → 回一句后进休眠（用户明确表示不用了）；
			 *   - `stop`  → 掐掉正在念的播报，并出声确认（否则用户不知道听没听见）。
			 */
			const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

			function formatTimeReply(now) {
				const d = now instanceof Date ? now : new Date();
				const hh = d.getHours();
				const mm = d.getMinutes();
				return mm === 0 ? `现在是${hh}点整。` : `现在是${hh}点${String(mm).padStart(2, "0")}分。`;
			}

			function formatDateReply(now, offsetDays = 0, label = "今天") {
				const base = now instanceof Date ? new Date(now.getTime()) : new Date();
				if (offsetDays !== 0) base.setDate(base.getDate() + offsetDays);
				const y = base.getFullYear();
				const m = base.getMonth() + 1;
				const day = base.getDate();
				const w = WEEKDAYS[base.getDay()];
				return offsetDays === 0
					? `${label}是${y}年${m}月${day}日，星期${w}。`
					: `${label}是${m}月${day}日，星期${w}。`;
			}

			function formatWeekdayReply(now) {
				const d = now instanceof Date ? now : new Date();
				return `今天是星期${WEEKDAYS[d.getDay()]}，${d.getMonth() + 1}月${d.getDate()}日。`;
			}

			function formatExpertsReply(context) {
				const workers = Array.isArray(context?.workers) ? context.workers : [];
				const names = workers
					.filter((w) => w && w.id !== "general")
					.map((w) => String(w.label ?? w.id).trim())
					.filter(Boolean);
				if (names.length === 0) return "当前由我直接为您处理任务，您可以随时添加专业专家。";
				return `当前可用的专家有：${names.join("、")}。有相关需求直接说就行。`;
			}

			function formatStatusReply(context) {
				const pending = Number(context?.pendingDelegations ?? 0);
				if (pending > 0) return `我在线待命中，当前有${pending}个专家任务正在后台运行。`;
				return "我在线待命中，当前没有后台任务，您有什么需要请直接说。";
			}

			function formatRepeatReply(context) {
				const last = typeof context?.lastAnswer === "string" ? context.lastAnswer.trim() : "";
				if (last === "") return "刚才还没有播报内容，您请直接说需求。";
				return last.length > 120 ? `${last.slice(0, 120)}。` : last;
			}

			function assistantNameOf(context) {
				const raw = typeof context?.wakeWord === "string" ? context.wakeWord.trim() : "";
				return raw !== "" ? raw : "壹号";
			}

			const SMALL_TALK_RULES = [
				{
					id: "greeting",
					action: "reply",
					reply: "你好，我在。",
					phrases: ["你好", "您好", "哈喽", "嗨", "早上好", "中午好", "下午好", "晚上好"],
				},
				{
					id: "greeting_extra",
					action: "reply",
					reply: "你好，壹号在线，请说。",
					render: (ctx) => `你好，${assistantNameOf(ctx)}在线，请说。`,
					phrases: [
						"早安", "午安", "早", "hello", "hi", "有人吗",
						"壹号你好", "壹号在吗", "你好壹号",
						"一号你好", "一号在吗", "你好一号",
						"1号你好", "1号在吗", "你好1号",
					],
				},
				{
					id: "thanks",
					action: "reply",
					reply: "不用客气。",
					phrases: ["谢谢", "谢谢你", "多谢", "感谢", "辛苦了", "太感谢了", "非常感谢", "谢谢壹号", "谢谢一号", "谢谢1号"],
				},
				{
					id: "bye",
					action: "reply",
					reply: "再见，有需要再叫我。",
					phrases: ["再见", "拜拜", "回见", "回头聊", "下次见", "先这样", "没事了", "没什么事了"],
				},
				{
					id: "identity",
					action: "reply",
					reply: "我是壹号，你的语音助手。",
					render: (ctx) => `我是${assistantNameOf(ctx)}，你的语音助手。`,
					phrases: ["你是谁", "你叫什么", "你叫什么名字", "你是什么", "介绍一下你自己", "自我介绍一下"],
				},
				{
					id: "ability",
					action: "reply",
					reply: "我能听懂你的指令，分派给合适的专家，完成后向你汇报。",
					phrases: ["你能做什么", "你会做什么", "你有什么功能", "你都能干什么", "你可以做什么", "你能帮我做什么"],
				},
				{
					id: "attendance",
					action: "reply",
					reply: "我在，请说。",
					phrases: ["你在吗", "在不在", "你在不在", "听得见吗", "听得到吗", "能听见吗", "能听清吗", "听清了吗"],
				},
				{
					id: "time_now",
					action: "reply",
					reply: "现在时间已为您查看。",
					render: (ctx) => formatTimeReply(ctx?.now),
					phrases: ["现在几点", "几点了", "现在几点了", "当前时间", "现在什么时间", "报时", "报一下时间", "几点钟了"],
				},
				{
					id: "date_today",
					action: "reply",
					reply: "今天的日期已为您查看。",
					render: (ctx) => formatDateReply(ctx?.now, 0, "今天"),
					phrases: ["今天几号", "今天几月几号", "今天日期", "今天是几号", "今天什么日子", "几号了", "今天几月几日"],
				},
				{
					id: "weekday_today",
					action: "reply",
					reply: "今天星期已为您查看。",
					render: (ctx) => formatWeekdayReply(ctx?.now),
					phrases: ["今天星期几", "今天是星期几", "今天周几", "今天是周几", "今天礼拜几", "今天是礼拜几", "星期几", "周几", "礼拜几"],
				},
				{
					id: "date_tomorrow",
					action: "reply",
					reply: "明天的日期已为您查看。",
					render: (ctx) => formatDateReply(ctx?.now, 1, "明天"),
					phrases: ["明天几号", "明天几月几号", "明天星期几", "明天周几", "明天是几号"],
				},
				{
					id: "date_yesterday",
					action: "reply",
					reply: "昨天的日期已为您查看。",
					render: (ctx) => formatDateReply(ctx?.now, -1, "昨天"),
					phrases: ["昨天几号", "昨天星期几", "昨天周几"],
				},
				{
					id: "experts_list",
					action: "reply",
					reply: "我可以帮您调度各位专业专家。",
					render: (ctx) => formatExpertsReply(ctx),
					phrases: ["有哪些专家", "有什么专家", "专家列表", "你有哪些专家", "谁能干活", "都有哪些专家"],
				},
				{
					id: "assistant_status",
					action: "reply",
					reply: "我在线待命中，您请直接说。",
					render: (ctx) => formatStatusReply(ctx),
					phrases: ["当前状态", "你在干嘛", "你在做什么", "现在什么状态", "现在忙吗", "在忙吗"],
				},
				{
					id: "repeat_last",
					action: "reply",
					reply: "刚才还没有播报内容，您请说。",
					render: (ctx) => formatRepeatReply(ctx),
					phrases: ["再说一遍", "没听清", "刚刚说什么", "刚才说什么", "重复一遍", "重说一遍", "你再说一遍", "再念一遍"],
				},
				{
					id: "help_usage",
					action: "reply",
					reply: "直接说出需求就行，专业分析我会派给对应专家，播报时说停一下可以随时打断。",
					phrases: ["怎么用", "怎么使用", "使用帮助", "帮助", "帮帮我", "怎么操作"],
				},
				{
					id: "mic_test",
					action: "reply",
					reply: "能听清，麦克风和语音识别都很正常。",
					phrases: ["测试", "测试一下", "语音测试", "试音", "麦克风测试"],
				},
				{
					id: "praise",
					action: "reply",
					reply: "谢谢夸奖，有需要随时吩咐。",
					phrases: ["真棒", "干得漂亮", "做得不错", "很不错", "太好了", "厉害", "真厉害", "不错", "干得好", "非常好", "太棒了"],
				},
				{
					id: "apology",
					action: "reply",
					reply: "没关系的，您直接说就行。",
					phrases: ["不好意思", "抱歉", "对不起", "打扰了", "不好意思打扰了"],
				},
				{
					id: "ack_casual",
					action: "reply",
					reply: "好的，还有别的事随时说。",
					phrases: ["明白了", "知道了", "懂了", "了解", "收到", "没问题", "我明白了", "我知道了", "我懂了", "行吧"],
				},
				{
					id: "wait_a_sec",
					action: "reply",
					reply: "好的，我在这等您，想好了直接说。",
					phrases: ["等一下", "等等", "稍等", "稍等一下", "等会儿", "等我一下", "让我看看", "让我想想"],
				},
				{
					id: "comfort_chat",
					action: "reply",
					reply: "辛苦啦，休息一下，有需要随时叫我。",
					phrases: ["累了", "好累", "有点累", "无聊", "好无聊", "太难了", "好困", "困了"],
				},
				{
					id: "sleep",
					action: "sleep",
					reply: "好，我先休息。",
					phrases: ["休眠", "睡觉", "睡吧", "去睡觉", "睡觉吧", "晚安", "进入休眠"],
				},
				{
					id: "stop",
					action: "stop",
					reply: "好，我停下。",
					phrases: ["停止播报", "别念了", "别说了", "安静", "闭嘴"],
				},
			];

			/**
			 * 归一化：去标点、空白、符号并转小写。
			 *
			 * 与 `work-order.js` 的 `normalizeOrderReply()` 同一口径。**助词不在这里剥**
			 * —— 剥了会把词表词自己剥坏（`睡觉吧` → `睡觉`，字典键随之失真）。
			 * 助词的让路交给 `stripTrailingFillers()`，只在**串尾**发生。
			 *
			 * @param text - 识别到的原文。
			 * @returns 归一化后的串（可能为空串）。
			 */
			function normalizeSmallTalk(text) {
				if (typeof text !== "string") return "";
				return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
			}

			/**
			 * 剥掉串尾的语气助词（**不剥成空串**）。
			 *
			 * 循环剥离以覆盖「你好呀啊」这类叠用，但最多三轮（防病态输入）。
			 * 循环条件里的 `out.length > filler.length` 保证剥完非空 —— 否则一句
			 * 只有助词的话（「嗯」）会被剥成空串，而空串不该匹配任何规则。
			 *
			 * @param text - 已归一化的串。
			 * @returns 去掉尾部助词后的串。
			 */
			function stripTrailingFillers(text) {
				let out = text;
				for (let guard = 0; guard < 3; guard += 1) {
					let cut = false;
					for (const filler of FILLER_SORTED) {
						if (out.length > filler.length && out.endsWith(filler)) {
							out = out.slice(0, out.length - filler.length);
							cut = true;
							break;
						}
					}
					if (!cut) break;
				}
				return out;
			}

			/**
			 * 判断这句话是不是"规则库能接住的常用话"。
			 *
			 * @param text - 整轮发言原文（已剥唤醒词）。
			 * @returns `{ id, action, reply, matched }` 或 `null`（未命中 → 调用方走正常链路）。
			 */
			function classifySmallTalk(text, context = {}) {
				const normalized = normalizeSmallTalk(text);
				if (normalized === "") return null;
				const stripped = stripTrailingFillers(normalized);

				const dynamicName = typeof context?.wakeWord === "string" ? normalizeSmallTalk(context.wakeWord) : "";
				const customGreeting =
					dynamicName !== "" && dynamicName !== "壹号"
						? new Set([`${dynamicName}你好`, `${dynamicName}在吗`, `你好${dynamicName}`])
						: null;
				const customThanks =
					dynamicName !== "" && dynamicName !== "壹号" ? `谢谢${dynamicName}` : "";

				for (const rule of SMALL_TALK_RULES) {
					const extraPhrases =
						rule.id === "greeting_extra" && customGreeting !== null
							? [...customGreeting]
							: rule.id === "thanks" && customThanks !== ""
								? [customThanks]
								: [];
					for (const phrase of [...rule.phrases, ...extraPhrases]) {
						const key = normalizeSmallTalk(phrase);
						if (key === "") continue;
						// 整串命中（原样）或剥尾助词后命中（「你好呀」）。**不做子串包含**。
						if (key === normalized || key === stripped) {
							let reply = rule.reply;
							if (typeof rule.render === "function") {
								try {
									const dynamic = String(rule.render(context) ?? "").trim();
									if (normalizeSmallTalk(dynamic).length >= 4) reply = dynamic;
								} catch {
									// 渲染异常回落静态文案
								}
							}
							return { id: rule.id, action: rule.action, reply, matched: phrase };
						}
					}
				}
				return null;
			}

			__exports({ SMALL_TALK_RULES, normalizeSmallTalk, classifySmallTalk });
		});

		__def("core/text.js", (__exports, __req) => {
			/**
			 * 文本处理：播报前清洗、分句、从会话事件里取回答文本。
			 *
			 * ## 为什么播报前一定要洗
			 *
			 * agent 的回答是 **Markdown**，而 TTS 会把符号当字念出来：
			 * `**加粗**` 念成"星号星号加粗星号星号"，`[链接](url)` 把整条 URL 念一遍，
			 * 代码块会把缩进和括号全念出来。这不是"不够优雅"，是根本没法听。
			 *
			 * 所以播报走一条独立的清洗管线，与界面显示彻底分开：
			 * 界面保留完整 Markdown，播报只留"能听懂的那部分"。
			 */

			/** 代码块围栏。 */
			const FENCE = /```[\s\S]*?```/g;
			/** 行内代码。 */
			const INLINE_CODE = /`([^`]*)`/g;
			/** 图片：整条丢掉（无法朗读）。 */
			const IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
			/** 链接：保留文字，丢掉 URL。 */
			const LINK = /\[([^\]]*)\]\([^)]*\)/g;
			/** 裸 URL。 */
			const BARE_URL = /https?:\/\/\S+/g;
			/** HTML 标签。 */
			const TAG = /<[^>]+>/g;
			/** 强调与标题标记。 */
			const EMPHASIS = /(^|\s)([#>*_~]{1,6}|-{3,})(\s|$)/g;
			/** 列表前缀。 */
			const LIST_PREFIX = /^\s*(?:[-*+•]|\d+[.)])\s+/gm;
			/** 表格分隔线。 */
			const TABLE_RULE = /^\s*\|?[\s:|-]{3,}\|?\s*$/gm;
			/** 表格竖线。 */
			const TABLE_PIPE = /\|/g;
			/** Emoji（粗略范围，够用即可）。 */
			const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu;

			/**
			 * 把 Markdown 清洗成"适合朗读的纯文本"。
			 *
			 * @param text - 原始文本。
			 * @param options - `{ keepUrl }`：是否保留裸链接（默认 false，念 URL 体验极差）。
			 * @returns 纯文本。
			 */
			function stripForSpeech(text, options = {}) {
				if (typeof text !== "string") return "";
				let out = text;
				out = out.replace(FENCE, "，代码略。");
				out = out.replace(IMAGE, "");
				out = out.replace(LINK, "$1");
				if (options.keepUrl !== true) out = out.replace(BARE_URL, "（链接略）");
				out = out.replace(INLINE_CODE, "$1");
				out = out.replace(TAG, "");
				out = out.replace(TABLE_RULE, "");
				out = out.replace(TABLE_PIPE, "，");
				out = out.replace(LIST_PREFIX, "");
				out = out.replace(EMPHASIS, " ");
				out = out.replace(EMOJI, "");
				out = out.replace(/[*_`#>~|]+/g, "");
				out = out.replace(/[ \t]+/g, " ");
				out = out.replace(/\n{2,}/g, "\n");
				out = out.replace(/\n/g, "，");
				// 竖线/换行转换后常留下"空格 + 逗号"的组合，读出来会多一次停顿感；
				// 统一收成紧贴的逗号。
				out = out.replace(/\s*，\s*/g, "，");
				out = out.replace(/，{2,}/g, "，");
				out = out.replace(/^，+/, "").replace(/，+$/, "").trim();
				return out;
			}

			/**
			 * 按句子切分播报片段。
			 *
			 * 为什么要切：一条几百字的回答一次性塞进 `speechSynthesis.speak()`，
			 * 用户在念到一半时想打断/追问，取消的粒度太粗；而且某些浏览器对
			 * 超长 utterance 会静默截断。按句切分后可以逐句播、逐句取消。
			 *
			 * @param text - 已清洗的文本。
			 * @param maxLen - 单段字符上限。
			 * @returns 片段数组（无空段）。
			 */
			function splitForSpeech(text, maxLen = 80) {
				const source = typeof text === "string" ? text.trim() : "";
				if (source === "") return [];
				const sentences = source.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? [source];
				const chunks = [];
				for (const sentence of sentences) {
					const piece = sentence.trim();
					if (piece === "") continue;
					if (piece.length <= maxLen) {
						chunks.push(piece);
						continue;
					}
					// 超长句按逗号再切；仍超长就硬切（宁可断，也不能被浏览器截断）。
					for (const clause of piece.split(/(?<=[，,、])/)) {
						if (clause.length <= maxLen) {
							chunks.push(clause);
							continue;
						}
						for (let i = 0; i < clause.length; i += maxLen) chunks.push(clause.slice(i, i + maxLen));
					}
				}
				return chunks.filter((chunk) => chunk.replace(/[\s，,。.！!？?；;]/g, "") !== "");
			}

			/**
			 * 从一段消息内容里拼出纯文本。
			 *
			 * 兼容三种形态（不同版本的 DSH 与不同 provider 会给出不同结构）：
			 *   - 字符串；
			 *   - `{ type:'text', text }` 内容块数组；
			 *   - `{ text }` 单块。
			 *
			 * 只取 `text` 类块，**跳过推理块** —— 思维链不该被念出来。
			 *
			 * @param content - 消息内容。
			 * @returns 纯文本（可能为空串）。
			 */
			function textFromContent(content) {
				if (typeof content === "string") return content;
				if (Array.isArray(content)) {
					const parts = [];
					for (const block of content) {
						if (block === null || typeof block !== "object") continue;
						if (block.type !== undefined && block.type !== "text") continue;
						if (typeof block.text === "string") parts.push(block.text);
					}
					return parts.join("\n");
				}
				if (content !== null && typeof content === "object" && typeof content.text === "string") return content.text;
				return "";
			}

			/**
			 * 从 `assistant/message` 事件里取回答文本。
			 *
			 * 会话事件的业务字段在 `data` 下（`{ type, seq, time, data }`）。这里同时
			 * 兼容两种形态，让调用方不必关心包了几层：
			 *   - 完整事件：`{ type:'assistant/message', data:{ message } }`
			 *   - 已解包：`{ type:'assistant/message', message }`
			 * 早期只认后者，导致读到的永远是空串 —— 界面显示正常、语音却一句不念。
			 *
			 * @param event - 会话事件（完整或已解包）。
			 * @returns 纯文本（非 assistant/message 事件返回空串）。
			 */
			function assistantTextOf(event) {
				if (event === null || typeof event !== "object") return "";
				if (event.type !== "assistant/message") return "";
				const payload = event.data !== null && typeof event.data === "object" ? event.data : event;
				if (payload.interrupted === true) return "";
				const message = payload.message;
				if (message === null || typeof message !== "object") return "";
				return textFromContent(message.content);
			}

			__exports({ stripForSpeech, splitForSpeech, textFromContent, assistantTextOf });
		});

		__def("core/thread-memory.js", (__exports, __req) => {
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
			const THREAD_MEMORY_KEY = "xfv:v1:thread:";
			/** 断点快照有效期（毫秒）。 */
			const THREAD_TTL_MS = 24 * 60 * 60 * 1000;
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
			function isResumeIntent(text) {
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
			function makeResumeHint(thread, userText) {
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
			function createThreadMemory(options = {}) {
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
			function browserStorage() {
				try {
					return typeof globalThis !== "undefined" ? globalThis.localStorage ?? null : null;
				} catch {
					return null;
				}
			}

			__exports({ THREAD_MEMORY_KEY, THREAD_TTL_MS, isResumeIntent, makeResumeHint, createThreadMemory, browserStorage });
		});

		__def("core/tts.js", (__exports, __req) => {
			/**
			 * 播报器（客户端）。
			 *
			 * ## 两条引擎，一套接口
			 *
			 * - `browser`：`speechSynthesis`。零配置、零延迟、零流量，用系统自带的中文语音。
			 *   缺点是音色取决于本机装了哪些语音包（Windows 上通常是"慧慧/晓晓"那一类）。
			 * - `http`：宿主代理到 OpenAI 兼容 `/audio/speech`。音色统一、质量高，
			 *   代价是有一次网络往返（首字延迟 300–800ms）。
			 *
			 * 两者都实现 `speak(text)` / `cancel()`，上层不必关心用的是哪条。
			 *
			 * ## 为什么逐句播而不是整段播
			 *
			 * 见 `text.js` 的 `splitForSpeech`：整段塞进去，用户中途想打断时取消粒度太粗，
			 * 而且部分浏览器对超长 utterance 会静默截断（听起来像"念到一半没了"）。
			 *
			 * ## 为什么一定要 cancel 兜底
			 *
			 * `speechSynthesis` 有个著名坑：调用 `cancel()` 之后立刻 `speak()`，
			 * 新的一句会被静默丢弃。做法是 cancel 之后 `await` 一个极短延时再开口。
			 */
			const { splitForSpeech, stripForSpeech } = __req("core/text.js");
			const { SPEECH_CHUNK_MAX } = __req("core/constants.js");
			const { synthesize, synthesizeLocal, warn } = __req("core/runtime.js");

			/** cancel 之后的静默间隔（毫秒）。见文件头注释。 */
			const CANCEL_SETTLE_MS = 60;

			/**
			 * 挑一个中文语音。
			 *
			 * 优先级：配置指定 > 精确语言匹配 > 语言前缀匹配 > 任意语音。
			 * 之所以要兜底到"任意语音"，是因为有些 Linux 环境只装了一个英文语音：
			 * 这时用英文语音念中文虽然难听，但**能听见**，比静默失败强。
			 *
			 * @param voices - `speechSynthesis.getVoices()` 的结果。
			 * @param hint - 配置里的音色名（可为空）。
			 * @param language - 目标语言。
			 * @returns 选中的语音或 `null`。
			 */
			function pickVoice(voices, hint, language) {
				if (!Array.isArray(voices) || voices.length === 0) return null;
				if (typeof hint === "string" && hint !== "") {
					const exact = voices.find((voice) => voice.name === hint);
					if (exact) return exact;
					const fuzzy = voices.find((voice) => voice.name.toLowerCase().includes(hint.toLowerCase()));
					if (fuzzy) return fuzzy;
				}
				const normalized = String(language ?? "zh-CN").toLowerCase();
				const prefix = normalized.split("-")[0];
				const exactLang = voices.find((voice) => String(voice.lang ?? "").toLowerCase() === normalized);
				if (exactLang) return exactLang;
				const prefixLang = voices.find((voice) => String(voice.lang ?? "").toLowerCase().startsWith(prefix));
				if (prefixLang) return prefixLang;
				return voices[0] ?? null;
			}

			/**
			 * 等待语音列表就绪。
			 *
			 * `getVoices()` 在部分浏览器首次调用返回空数组，要等 `voiceschanged`。
			 * 但**不能无限等**：某些环境（无音频设备的 CI、Linux 容器）永远不触发该事件，
			 * 无限等会让第一句播报永远挂住。所以给一个上限。
			 *
			 * @param timeoutMs - 上限毫秒。
			 * @returns 语音列表（可能为空数组）。
			 */
			function loadVoices(timeoutMs = 1200) {
				const synth = globalThis.speechSynthesis;
				if (!synth) return Promise.resolve([]);
				const immediate = synth.getVoices?.() ?? [];
				if (immediate.length > 0) return Promise.resolve(immediate);
				return new Promise((resolve) => {
					let settled = false;
					const finish = () => {
						if (settled) return;
						settled = true;
						synth.removeEventListener?.("voiceschanged", onChanged);
						clearTimeout(timer);
						resolve(synth.getVoices?.() ?? []);
					};
					const onChanged = () => finish();
					const timer = setTimeout(finish, timeoutMs);
					synth.addEventListener?.("voiceschanged", onChanged);
				});
			}

			/** 播报器。 */
			class Speaker {
				/**
				 * @param options - `{ getConfig, onStart?, onChunk? }`。
				 *   `onStart(cleanedText)` 在分句前给一次完整文本（话头快照要记"完整回答"）；
				 *   `onChunk(chunk, index)` 在每句**开始念之前**给一次，index 从 0 起。
				 */
				constructor(options) {
					this.getConfig = options.getConfig;
					this.onStart = options.onStart ?? (() => {});
					this.onChunk = options.onChunk ?? (() => {});
					this.onPlaybackStart = options.onPlaybackStart ?? (() => {});
					this.onPlaybackEnd = options.onPlaybackEnd ?? (() => {});
					this.onAudioReference = options.onAudioReference ?? null;
					this.onAudioReferenceStop = options.onAudioReferenceStop ?? null;
					/** 当前代：每次 cancel 递增，用来让在途的异步链自废。 */
					this.generation = 0;
					/** 正在播放的 HTMLAudioElement（兜底用）。 */
					this.audio = null;
					/** 复用的 WebAudio 播放上下文、当前节点与立即结束回调（cancel 时必须 resolve，绝不能悬挂）。 */
					this.playCtx = null;
					this.activeSource = null;
					this.activeFinish = null;
					/** 当前播报轮次的 WAV 拉取取消器（cancel 时立即中止后台预取，避免占满本机 TTS 队列）。 */
					this.activeFetchAbort = null;
					this.speaking = false;
					/** 当前播到第几句（onChunk 的 index，从 0 起）。 */
					this.chunkCursor = 0;
				}

				/** 立刻停止播报（幂等；必须立刻 resolve 在途播放 Promise，防止悬挂锁死状态机与麦克风）。 */
				cancel() {
					this.generation += 1;
					this.speaking = false;
					if (this.activeFetchAbort !== null) {
						const abort = this.activeFetchAbort;
						this.activeFetchAbort = null;
						try {
							abort.abort();
						} catch {
							// 忽略。
						}
					}
					if (this.activeSource !== null) {
						const src = this.activeSource;
						this.activeSource = null;
						try {
							src.onended = null;
							src.stop();
							src.disconnect();
						} catch {
							// 节点已结束，忽略。
						}
						try {
							this.onAudioReferenceStop?.(Date.now());
						} catch {
							// 忽略。
						}
					}
					if (this.audio !== null) {
						try {
							this.audio.pause();
							this.audio.src = "";
						} catch {
							// 音频已被回收，忽略。
						}
						this.audio = null;
					}
					if (typeof this.activeFinish === "function") {
						const finish = this.activeFinish;
						this.activeFinish = null;
						try {
							finish();
						} catch {
							// 忽略。
						}
					}
					const synth = globalThis.speechSynthesis;
					if (synth) {
						try {
							synth.cancel();
						} catch {
							// 同上。
						}
					}
				}

				/**
				 * 播报一段文本。
				 *
				 * @param text - 原始文本（可以是 Markdown，内部会清洗）。
				 * @returns 播完（或被取消）后 resolve；`{ spoken, reason }` 描述结果。
				 */
				async speak(text) {
					this.cancel();
					const generation = this.generation;
					const config = this.getConfig();
					const cleaned = stripForSpeech(text);
					const chunks = splitForSpeech(cleaned, SPEECH_CHUNK_MAX);
					if (chunks.length === 0) return { spoken: false, reason: "empty" };

					// 光标在 cancel 之后归零：每次 speak 都是一条新的话头。
					this.chunkCursor = 0;
					this.onStart(cleaned);
					this.onPlaybackStart();
					this.speaking = true;
					let usedWebAudio = false;
					const fetchAbort = typeof AbortController === "function" ? new AbortController() : null;
					this.activeFetchAbort = fetchAbort;
					try {
						if (config.tts.engine === "http" && config.tts.httpReady) {
							try {
								usedWebAudio = await this.speakViaFetchedWav(chunks, config, generation, (chunk) =>
									synthesize(chunk, { signal: fetchAbort?.signal }),
								);
								return { spoken: true, reason: "http" };
							} catch (error) {
								if (generation !== this.generation) return { spoken: true, reason: "http" };
								// 上游不可用时**不能哑火**：退回本机/系统语音，用户至少能听见。
								warn("上游 TTS 失败，退回本机语音：", error?.message ?? error);
							}
						}
						// 优先走本机宿主 WAV 合成 + AudioContext 播放：
						// 同时激活 Chromium WebRTC AEC3 与录音段级 NLMS 回音相减，并彻底消灭 SAPI5 早触发 onend。
						if (config.tts.localReady === true && this.canUseWebAudio()) {
							try {
								usedWebAudio = await this.speakViaFetchedWav(chunks, config, generation, (chunk) =>
									synthesizeLocal(chunk, { rate: config.tts.rate, voice: config.tts.voice, signal: fetchAbort?.signal }),
								);
								return { spoken: true, reason: "local-wav" };
							} catch (error) {
								if (generation !== this.generation) return { spoken: true, reason: "local-wav" };
								warn("本机 WAV TTS 失败，退回浏览器 speechSynthesis：", error?.message ?? error);
							}
						}
						if (generation !== this.generation) return { spoken: true, reason: "cancelled" };
						await this.speakViaBrowser(chunks, config, generation);
						return { spoken: true, reason: "browser" };
					} finally {
						if (this.activeFetchAbort === fetchAbort) this.activeFetchAbort = null;
						const interrupted = generation !== this.generation;
						if (!interrupted) this.speaking = false;
						this.onPlaybackEnd({ interrupted, webAudio: usedWebAudio });
					}
				}

				/**
				 * 用 `speechSynthesis` 逐句播。
				 * @param chunks - 句子片段。
				 * @param config - 归一化配置。
				 * @param generation - 调用时的代号。
				 */
				async speakViaBrowser(chunks, config, generation) {
					const synth = globalThis.speechSynthesis;
					if (!synth || typeof globalThis.SpeechSynthesisUtterance !== "function") {
						throw new Error("speech-synthesis-unavailable");
					}
					const voices = await loadVoices();
					const voice = pickVoice(voices, config.tts.voice, config.language);

					for (const chunk of chunks) {
						if (generation !== this.generation) return;
						this.onChunk(chunk, this.chunkCursor);
						this.chunkCursor += 1;
						await new Promise((resolve) => {
							const utterance = new globalThis.SpeechSynthesisUtterance(chunk);
							utterance.lang = config.language;
							utterance.rate = config.tts.rate;
							utterance.pitch = 1;
							if (voice) utterance.voice = voice;
							let done = false;
							let timer = null;
							const finish = () => {
								if (done) return;
								done = true;
								if (timer !== null) clearTimeout(timer);
								if (this.activeFinish === finish) this.activeFinish = null;
								resolve();
							};
							this.activeFinish = finish;
							utterance.onend = finish;
							// `interrupted`/`canceled` 是主动取消的产物，不算错误。
							utterance.onerror = finish;
							try {
								synth.speak(utterance);
							} catch (error) {
								warn("speak 调用失败", error);
								finish();
							}
							// 安全兜底：个别浏览器不触发 onend（尤其切标签页后），
							// 按字数估一个上限，避免整条播报链永远挂住。
							timer = setTimeout(finish, Math.max(3000, chunk.length * 320));
						});
						// cancel 后立即 speak 会被吞掉，这里给一帧间隔。
						await new Promise((resolve) => setTimeout(resolve, CANCEL_SETTLE_MS));
					}
				}

				/** 当前环境是否支持 WebAudio 解码播放。 */
				canUseWebAudio() {
					const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
					return typeof Ctor === "function";
				}

				/** 在用户手势内预解锁 WebAudio 播放上下文，避免首次语音播报因浏览器自动播放策略停在 suspended。 */
				unlock() {
					try {
						const ctx = this.ensurePlayContext();
						if (ctx && ctx.state === "suspended" && typeof ctx.resume === "function") {
							ctx.resume().catch(() => {});
						}
					} catch {
						// 忽略。
					}
				}

				/** 复用单个播放 AudioContext，避免每句重建引发硬件延迟抖动。 */
				ensurePlayContext() {
					const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
					if (typeof Ctor !== "function") return null;
					if (this.playCtx === null || this.playCtx.state === "closed") {
						this.playCtx = new Ctor();
					}
					return this.playCtx;
				}

				/**
				 * 把 WAV/音频 Blob 经 AudioContext 播放，并在起播瞬间把精确波形与时间戳喂入 AEC 时间轴。
				 * 若 AudioContext 不可用则退回 HTMLAudioElement。
				 */
				async playAudioBlob(blob, playbackRate, generation) {
					const ctx = this.ensurePlayContext();
					if (ctx !== null && typeof ctx.decodeAudioData === "function" && typeof ctx.createBufferSource === "function") {
						if (ctx.state === "suspended" && typeof ctx.resume === "function") {
							await Promise.race([
								ctx.resume().catch(() => {}),
								new Promise((resolve) => setTimeout(resolve, 350)),
							]);
						}
						// 仅当 AudioContext 真正处于 running 时走 WebAudio；
						// 若因浏览器自动播放策略仍停在 suspended，立刻退回 HTMLAudioElement/speechSynthesis，绝不死等 onended。
						if (ctx.state === "running") {
							const arrayBuf = await blob.arrayBuffer();
							if (generation !== this.generation) return true;
							const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
							if (generation !== this.generation) return true;

							await new Promise((resolve) => {
								const source = ctx.createBufferSource();
								source.buffer = decoded;
								const effectiveRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
								source.playbackRate.value = effectiveRate;
								source.connect(ctx.destination);
								this.activeSource = source;

								let settled = false;
								let safetyTimer = null;
								const finish = () => {
									if (settled) return;
									settled = true;
									if (safetyTimer !== null) {
										clearTimeout(safetyTimer);
										safetyTimer = null;
									}
									if (this.activeFinish === finish) this.activeFinish = null;
									if (this.activeSource === source) this.activeSource = null;
									try {
										source.onended = null;
										source.disconnect();
									} catch {
										// 忽略。
									}
									resolve();
								};
								this.activeFinish = finish;
								source.onended = finish;

								// 安全上限：即使浏览器切标签或音频设备切换漏发 onended，也绝不永久悬挂。
								const durationMs = Number.isFinite(decoded?.duration)
									? Math.ceil((decoded.duration / effectiveRate) * 1000)
									: 3000;
								safetyTimer = setTimeout(finish, Math.max(4000, durationMs + 2500));

								const startedAtMs = Date.now();
								if (typeof this.onAudioReference === "function" && decoded?.numberOfChannels > 0) {
									try {
										this.onAudioReference(decoded.getChannelData(0), decoded.sampleRate, {
											startedAtMs,
											playbackRate: effectiveRate,
										});
									} catch {
										// 参考写入失败不影响播报。
									}
								}
								try {
									source.start(0);
								} catch {
									finish();
								}
							});
							return true;
						}
					}

					// 降级：AudioContext 不可用或被自动播放策略挂起时走 HTMLAudioElement（带安全超时防悬挂）。
					const url = URL.createObjectURL(blob);
					try {
						await new Promise((resolve, reject) => {
							const audio = new Audio(url);
							this.audio = audio;
							const effectiveRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
							let settled = false;
							let safetyTimer = null;
							const finish = (err = null) => {
								if (settled) return;
								settled = true;
								if (safetyTimer !== null) {
									clearTimeout(safetyTimer);
									safetyTimer = null;
								}
								if (this.activeFinish === cancelFinish) this.activeFinish = null;
								if (err) reject(err);
								else resolve();
							};
							const cancelFinish = () => finish();
							this.activeFinish = cancelFinish;
							// 初始 20s 兜底，元数据就绪后收紧到真实时长 + 2.5s，防止自动播放挂起导致 Promise 永不结束。
							safetyTimer = setTimeout(() => finish(), 20000);
							audio.onloadedmetadata = () => {
								if (settled) return;
								if (Number.isFinite(audio.duration) && audio.duration > 0) {
									if (safetyTimer !== null) clearTimeout(safetyTimer);
									const ms = Math.ceil((audio.duration / effectiveRate) * 1000);
									safetyTimer = setTimeout(() => finish(), Math.max(4000, ms + 2500));
								}
							};
							audio.playbackRate = effectiveRate;
							audio.onended = () => finish();
							audio.onerror = () => finish(new Error("audio-playback-failed"));
							audio.play().catch((err) => finish(err));
						});
					} finally {
						URL.revokeObjectURL(url);
						this.audio = null;
					}
					return false;
				}

				/**
				 * 逐句拉取 WAV 并播放（带下一句预取流水线，句间零停顿）。
				 * @param chunks - 句子片段。
				 * @param config - 归一化配置。
				 * @param generation - 调用时的代号。
				 * @param fetchFn - `(chunk) => Promise<{ blob }>`。
				 * @returns 是否走了 WebAudio 播放通路。
				 */
				async speakViaFetchedWav(chunks, config, generation, fetchFn) {
					const isHttp = fetchFn === synthesize || config.tts.engine === "http";
					// 本机 WAV TTS 已在服务端设置 SAPI5 语速，客户端保持 1.0；上游 HTTP TTS 由客户端按 rate 播放。
					const playbackRate = isHttp && config.tts.httpReady ? config.tts.rate : 1;
					let usedWebAudio = false;
					let prefetched = chunks.length > 0 ? fetchFn(chunks[0]) : null;

					for (let i = 0; i < chunks.length; i += 1) {
						if (generation !== this.generation) return usedWebAudio;
						const chunk = chunks[i];
						const currentPromise = prefetched ?? fetchFn(chunk);
						// 边播当前句、边在后台预合成下一句，消除多句之间的拼接停顿。
						prefetched = i + 1 < chunks.length ? fetchFn(chunks[i + 1]).catch((err) => ({ __error: err })) : null;

						this.onChunk(chunk, this.chunkCursor);
						this.chunkCursor += 1;
						const res = await currentPromise;
						if (res && res.__error) throw res.__error;
						if (generation !== this.generation) return usedWebAudio;

						const viaWebAudio = await this.playAudioBlob(res.blob, playbackRate, generation);
						if (viaWebAudio) usedWebAudio = true;
					}
					return usedWebAudio;
				}
			}

			__exports({ pickVoice, Speaker });
		});

		__def("core/turn.js", (__exports, __req) => {
			/**
			 * 轮次门槛（Turn Gate）：把识别片段攒成**一整轮**用户发言，再交给模型。
			 *
			 * ## 它解决什么
			 *
			 * 识别引擎的产物是**片段**，不是**发言**。浏览器识别一句一结、VAD 700ms
			 * 就切段 —— 这些粒度是给字幕用的，直接当"用户说完了"会出两个真实故障：
			 *
			 *   1. 话没说完就被提交：用户说"帮我打开 D 盘，然后……"（停顿想词），
			 *      引擎在 1 秒静音处切段并提交，模型只看到前半句。
			 *   2. 一个意图被拆成多次提交：用户连说三句组成一个完整需求，
			 *      却触发了三轮对话，助手三份回答互相不知道对方存在。
			 *
			 * 所以把「片段」和「轮次」彻底分开：引擎继续按它的粒度出片段，
			 * 这里负责累积，直到**静音超过 `silenceMs`**（默认 3 秒）才提交一次。
			 *
			 * ## 两条必须有的边界
			 *
			 * - **硬上限 `maxTurnMs`**：判据是"静音才提交"，那**连续不断**说话就永远不会
			 *   触发提交，累积文本会无限膨胀直到撑爆模型上下文。这是纯逻辑缺陷，
			 *   不是用户意图，所以到点无论如何提交一次（5 分钟，长到不打断任何正常表达）。
			 * - **手动提交 `flush()`**：等满静音阈值是默认行为，但人总有"我说完了，快答"
			 *   的时候。单击语音球即可立即提交（见 `controller.primaryAction`）。
			 *
			 * ## 为什么做成纯类
			 *
			 * 时间、定时器全部可注入（`now` / `setTimer` / `clearTimer`），
			 * 于是"抖动静音计时、到点提交、超硬上限提交、重复片段去重"这些
			 * 最容易写错的部分可以脱离浏览器和麦克风直接测。
			 */
			const { MAX_TURN_MS, SILENCE_SUBMIT_MS } = __req("core/constants.js");

			/** 轮次门槛。 */
			class TurnGate {
				/**
				 * @param options - `{ silenceMs, maxTurnMs, onCommit, join, now, setTimer, clearTimer }`。
				 *   `onCommit({ text, reason })` 在提交时调用；`reason` 为
				 *   `"silence"`（静音到点）/ `"cap"`（触到硬上限）/ `"manual"`（手动）。
				 */
				constructor(options = {}) {
					this.silenceMs = Number.isFinite(options.silenceMs) && options.silenceMs > 0 ? options.silenceMs : SILENCE_SUBMIT_MS;
					this.maxTurnMs = Number.isFinite(options.maxTurnMs) && options.maxTurnMs > 0 ? options.maxTurnMs : MAX_TURN_MS;
					this.onCommit = typeof options.onCommit === "function" ? options.onCommit : () => {};
					/** 可选回调：返回 true 表示用户此刻仍在开口或仍有语音段在途识别，静音到点时先顺延而不截断半句话。 */
					this.shouldDefer = typeof options.shouldDefer === "function" ? options.shouldDefer : null;
					this.deferMs = Number.isFinite(options.deferMs) && options.deferMs > 0 ? options.deferMs : 250;
					// 片段之间的连接符。中文没有词间空格，直接相接最自然
					// （"帮我打开D盘" + "再建个文件夹" → "帮我打开D盘再建个文件夹"），
					// 断句交给润色层。
					this.join = typeof options.join === "string" ? options.join : "";
					this.now = typeof options.now === "function" ? options.now : () => Date.now();
					this.setTimer =
						typeof options.setTimer === "function" ? options.setTimer : (callback, delay) => setTimeout(callback, delay);
					this.clearTimer = typeof options.clearTimer === "function" ? options.clearTimer : (handle) => clearTimeout(handle);

					/** 已累积的片段。 */
					this.fragments = [];
					/** 静音计时句柄。 */
					this.timer = null;
					/** 本轮首个片段的到达时刻（用于硬上限）。 */
					this.startedAt = null;
					/**
					 * 最近一次**重排**计时的时刻（每个新片段都会刷新）。
					 *
					 * 与 `startedAt` 的区别很重要：前者回答"还要等多久"（静音是从
					 * 最后一次说话算起，会不断推后），后者回答"这一轮总共多久了"
					 * （硬上限从第一次开口算起，不因中途停顿而重置）。
					 * 界面倒计时必须用前者，否则用户一说话倒计时反而跳小。
					 */
					this.armedAt = null;
					/** 当前这次计时的截止时刻（`null` = 没在计）。界面据此显示倒计时。 */
					this.dueAt = null;

					/** 诊断：提交次数 / 最近一次提交的原因与文本。 */
					this.commits = 0;
					this.lastReason = "";
					this.lastText = "";
				}

				/** 当前累积的文本（供界面显示"听到"）。 */
				get text() {
					return this.fragments.join(this.join).trim();
				}

				/** 是否有待提交的内容。 */
				get pending() {
					return this.fragments.length > 0;
				}

				/**
				 * 收一个识别片段。
				 *
				 * 去重只针对**紧邻的重复片段**：识别器 `onend` 后自动重启时可能把同一个
				 * 最终结果再送一遍，那会造成"同一句被提交两次"。但不能做全局去重 ——
				 * 用户完全可能有意重复同一句话。
				 *
				 * @param fragment - 片段文本。
				 * @returns 是否被接收（`false` 表示空或重复被丢弃）。
				 */
				push(fragment, options = {}) {
					const text = typeof fragment === "string" ? fragment.trim() : "";
					if (text === "") return false;
					const last = this.fragments[this.fragments.length - 1];
					if (text === last) return false;

					if (this.startedAt === null) this.startedAt = this.now();
					this.fragments.push(text);
					const elapsedSilenceMs = Number.isFinite(options?.elapsedSilenceMs) && options.elapsedSilenceMs > 0
						? options.elapsedSilenceMs
						: 0;
					const extraDelayMs = Number.isFinite(options?.extraDelayMs) && options.extraDelayMs > 0
						? options.extraDelayMs
						: 0;
					this.arm(elapsedSilenceMs, extraDelayMs);
					return true;
				}

				/**
				 * 改静音阈值（设置面板的「停止时长」）。可重复下发且幂等。
				 *
				 * 有内容待提交时**从现在重新起算**，而不是按已过去的静音时间立刻提交：
				 * 改设置本身绝不能触发一次提交，否则用户把 10 秒调成 3 秒的瞬间，
				 * 上一句攒了一半的话就被送进模型。若只是重放同一个值则什么都不做。
				 *
				 * @param ms - 新的静音阈值。
				 * @returns 实际生效的阈值。
				 */
				setSilenceMs(ms) {
					const next = Number.isFinite(ms) && ms > 0 ? ms : SILENCE_SUBMIT_MS;
					if (next === this.silenceMs) return this.silenceMs;
					this.silenceMs = next;
					if (this.pending) this.arm();
					return next;
				}

				/**
				 * 本次静音计时的截止时刻（毫秒时间戳）。
				 *
				 * 界面拿它算"还有几秒自动提交"。比暴露 `armedAt` + `silenceMs`
				 * 更好：调用方不必知道延迟是 `min(silenceMs, 距硬上限剩余)` 这个细节。
				 */
				get deadline() {
					return this.dueAt;
				}

				/**
				 * 重排提交计时。
				 *
				 * 延迟取 `min(silenceMs, 距硬上限的剩余时间)` —— 用一个定时器同时表达
				 * 两个截止点，避免"静音计时"和"上限计时"同时存在、互相打断的复杂度。
				 */
				arm(elapsedSilenceMs = 0, extraDelayMs = 0) {
					this.clearTimer(this.timer);
					this.timer = null;
					this.dueAt = null;
					if (this.fragments.length === 0) return;

					const now = this.now();
					this.armedAt = now;
					const elapsed = now - (this.startedAt ?? now);
					const remaining = this.maxTurnMs - elapsed;
					if (remaining <= 0) {
						this.commit("cap");
						return;
					}
					// 补偿 ASR 推理已消耗的部分静默时间；最少保留 80ms 给多片段相邻边界，
					// 若当前片段明显未说完（extraDelayMs > 0），额外多等一拍避免截断半句话。
					const effectiveSilence = elapsedSilenceMs > 0
						? Math.max(Math.min(80, this.silenceMs), this.silenceMs - elapsedSilenceMs)
						: this.silenceMs + extraDelayMs;
					const delay = Math.min(effectiveSilence, remaining);
					this.dueAt = now + delay;
					this.timer = this.setTimer(() => {
						this.timer = null;
						this.dueAt = null;
						const spent = this.now() - (this.startedAt ?? this.now());
						if (spent >= this.maxTurnMs) {
							this.commit("cap");
							return;
						}
						// 用户正开口说下半句或还有在途转写段：先顺延再提交，绝不在半句话中途抢答。
						if (this.shouldDefer !== null && this.shouldDefer() === true) {
							this.armDefer(Math.min(this.deferMs, Math.max(50, this.maxTurnMs - spent)));
							return;
						}
						this.commit("silence");
					}, delay);
				}

				/** 用户仍在说话或识别在途时的短顺延计时。 */
				armDefer(delay) {
					this.clearTimer(this.timer);
					const now = this.now();
					this.dueAt = now + delay;
					this.timer = this.setTimer(() => {
						this.timer = null;
						this.dueAt = null;
						const spent = this.now() - (this.startedAt ?? this.now());
						if (spent >= this.maxTurnMs) {
							this.commit("cap");
							return;
						}
						if (this.shouldDefer !== null && this.shouldDefer() === true) {
							this.armDefer(Math.min(this.deferMs, Math.max(50, this.maxTurnMs - spent)));
							return;
						}
						this.commit("silence");
					}, delay);
				}

				/**
				 * 立即提交（用户手动结束这一轮）。
				 * @param reason - 归因，默认 `"manual"`。
				 */
				flush(reason = "manual") {
					this.commit(reason);
				}

				/**
				 * 提交并清空。
				 * @param reason - `"silence"` | `"cap"` | `"manual"`。
				 */
				commit(reason) {
					this.clearTimer(this.timer);
					this.timer = null;
					this.dueAt = null;
					const text = this.text;
					this.fragments = [];
					this.startedAt = null;
					this.armedAt = null;
					if (text === "") return;

					this.commits += 1;
					this.lastReason = reason;
					this.lastText = text;
					this.onCommit({ text, reason });
				}

				/** 丢弃当前累积（停止监听 / 误唤醒 / 用户手动休眠）。 */
				reset() {
					this.clearTimer(this.timer);
					this.timer = null;
					this.fragments = [];
					this.startedAt = null;
					this.armedAt = null;
					this.dueAt = null;
				}

				/** 释放（等同 `reset`，语义上表示不再使用）。 */
				dispose() {
					this.reset();
				}

				/** 诊断快照（供 `__xfvDebug`）。 */
				inspect() {
					return {
						pending: this.pending,
						fragments: this.fragments.length,
						text: this.text.slice(0, 200),
						commits: this.commits,
						lastReason: this.lastReason,
						silenceMs: this.silenceMs,
						maxTurnMs: this.maxTurnMs,
						waitedMs: this.startedAt === null ? 0 : this.now() - this.startedAt,
						/** 距静音提交还有多久（毫秒）；`null` = 没有在计。 */
						dueInMs: this.dueAt === null ? null : Math.max(0, this.dueAt - this.now()),
					};
				}
			}

			__exports({ TurnGate });
		});

		__def("core/wake-preference.js", (__exports, __req) => {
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
			const WAKE_PREFERENCE_KEY = "xfv:v1:keep-wake-word";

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
			function readWakePreference(store) {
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
			function writeWakePreference(value, store) {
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

			__exports({ WAKE_PREFERENCE_KEY, readWakePreference, writeWakePreference });
		});

		__def("core/wakeword.js", (__exports, __req) => {
			/**
			 * 唤醒词匹配。
			 *
			 * ## 为什么不是"字符串包含"这么简单
			 *
			 * 语音识别给出的是**音**到**字**的猜测。用户说「壹号」，识别结果可能是
			 * 「一号」「1号」「壹號」「伊号」，甚至「壹 号」（中间多一个空格）。如果只比对
			 * 字面量，唤醒率大概只有一半 —— 用户会认为"这东西坏了"。
			 *
			 * 所以做三件事：
			 *   1. **归一化**：去空白、去标点、统一大小写，并保留「归一化下标 → 原文下标」
			 *      的映射，这样切出"唤醒词之后的指令"时还能拿到原文（数字、英文不受损）。
			 *   2. **同音别名**：别名表由配置提供（默认覆盖 `yī hào` 的常见写法）。
			 *   3. **位置策略**：支持"壹号，帮我看看"这种唤醒+指令一口气说完，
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
			 * 读音等价组（**只覆盖唤醒词「壹号」的两个音节**）。
			 *
			 * ## 为什么需要它（V2.4.2 真机诊断）
			 *
			 * V2.1 起识别完全内置，SenseVoice / Whisper 对「壹号」这种**两个字的短词**
			 * 经常写出别的字：阿拉伯数字「1号」、简体「一号」、繁体「壹號」、同音「伊号」
			 * 「依号」「医号」「易号」「一好」「一浩」…… 枚举别名表永远列不全，所以按**音节**
			 * 归一：把同音字映射成同一个 key，再比较 key。「壹号」与「一号」「1号」「易号」
			 * 的 key 都是 `yihao`。
			 *
			 * ## 为什么不把这张表推广成通用同音字典
			 *
			 * 那是另一个量级的工程，而且误唤醒风险会随表变大而暴涨。这里只收录**高频写法**，
			 * 并且调用方还有两道闸：`fuzzy` 只在待机/休眠态启用、整段长度
			 * 不得超过唤醒词长度 +1（详见 `findWake`）。
			 */
			const HOMOPHONE_GROUPS = [
				{ key: "yi", chars: "壹一1伊依医醫衣仪儀艺藝易益义義意亿億亦乙怡" },
				{ key: "hao", chars: "号號好浩豪毫郝耗昊皓灏灝" },
			];

			/** 单字 → 音节 key 的查表（启动时建一次）。 */
			const PHONETIC_MAP = new Map();
			for (const group of HOMOPHONE_GROUPS) {
				for (const char of group.chars) PHONETIC_MAP.set(char, group.key);
			}

			/**
			 * 把文本按音节归一化：命中读音组的字换成组 key，其余字原样保留（小写）。
			 *
			 * 保留未映射字是刻意的 —— 这样「一号楼电梯」得到 `yihao楼电梯`，
			 * 与 `yihao` 不相等，不会误命中；若把未映射字全丢掉就会误判。
			 *
			 * @param text - 已经过 `normalizeWithMap` 的文本。
			 * @returns 音节 key 串。
			 */
			function phoneticKey(text) {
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
			function normalizeWithMap(text) {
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
			 *   `fuzzy` 为 true 时额外做**读音等价**匹配（把「壹號」「易号」当成「壹号」）。
			 *   只应由待机/休眠态传入 —— 唤醒后还开着会把正文里的同音词也剥掉。
			 * @returns `{ hit, matched, rest, index, via }`：
			 *   - `hit` 是否命中；
			 *   - `matched` 命中的那个字面量（诊断用）；
			 *   - `rest` 唤醒词之后的原文；
			 *   - `index` 命中位置（归一化下标）；
			 *   - `via` `"literal"` / `"homophone"`（诊断用，便于真机断言走的是哪条路）。
			 */
			function findWake(text, options = {}) {
				const word = typeof options.word === "string" && options.word !== "" ? options.word : "壹号";
				const aliases = Array.isArray(options.aliases) ? options.aliases : [];
				const inline = options.inline !== false;
				const fuzzy = options.fuzzy === true;

				const { normalized, map } = normalizeWithMap(text);
				if (normalized === "") return { hit: false, matched: "", rest: "", index: -1, via: "" };

				// 长词优先：避免"壹号"先匹配掉"壹号助手"这类更长的候选。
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
					// 非 inline 模式只接受句首唤醒：句中的"壹号"多半是在谈论它或提到日期/编号，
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
				//   ② 整段归一化文本长度 ≤ 唤醒词长度 +1（允许一个语气词，如「壹号啊」）。
				//      这道闸是必需的：否则「一号楼电梯」「医院挂号」都会被当成唤醒词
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

			__exports({ phoneticKey, normalizeWithMap, findWake });
		});

		__def("core/work-order.js", (__exports, __req) => {
			/**
			 * 工单确认闸（V2.4.8）。
			 *
			 * ## 它解决什么
			 *
			 * V2.4.7 之前的链路是「识别 → 润色 → 路由 → **直接派单**」。路由模型拿到
			 * 一句口语就可能直接调 `/delegate` 把活派出去 —— 而语音识别**必然有字错**
			 * （同音字、断句、专业词），一旦派错，代价是后台专家**真的去动了文件、跑了
			 * 命令**。派单是**有副作用**的动作，不能靠一次识别就落地。
			 *
			 * 所以本版在「意图识别」与「任务分发」之间插一道**工单闸**：把识别结果整理成
			 * 一张可核对的**工单**（"我理解的任务" + "准备交给谁"），先念回给用户，
			 * **语音二次确认**之后才真正派单。
			 *
			 * ## 为什么判据写成纯函数
			 *
			 * "用户说了什么算确认"这件事，在本项目里已经被证明**必须能离线验证**：
			 * 它会被 ① 待机/休眠唤醒分支、② active 片段的 `handleFinal`、
			 * ③ 攒满静默后的 `handleTurnCommit` **三条**入口调用。判据散在三处、
			 * 各自写一遍正则，必然漂移（V2.4.1 就吃过"语音状态命令解析在两个入口
			 * 不一致"的亏）。集中成一个纯函数后，测试可以穷举词表而不必起浏览器。
			 *
			 * ## 判据取向：保守
			 *
			 * **只有明确听到"确认类"的词才算同意**。其余一切（含沉默、答非所问、
			 * 含糊其辞）都不派单 —— 派错的代价远大于多问一句。这与"提问应答"那条
			 * 既有纪律同源：**匹配不上绝不猜**。
			 */

			/**
			 * 作废工单时的口头交代。
			 *
			 * 三种作废原因要说**不同的话** —— 用户需要知道"为什么没派"：
			 * 超时要说明是等太久了（不然用户以为系统忘了）；取消要确认收到了取消；
			 * 改主意则**不能出声**（用户正在说新指令，插一句"工单作废"会挡在他
			 * 自己的话前面，且会被识别成新指令的一部分）。
			 */
			const ORDER_EXPIRED_TEXT = "工单超时了，这次先不派。";
			const ORDER_CANCELLED_TEXT = "好，这次不派了。";

			/** 视为「同意派单」的词（归一化后比较）。 */
			const CONFIRM_WORDS = [
				"确认", "确定", "对", "对的", "没错", "是的", "是", "好", "好的",
				"可以", "同意", "派吧", "派单", "就这样", "开始", "执行", "去吧",
				"yes", "ok", "confirm", "go", "yesplease",
			];

			/** 视为「取消 / 不派」的词。 */
			const CANCEL_WORDS = [
				"取消", "不派", "不要", "不用", "不对", "错了", "算了", "作废", "停下",
				"先别", "别派", "不是", "no", "cancel", "stop", "abort",
			];

			/**
			 * 根助手（通用）的保留 id。
			 *
			 * 与 `lib/config.js` 的 `GENERAL_ANCHOR`、`dispatchTarget()` 里的判断
			 * 指的是同一个东西；这里单独命名是为了让"谁是专家"这条判据**只有一处定义**
			 * （`isExpertTarget`），不散落在三处各写一遍字符串字面量。
			 */
			const ROOT_WORKER_ID = "general";

			/**
			 * 这条路由目标是不是**真专家**。
			 *
			 * ## 为什么"是不是专家"值得单独抽一个纯函数
			 *
			 * 因为它决定了**要不要出工单等确认**，而这条判据会被多处读：
			 * `runCommand()` 的分支、探针里的选材、单测的断言。字符串 `"general"`
			 * 散在三处写，改一处漏一处就会漂移（本项目 V2.4.1 吃过判据分家的亏）。
			 *
			 * ## 三种目标是不同的东西（`dispatchTarget()` 里各走各的）
			 *
			 * | `workerId` | 是什么 | 会做什么 |
			 * |---|---|---|
			 * | 真专家 id | 后台专家 | `/delegate` 到独立会话 —— **有副作用** |
			 * | `"general"` | 根助手「壹号」/ 通用 | 任务写进常驻会话 |
			 * | `""` | 无路由（路由关 / 没命中） | 语音助手自己处理 |
			 *
			 * 后两者无论算不算"干活"，都是**用户已经在跟助手本人对话**的那条路径
			 * —— 它没有"派错人"的风险，所以不需要工单。
			 *
			 * @param workerId - 路由结果里的目标 id。
			 * @returns 是否是真专家（非保留 id、且非空）。
			 */
			function isExpertTarget(workerId) {
				if (typeof workerId !== "string") return false;
				if (workerId === "") return false;
				if (workerId === ROOT_WORKER_ID) return false;
				return true;
			}

			/**
			 * 这条路由结果**要不要出工单等二次确认**。
			 *
			 * ## 范围经用户裁定收窄为「仅专家」
			 *
			 * V2.4.8 首版的范围是「专家派单 **+ 根助手任务**」（凡识别出"要干活"就确认）。
			 * 用户随后裁定收窄：**只对专家** —— 通用 / 语音助手自己的任务**直接执行**，
			 * 不再念工单。理由是这两条路径没有"派错人"的风险（任务落在用户正在对话的
			 * 这个助手里，识别错字顶多是"它理解偏了"，用户当场就能看出来并纠正），
			 * 而专家派单是**不可挽回**的（后台真的去动文件、跑命令）。
			 *
			 * **注意这不是"把闸关小一点"，而是判据的分层**：`enabled` 仍然是总开关
			 * （关掉它，专家也不再确认，退回 V2.4.7 的直接派单），是与"目标是不是专家"
			 * **正交**的两个条件，两者都要满足才出工单。
			 *
			 * @param workerId - 路由结果里的目标 id。
			 * @param enabled - `confirm.enabled`；显式 `false` 时一律不出工单。
			 * @returns 是否出工单等确认。
			 */
			function requiresWorkOrder(workerId, enabled = true) {
				if (enabled === false) return false;
				return isExpertTarget(workerId);
			}

			/**
			 * 归一化：去掉空白、标点、符号并转小写，供词表匹配。
			 *
			 * 语音识别给的"确认"几乎不会和词表一模一样：会带语气词（"好呀"）、
			 * 标点（"好。"）。**语气助词不在这里剥** —— 理由见下。
			 *
			 * ## 为什么语气助词必须留到"匹配时"才跳过，而不是在归一化里剥掉
			 *
			 * 首版把尾部助词（`呀啊吧啦哦噢哪么着了`）在归一化里**直接剥掉**，
			 * 结果连**词表词自己**一起剥坏了：归一化 `算了` → `算`，字典键随之失真。
			 * 于是用户说「算了，不用了」时，`算了` 这一段既匹配不上键、也拆不出成分
			 * —— **判成 unclear**，而 unclear 的语义是"当作新指令"，旧工单被顶掉、
			 * 用户认真说的"取消"完全没生效（`tests/work-order.test.mjs` 直接抓到）。
			 *
			 * 根因是 `了` 这类字**既可能是语气助词**（"确认啦"）**也可能是词的实体
			 * 成分**（"算了"）。一刀切地剥，必然在词表侧制造失真；而且失真方向恰好是
			 * 最危险的那一侧（该取消的没取消）。
			 *
			 * 现在的分工：归一化只做**无歧义**清理（标点/空白/大小写）；助词由
			 * `decomposeIntoKnownWords` 当作"可跳过字符"处理 —— 只在**成分边界**跳过，
			 * 任何词表词都不会被破坏。**整串**比较的纪律不变（不做子串包含）：
			 * 子串会把"我不确认"判成"确认"（"不"字在别处），那是最危险的错误方向。
			 *
			 * @param text - 识别到的文本。
			 * @returns 归一化后的串（可能为空串）。
			 */
			function normalizeOrderReply(text) {
				if (typeof text !== "string") return "";
				let out = text.toLowerCase();
				// 去掉标点、空白、符号（识别器最爱乱加这些）。
				out = out.replace(/[\s\p{P}\p{S}]/gu, "");
				return out;
			}

			/**
			 * 判断用户这一句对工单的回应是「确认 / 取消 / 未明确」。
			 *
			 * ## 为什么不能只做整串精确匹配（实测踩到的坑）
			 *
			 * 首版只做"归一化后整串相等"。单测一跑就暴露它**在真机上几乎不可用**：
			 * 真人对一句「确认吗？」的回答极少是一个光秃秃的词 ——
			 *
			 * | 用户实际会说 | 整串匹配的结果 |
			 * |---|---|
			 * | 好的，确认 | unclear（**不派单**）|
			 * | 确认一下 | unclear |
			 * | 算了，不用了 | unclear |
			 * | 我确认 | unclear |
			 *
			 * 全部落到 `unclear`，而 `unclear` 的语义是"当作新指令" —— 于是用户
			 * 认真回答了一句、工单被顶掉、还要靠下一句新指令重新走一遍。这比不确认
			 * 更糟：用户会以为助手听不懂话。
			 *
			 * ## 放宽的方式：**成分分解**，而不是子串包含
			 *
			 * 允许一条回答命中，当且仅当它的归一化整串**恰好由若干已知词拼成**，
			 * 中间只跳过无歧义的语气助词（`好的`+`确认`、`算了`+`不用`）。这比子串
			 * 包含严格得多，也守得住最危险的方向 —— 子串包含会把「我不确认」判成确认
			 * （"不"字在别处），而成分分解下"我不确认"里的"我"跳不过去、"不"更不是
			 * 词表词，**整串拆不开 → unclear**。
			 *
			 * 允许的额外宽容只有一类：**无歧义助词/口头语**（`FILLER_CHARS`），只在
			 * 成分边界让过去。**`不`/`没` 绝不在其中** —— 让过去就等于把否定改成同意。
			 *
			 * ## 取向仍然是保守的
			 *
			 * **混合成分一律取消**（既命中确认词又命中取消词 → 判取消）。取消失败的
			 * 代价只是"这次不派、用户再说一遍"；而误判成确认的代价是**派错单**。
			 * 两个方向的代价不对称，所以往安全的那边走。实现上由词典保证：
			 * 同串时**取消词不确认词覆盖**。
			 *
			 * ## 关于"先取消后确认"的判序（**实测过的诚实结论**）
			 *
			 * 现状两表归一化后不相交，所以**判序不产生可观测差异** —— 别把判序写成
			 * "某条 bug 的修复"。真正可观测、也真正被断言钉住的是下面两条：
			 * **整串比较**（子串会把「我不确认」判成确认）与 **`不`/`没` 不在跳过表**。
			 *
			 * @param text - 用户说的原文。
			 * @returns `{ action, matched }`，`action` ∈ `"confirm" | "cancel" | "unclear"`。
			 */
			function classifyOrderReply(text) {
				const normalized = normalizeOrderReply(text);
				if (normalized === "") return { action: "unclear", matched: "" };

				// 成分分解：整串必须**恰好**被已知词铺满（中间只允许跳过无歧义的助词）。
				const parts = decomposeIntoKnownWords(normalized);
				if (parts !== null && parts.length > 0) {
					// 混合 → 取消（安全方向，见文件头注释）。
					if (parts.some((part) => part.action === "cancel")) return { action: "cancel", matched: parts.map((p) => p.word).join("+") };
					return { action: "confirm", matched: parts.map((p) => p.word).join("+") };
				}

				return { action: "unclear", matched: "" };
			}

			/**
			 * 可在**成分边界**跳过的短语（语气助词与纯口头语）。
			 *
			 * ⚠️ 这里只放**不携带语义**的成分。`不` / `没` **绝不能**进来 ——
			 * 「我不确认」正是靠"`不` 不是词表词、也跳不过去"才拆不开、判 unclear；
			 * 一旦把 `不` 放进来，它会被跳过、露出后面的 `确认`，**否定被当成同意**
			 * （派错单）。`tests/work-order.test.mjs` 有专门的对照断言钉住这一点。
			 *
			 * 用**短语**而不是单字表：`一下` 是一个整体助词，逐字拆成 `一`+`下` 会让
			 * 单字 `一`/`下` 也变成可跳过（扩大了口子，还容易漏——首版就是这么漏掉
			 * 「确认一下」的）。多字条目按长度降序先试。
			 *
			 * 跳过**只在**当前位置的字面量匹配不上任何词表词时才尝试，所以 `了`
			 * （「算了」的实体成分）、`就`（「就这样」的实体成分）不会被吃掉 ——
			 * 词先匹配，长词优先。
			 */
			const FILLER_WORDS = ["一下", "呀", "啊", "吧", "啦", "哦", "噢", "嗯", "哪", "么", "着", "了", "我", "那", "就"];
			/** 按长度降序，保证多字助词先被尝试（否则 `一` 会先吃掉 `一下` 的头）。 */
			const FILLER_SORTED = [...FILLER_WORDS].sort((a, b) => b.length - a.length);

			/**
			 * 把整串**恰好**拆成若干已知词（只允许在成分边界跳过 `FILLER_CHARS`）。
			 *
			 * ## 为什么用带记忆的 DFS 而不是贪心
			 *
			 * 词表里同时有 `好` 与 `好的`，也允许 `开始执行` 这类组合，贪心不回溯会漏解。
			 *
			 * ## 为什么"跳过助词"不在归一化里做（重要，踩过）
			 *
			 * 若在 `normalizeOrderReply` 里剥掉尾部助词，**词表词本身会被剥坏**：
			 * `算了` → `算`，字典键失真，用户说「算了，不用了」反而拆不开 → 判 unclear
			 * （= 当作新指令，取消不生效）。放到"成分边界跳过"后，词表词永远是原样，
			 * 助词只在词与词之间被让过去，两个方向都安全。
			 *
			 * ## 为什么"跳过"不能被当成"拆成功"
			 *
			 * 若整串只有助词（「嗯」），跳过之后什么都不剩。此处 `walk` 在串尾返回
			 * `[]`，而调用方要求 `parts.length > 0` —— 于是「嗯」仍然落 `unclear`
			 * （保守取向：光"嗯"一声不算同意）。
			 *
			 * @param text - 已归一化的串。
			 * @returns 成分数组（每一段带 `action`），拆不开返回 `null`。
			 */
			function decomposeIntoKnownWords(text) {
				if (text === "") return null;
				const dict = new Map();
				for (const word of CANCEL_WORDS) dict.set(normalizeOrderReply(word), { word, action: "cancel" });
				// 确认词**不覆盖**取消词：同串时以取消为准（安全方向）。
				for (const word of CONFIRM_WORDS) {
					const key = normalizeOrderReply(word);
					if (key !== "" && !dict.has(key)) dict.set(key, { word, action: "confirm" });
				}
				const memo = new Map();
				const walk = (start) => {
					if (start === text.length) return [];
					if (memo.has(start)) return memo.get(start);
					// 先试长词：长词更具体，减少无谓的短词组合爆炸。
					const candidates = [...dict.keys()].filter((key) => text.startsWith(key, start)).sort((a, b) => b.length - a.length);
					for (const key of candidates) {
						const rest = walk(start + key.length);
						if (rest !== null) {
							const result = [dict.get(key), ...rest];
							memo.set(start, result);
							return result;
						}
					}
					// 裸词匹配不上时，才允许让过一个无歧义的助词/口头语（多字优先）。
					for (const filler of FILLER_SORTED) {
						if (!text.startsWith(filler, start)) continue;
						const rest = walk(start + filler.length);
						if (rest !== null) {
							memo.set(start, rest);
							return rest;
						}
					}
					memo.set(start, null);
					return null;
				};
				return walk(0);
			}

			/**
			 * 渲染工单朗读文案（同时用作界面文字，保证"看到的等于听到的"）。
			 *
			 * ## 为什么必须念「任务」也念「目标」
			 *
			 * 只念"要不要交给某某专家"等于没给用户核对信息 —— 用户唯一能发现的错误
			 * 就是**派错了专家或理解错了事**，两者缺一不可。任务文本按
			 * `maxTaskChars` 截断（长指令念全反而让用户听不完、错过确认窗口），
			 * 界面仍显示完整原文。
			 *
			 * ## 为什么不留"空 worker 时删掉半截话"的正则
			 *
			 * 初版用模板 + 一条 `[，、]?{worker}` 正则去清理目标为空的情况，结果
			 * **依赖模板作者怎么写分隔符**：模板里少写一个逗号就漏删，念出"交给，确认吗"。
			 * 改为直接组装句子 —— 只有两部分要拼，不需要模板也能表达清楚；模板只作
			 * 覆盖用（`{task}` / `{worker}` 两个占位符，`{worker}` 由调用方给出完整
			 * 短语如"交给文件专家"，这里不做增删）。
			 *
			 * @param order - `{ task, workerLabel }`。
			 * @param template - 文案模板；留空用内置句式。
			 * @param maxTaskChars - 任务在文案里的截断长度。
			 * @returns 朗读/显示文案。
			 */
			function renderOrderSpeech(order, template, maxTaskChars = 60) {
				const task = String(order?.task ?? "").trim();
				const worker = String(order?.workerLabel ?? "").trim();
				const limit = Number.isFinite(maxTaskChars) && maxTaskChars > 0 ? maxTaskChars : 60;
				const shown = task.length > limit ? `${task.slice(0, limit)}…` : task;
				const tpl = typeof template === "string" ? template.trim() : "";
				if (tpl !== "") {
					// 自定义模板：`{worker}` 整段由调用方拼好（含"交给"这类前缀），
					// 目标为空时传空串，用户自己写模板即可自然省略。
					return tpl.replace(/\{task\}/g, shown).replace(/\{worker\}/g, worker === "" ? "" : `交给${worker}`);
				}
				return worker === ""
					? `我理解的任务是：「${shown}」。确认要执行吗？`
					: `我理解的任务是：「${shown}」，准备交给${worker}。确认吗？`;
			}

			/**
			 * 工单是否还有效（超时判据，纯函数便于测试）。
			 *
			 * ## 为什么 `createdAt === null` 算「有效」
			 *
			 * 计时起点是**念完文案**那一刻，不是生成对象那一刻 —— 否则越长的工单
			 * 越会吃掉自己的确认窗口（念 8 秒 + 等 20 秒，实际只剩 12 秒可答）。
			 * 于是念之前 `createdAt` 还没有值，这段"正在念"的时间必须算**有效**：
			 * 用户完全可能听到一半就明白了，直接抢答一句"确认"，而那一句要经过
			 * 3 秒静音门槛才提交 —— 提交时文案可能还没念完。
			 * 若此处返回 false，抢答会被判成"工单已过期"，用户明明答了却没派单。
			 *
			 * @param order - `{ createdAt, timeoutMs, state }`。
			 * @param now - 当前时刻（毫秒）。
			 * @returns 是否仍在等待确认。
			 */
			function isOrderLive(order, now = Date.now()) {
				if (order === null || typeof order !== "object") return false;
				if (order.state !== "pending") return false;
				const timeout = Number(order.timeoutMs);
				if (!Number.isFinite(timeout) || timeout <= 0) return false;
				if (order.createdAt === null || order.createdAt === undefined) return true;
				const created = Number(order.createdAt);
				if (!Number.isFinite(created)) return true;
				return now - created < timeout;
			}

			__exports({ ORDER_EXPIRED_TEXT, ORDER_CANCELLED_TEXT, CONFIRM_WORDS, CANCEL_WORDS, ROOT_WORKER_ID, isExpertTarget, requiresWorkOrder, normalizeOrderReply, classifyOrderReply, renderOrderSpeech, isOrderLive });
		});

		__def("ui/Experts.js", (__exports, __req) => {
			/**
			 * 专家浮动桌宠层（V1.6 引入，V1.9 重做为「空闲隐藏 + 单独控制」）。
			 *
			 * 参考 whale-girl 的形态：卡通小人浮在页面最外层，跟着各自的工作会话切换
			 * idle / working 姿态。但**与 whale-girl 完全独立** —— 不用它的 bundle、
			 * 不改它的 manifest、不争它的槽。
			 *
			 * ## V1.9 的三点变化
			 *   1. **透明底**：素材 PNG 本身已是 RGBA 透明，去掉 CSS 里的白色卡片背景；
			 *   2. **空闲隐藏**：`busy=false` 的专家桌宠完全不渲染，只在它真正干活时
			 *      从左侧滑入 + 轻微弹跳（`data-enter` 触发一次性入场动画）；
			 *   3. **单个控制**：删掉整组收起按钮，改为每张桌宠自带一个最小化按钮，
			 *      每位专家各自独立；位置也各自独立拖拽（按 `worker-<id>` 持久化）。
			 *
			 * 最小化的生命周期刻意是**本任务内**：点了之后这只桌宠在本次工作期间收起，
			 * 任务一结束就自动复位，下次它再干活照常冒出来。这样做是为了避开一个交互
			 * 死结 —— 桌宠空闲时完全隐藏，若最小化持久生效，用户就再也找不到"恢复"
			 * 按钮了。按任务复位既满足"单个控制"，又不需要额外的恢复入口。
			 *
			 * ## 数据来源
			 *
			 * 轮询宿主半的轻量端点 `/activities`（几十字节），拿到每位专家的
			 * `busy` / `task` / `elapsedMs`。刻意不读 /health（那是几 KB 的大对象）。
			 * 端点不可用时整层静默隐藏 —— 桌宠是装饰，绝不能因为轮询失败刷屏报错。
			 */
			const React = require("react");
			const { getController } = __req("core/instance.js");
			const { activities } = __req("core/runtime.js");
			const { h } = __req("ui/dom.js");
			const { clampPosition, positionStyle } = __req("ui/drag.js");
			const { useDrag } = __req("ui/useDrag.js");
			const { EXPERT_SIZE, DEFAULT_LAYOUT, defaultExpertPosition, visibleExperts, toggleMinimized } = __req("ui/expert-visual.js");

			/** 工作态轮询间隔。 */
			const POLL_MS = 1500;

			/** 头像尺寸（用于边界收敛和默认位置）。 */
			const AVATAR_SIZE = EXPERT_SIZE;

			/**
			 * 取配置里的头像 URL（兼容 V1.5 及更早的配置：没有 avatars 字段时用空串，
			 * 组件据此走字母兜底）。
			 */
			function avatarUrl(config, workerId) {
				const avatars = config?.ui?.avatars;
				if (avatars === null || typeof avatars !== "object") return "";
				const byWorker = avatars.byWorker;
				if (byWorker !== null && typeof byWorker === "object" && typeof byWorker[workerId] === "string") {
					return byWorker[workerId];
				}
				return "";
			}

			/** 从 label 取一个字做字母头像兜底（如「小因 · 基因分析」→「因」）。 */
			function initialOf(label) {
				const text = typeof label === "string" ? label : "?";
				const parts = text.split(/\s*[·・]\s*/);
				const name = parts[0] ?? text;
				return name.slice(-1) || name.slice(0, 1) || "?";
			}

			/** 桌宠下方展示的简洁称谓（如「小因 · 基因分析」原样展示，过长时截断）。 */
			function captionOf(label) {
				const text = typeof label === "string" ? label.trim() : "";
				if (text === "") return "专家";
				return text.length > 12 ? `${text.slice(0, 12)}…` : text;
			}

			/**
			 * 单个专家桌宠（仅在它 busy 且未被最小化时由父组件挂载）。
			 *
			 * @param worker - 工作态行。
			 * @param url - 头像 URL。
			 * @param order - 在可见名单里的序号（决定默认停靠位置）。
			 * @param onToggleMin - 点击最小化按钮的回调。
			 */
			function ExpertAvatar({ worker, url, order, onToggleMin }) {
				const [hover, setHover] = React.useState(false);
				const busy = worker.busy === true;
				const storageKey = `worker-${worker.id}`;
				const { position, bind, wasDrag: wasAvatarDrag } = useDrag({
					storageKey,
					getSize: () => AVATAR_SIZE,
				});

				// 没拖过就按可见序号给一个默认位置（左侧竖排错开），并收敛进当前视口。
				const defaultPos = defaultExpertPosition(order, DEFAULT_LAYOUT);
				const resolved = position !== null
					? position
					: clampPosition(defaultPos, AVATAR_SIZE, { w: window.innerWidth, h: window.innerHeight });
				const style = positionStyle(resolved);

				const onPointerUp = (event) => {
					bind.onPointerUp(event);
					// 拖拽之后不切换 hover 卡（避免松手瞬间弹一张卡挡住界面）。
					if (wasAvatarDrag()) return;
					setHover((v) => !v);
				};

				const onMinClick = (event) => {
					// 不要触发桌宠本体的 pointer/drag/hover 逻辑。
					event.stopPropagation();
					onToggleMin(worker.id);
				};

				const title = busy ? `${worker.label} 正在：${worker.task}（点 − 收起本次）` : `${worker.label} · 空闲`;

				return h(
					"div",
					{
						className: "xfv-expert",
						"data-busy": busy ? "true" : "false",
						"data-enter": "true",
						"data-xfv": `expert-${worker.id}`,
						style,
						title,
						onPointerDown: bind.onPointerDown,
						onPointerMove: bind.onPointerMove,
						onPointerUp,
						onPointerCancel: bind.onPointerUp,
						onMouseEnter: () => setHover(true),
						onMouseLeave: () => setHover(false),
					},
					h(
						"button",
						{
							type: "button",
							className: "xfv-expert-min",
							title: "收起本次（任务结束自动恢复）",
							"data-xfv": `expert-min-${worker.id}`,
							onPointerDown: (e) => e.stopPropagation(),
							onPointerUp: (e) => e.stopPropagation(),
							onClick: onMinClick,
						},
						"−",
					),
					h(
						"div",
						{ className: "xfv-expert-figure" },
						url !== ""
							? h("img", { className: "xfv-expert-img", src: url, alt: worker.label, draggable: false })
							: h("span", { className: "xfv-expert-initial" }, initialOf(worker.label)),
						h("span", { className: "xfv-expert-status" }),
					),
					h("div", { className: "xfv-expert-name" }, captionOf(worker.label)),
					hover && busy
						? h(
								"div",
								{ className: "xfv-expert-task" },
								h("b", null, `${worker.label} · 工作中`),
								h("div", null, worker.task || "正在处理任务…"),
							)
						: null,
				);
			}

			/**
			 * 专家桌宠层组件。
			 */
			function ExpertTeam() {
				const controller = getController();
				const config = controller?.config ?? null;
				const [workers, setWorkers] = React.useState([]);
				const [available, setAvailable] = React.useState(false);
				// 被单独最小化（本任务内收起）的专家 id。内存态、逐 id 隔离、互不影响。
				const [minimizedIds, setMinimizedIds] = React.useState([]);

				React.useEffect(() => {
					let alive = true;
					let timer = null;

					const poll = async () => {
						if (controller === null) return;
						const data = await activities();
						if (!alive) return;
						if (data !== null) {
							setWorkers(Array.isArray(data.workers) ? data.workers : []);
							setAvailable(true);
						} else {
							setAvailable(false);
						}
					};

					poll();
					timer = setInterval(poll, POLL_MS);
					return () => {
						alive = false;
						if (timer !== null) clearInterval(timer);
					};
				}, [controller]);

				// 任务结束（专家不再 busy）时自动复位它的最小化状态 —— 下次照常冒出来。
				React.useEffect(() => {
					setMinimizedIds((prev) => {
						if (prev.length === 0) return prev;
						const busyIds = new Set(workers.filter((w) => w.busy === true).map((w) => w.id));
						const next = prev.filter((id) => busyIds.has(id));
						return next.length === prev.length ? prev : next;
					});
				}, [workers]);

				// 每位专家各自切换最小化状态，互不影响。
				const toggleMin = React.useCallback((id) => {
					setMinimizedIds((prev) => toggleMinimized(prev, id));
				}, []);

				// V1.9：没有在岗专家时整层不渲染任何桌宠（空闲隐藏）。
				const visible = visibleExperts(workers, minimizedIds);
				if (visible.length === 0) return null;

				return h(
					"div",
					{
						className: "xfv-experts",
						"data-xfv": "experts",
						"data-available": available ? "true" : "false",
						"data-visible": String(visible.length),
					},
					visible.map(({ worker, order }) =>
						h(ExpertAvatar, {
							key: worker.id,
							worker,
							url: avatarUrl(config, worker.id),
							order,
							onToggleMin: toggleMin,
						}),
					),
				);
			}

			__exports({ ExpertTeam });
		});

		__def("ui/Orb.js", (__exports, __req) => {
			/**
			 * 语音球浮层：注册到官方 `shell.overlay` 槽。
			 *
			 * ## 为什么是 `shell.overlay`
			 *
			 * 这个槽是官方明确留给"悬浮在整个应用之上"的席位（list 槽、可叠加、
			 * 默认 click-through）。相比之下 `root` 是单槽 —— 注册进去会把整个
			 * 应用框架顶掉。语音球必须与任何界面共存，只有 overlay 是正确选择。
			 *
			 * ## 交互约定
			 *
			 * - **单击**：启用 / 唤醒 / 打断播报（按当前状态决定，见 `controller.wake`）。
			 * - **长按 600ms**：打开设置面板。避免单击语义过载，同时不引入新按钮。
			 * - **右键**：同长按（桌面端习惯）。
			 *
			 * ## 为什么状态从 store 读而不是 React state
			 *
			 * 状态由非 React 的音频回调写（识别器 onend、播报 onend），
			 * 放进 React state 会立刻遇到闭包陈旧。这里用 `useSyncExternalStore`
			 * 直接订阅控制器快照，任何来源的变更都能立刻反映到界面。
			 */
			const React = require("react");

			const { SILENCE_SUBMIT_MS, STATES } = __req("core/constants.js");
			const { getController } = __req("core/instance.js");
			const { h, useStore } = __req("ui/dom.js");
			const { positionStyle } = __req("ui/drag.js");
			const { useDrag } = __req("ui/useDrag.js");
			const { TianxiOrb } = __req("ui/TianxiOrb.js");
			const { engineOptions } = __req("core/asr-preference.js");
			const { FOLLOW_CONFIG, formatSeconds, stopDurationOptions } = __req("core/silence-preference.js");

			/** 长按判定时长（毫秒）。 */
			const LONG_PRESS_MS = 600;

			/** 状态标签：把互动类型翻成用户一眼能懂的名字（需求④）。 */
			const LAST_KIND_LABEL = {
				approval: "最近互动（权限审核）",
				question: "最近互动（模型提问）",
				report: "最近互动（任务汇报）",
			};

			/** 状态简短操作提示（按当前配置的唤醒词动态生成，避免改名后界面脱节）。 */
			function statusHint(status, wakeWord = "壹号") {
				const name = typeof wakeWord === "string" && wakeWord.trim() !== "" ? wakeWord.trim() : "壹号";
				if (status === STATES.STANDBY) return `说「${name}」唤醒，或单击`;
				return HINTS[status] ?? "";
			}

			/** 状态的简短操作提示。 */
			const HINTS = {
				[STATES.OFF]: "单击启用语音",
				[STATES.STANDBY]: "说「壹号」唤醒，或单击",
				// 播报结束也落在「正在听」，所以这句要能覆盖两种来路：刚唤醒、刚听完回答。
				[STATES.ACTIVE]: "正在听，接着说就行；说完单击提交",
				[STATES.THINKING]: "思考中，单击可打断",
				[STATES.SPEAKING]: "播报中，单击可打断",
				[STATES.SLEEPING]: "休眠中，单击唤醒",
			};

			/**
			 * 语音球组件。
			 */
			function VoiceOrb() {
				const controller = getController();
				if (controller === null) return null;

				const subscribe = React.useCallback((callback) => controller.subscribe(callback), [controller]);
				const getSnapshot = React.useCallback(() => controller.getSnapshot(), [controller]);
				const snapshot = useStore(subscribe, getSnapshot);

				const [panelOpen, setPanelOpen] = React.useState(false);
				const longPressTimer = React.useRef(null);
				const longPressed = React.useRef(false);

				const config = controller.config;
				const status = snapshot.status;

				/** 清除长按计时（useCallback 稳定化，供 useDrag 回调引用）。 */
				const clearLongPress = React.useCallback(() => {
					if (longPressTimer.current !== null) {
						clearTimeout(longPressTimer.current);
						longPressTimer.current = null;
					}
				}, []);

				// 天禧风格动态悬浮球 + 拖拽。拖拽一开始就取消长按判定，
				// 避免"拖一下顺手弹出设置面板"这种恼人的误触。
				const drag = useDrag({
					storageKey: "orb",
					getSize: () => ({ w: 72, h: 72 }),
					onDragStart: clearLongPress,
				});
				const dragStyle = drag.position !== null ? positionStyle(drag.position) : undefined;

				/** 指针按下：同时交给拖拽 hook 和长按计时。 */
				const onPointerDown = (event) => {
					drag.bind.onPointerDown(event);
					longPressed.current = false;
					clearLongPress();
					longPressTimer.current = setTimeout(() => {
						longPressed.current = true;
						setPanelOpen(true);
					}, LONG_PRESS_MS);
				};

				/** 指针抬起：先让拖拽 hook 收尾；判定为拖拽就不再当作单击。 */
				const onPointerUp = (event) => {
					drag.bind.onPointerUp(event);
					clearLongPress();
					if (drag.wasDrag()) {
						longPressed.current = false;
						return;
					}
					if (longPressed.current) {
						longPressed.current = false;
						return;
					}
					if (status === STATES.OFF) controller.start();
					else if (status === STATES.SLEEPING || status === STATES.STANDBY) controller.wake();
					else if (status === STATES.ACTIVE) {
						// 正在听：单击 = 「我说完了，现在提交」。
						//
						// 这是需求「静音满阈值才算说完」的逃生口 —— 干等是默认行为，
						// 但人总有想立刻要答案的时候。没攒下内容时退化为"重开这一轮"，
						// 给个提示而不是静默无反应。
						if (!controller.submitTurn()) controller.notice("还没听到内容，请直接说。", "info");
					} else controller.interrupt();
				};

				React.useEffect(() => clearLongPress, []);

				// 待提交时每秒刷一次，好让"还有 N 秒提交"真的在走。
				// 状态快照只在 patch 时变化，光靠订阅看不出时间的流逝。
				const [, tickSecond] = React.useState(0);
				const pending = snapshot.pending ?? "";
				// V2.4.8：工单的"还剩 N 秒"也要每秒走 —— 与"待提交倒计时"同一条理由
				// （快照只在 patch 时变，看不出时间在流逝）。按 id 取依赖：同一张工单
				// 的 `deadline` 会因宽限而变，id 不变时下面那个 effect 不该重建。
				const orderId = snapshot.pendingWorkOrder?.id ?? "";
				React.useEffect(() => {
					if (status !== STATES.ACTIVE || pending === "") return undefined;
					const timer = setInterval(() => tickSecond((n) => n + 1), 1000);
					return () => clearInterval(timer);
				}, [status, pending]);
				React.useEffect(() => {
					if (orderId === "") return undefined;
					const timer = setInterval(() => tickSecond((n) => n + 1), 1000);
					return () => clearInterval(timer);
				}, [orderId]);

				const bubble = (() => {
					if (snapshot.notice !== "") return { text: snapshot.notice, kind: snapshot.noticeKind, tag: "" };
					// V2.4.8：工单优先于其它一切 —— 它是一条**正在等回话**的问句，
					// 用户必须看到"它听到了什么、准备派给谁"才核对得出来。
					//
					// 为什么排在 `partial`（播报中字幕）之后而不是之前：播报内容是
					// `speaker.speak()` 的实时片段，念的正是同一句工单；让字幕先占位，
					// 工单行在念完后接管 —— 否则会在朗读中途反复切换、看着像闪屏。
					//
					// 为什么**不**放进 `notice`：`notice` 有 4.2 秒 TTL，而工单要活
					// 20 秒（`confirm.timeoutMs`），用提示位显示会让它提前消失。
					const order = snapshot.pendingWorkOrder ?? null;
					if (order !== null && snapshot.partial === "") {
						const left = orderCountdown(order);
						return { text: `${order.speech}${left}`, kind: "info", tag: "待确认" };
					}
					if (snapshot.partial !== "" && status === STATES.SPEAKING) {
						return { text: snapshot.partial, kind: "info", tag: "播报" };
					}
					// 正在听且有内容：显示"已攒下的整轮 + 正在说的这半句"，让用户看到
					// 全部会被提交的内容。倒计时是必需的 —— 需求是"静音满阈值才提交"，
					// 不显示等待进度的话界面看起来就像卡住了。
					if (status === STATES.ACTIVE && (pending !== "" || snapshot.partial !== "")) {
						const live = snapshot.partial === "" ? "" : pending === "" ? snapshot.partial : `${pending}${snapshot.partial}`;
						return { text: `${live}${countdownSuffix(snapshot)}`, kind: "info", tag: pending === "" ? "听到" : "待提交" };
					}
					return null;
				})();

				return h(
					"div",
					{
						className: "xfv-root",
						"data-status": status,
						"data-position": config.ui.position,
						"data-xfv": "root",
					},
					panelOpen ? renderPanel(controller, snapshot, () => setPanelOpen(false)) : null,
					bubble !== null && config.ui.showTranscript
						? h(
								"div",
								{ className: "xfv-bubble", "data-kind": bubble.kind },
								bubble.tag !== "" ? h("span", { className: "xfv-tag" }, `${bubble.tag}｜`) : null,
								bubble.text,
							)
						: null,
					h(
						"button",
						{
							type: "button",
							className: "xfv-orb",
							style: dragStyle,
							title: `${statusHint(status, config?.wake?.word)}（拖动可移动，长按设置）`,
							"aria-label": `语音助手，当前${snapshot.label}。${statusHint(status, config?.wake?.word)}`,
							onPointerDown,
							onPointerMove: drag.bind.onPointerMove,
							onPointerUp,
							onPointerCancel: drag.bind.onPointerUp,
							onPointerLeave: clearLongPress,
							onContextMenu: (event) => {
								event.preventDefault();
								setPanelOpen(true);
							},
							onKeyDown: (event) => {
								if (event.key === "Enter" || event.key === " ") {
									event.preventDefault();
									onPointerUp({ pointerId: -1 });
								}
							},
						},
						h(TianxiOrb, { status }),
					),
				);
			}

			/**
			 * 拼出"还有 N 秒自动提交"的后缀（给用户看等待进度）。
			 *
			 * 用截止时刻现算，而不是让控制器每秒 patch —— 每秒写状态快照会把整棵
			 * 订阅树刷 60 次/分钟，纯属浪费。
			 *
			 * @param snapshot - 当前快照。
			 * @returns 形如 `（还有 42 秒自动提交）` 的字符串；算不出来时返回空串。
			 */
			function countdownSuffix(snapshot) {
				const dueAt = snapshot.pendingDueAt;
				if (typeof dueAt !== "number") return "";
				const left = Math.ceil((dueAt - Date.now()) / 1000);
				if (left <= 0) return "（即将提交）";
				return `（还有 ${left} 秒自动提交）`;
			}

			/**
			 * 拼出"还有 N 秒作废"的后缀（V2.4.8 工单）。
			 *
			 * 与 `countdownSuffix` 同一手法（用截止时刻现算，不由控制器每秒 patch），
			 * 但**必须分开一个函数**：工单的档位语义完全不同 —— 那边是"到点就提交"，
			 * 这边是"到点就作废"。合成一个函数就得传语义参数，反而更容易漂移。
			 *
			 * 剩 0 秒时显示「即将作废」而不是负秒：计时器可能因为主线程忙而晚几十毫秒
			 * 兑现，显示负数会让用户以为卡住了。
			 *
			 * @param order - 工单投影（`{ deadline }`）。
			 * @returns 形如 `（还有 12 秒确认）` 的字符串；算不出来时返回空串。
			 */
			function orderCountdown(order) {
				const deadline = order?.deadline;
				if (typeof deadline !== "number") return "";
				const left = Math.ceil((deadline - Date.now()) / 1000);
				if (left <= 0) return "（即将作废）";
				return `（还有 ${left} 秒确认）`;
			}

			/**
			 * 会话切换区（需求 ②）。
			 *
			 * ## 为什么必须是独立组件，而不是 renderPanel 里的一个函数（真机踩坑）
			 *
			 * 这段最早写成 `renderSessions(controller, snapshot)` 由 `renderPanel` 直接
			 * 调用。它里面有 `useState` / `useEffect` —— 而 `renderPanel` 只在
			 * `panelOpen === true` 时才被调用，于是：
			 *
			 * ```
			 * 面板开着 → 组件这次渲染多出 3 个 hook
			 * 面板关着 → 又少 3 个
			 * ```
			 *
			 * React 要求同一组件的 hook **调用顺序与数量在每次渲染间完全一致**，
			 * 这就直接抛 `Minified React error #310`（"Rendered more hooks than during
			 * the previous render"），整个 `shell.overlay` 槽条目崩掉、语音球消失。
			 *
			 * 根因是把带 hook 的逻辑写成了**条件调用的普通函数**：hook 是记在"当前
			 * 渲染中的组件"账上的，普通函数不会自开一个 hook 账本。提成真正的组件
			 * （`h(SessionsSection, …)`）之后，它的 hook 归自己的 fiber 管，
			 * 条件渲染它就完全合法 —— 这也是 React 里条件渲染的正确写法：**条件放在
			 * 组件外层，hooks 放在组件内部**。
			 *
			 * 注意：本文件里的 `renderPanel` / `renderSessions` 这类 `renderXxx` 命名
			 * 是"返回元素树的普通函数"，**绝不能在里面调 hook**。要用 hook 就提组件。
			 *
			 * ## 为什么列表要等用户展开才拉
			 *
			 * `ctx.sessions.refresh()` 是一次宿主往返。面板一打开就拉，会让"看一眼
			 * 状态"这种轻量操作也付网络代价；而本地投影（`listSessions()`）不发请求，
			 * 但可能落后于宿主的真实状态。折中是：**展开时拉一次**，之后用投影，
			 * 列表里给一个显式的"刷新"。
			 *
			 * @param props - `{ controller, snapshot }`。
			 */
			function SessionsSection(props) {
				const { controller, snapshot } = props;
				const [open, setOpen] = React.useState(false);
				const [rows, setRows] = React.useState([]);
				const [busy, setBusy] = React.useState(false);

				const reload = React.useCallback(
					async (withRefresh) => {
						setBusy(true);
						try {
							if (withRefresh) await controller.refreshSessions();
							setRows(controller.listSessions());
						} finally {
							setBusy(false);
						}
					},
					[controller],
				);

				// 展开时才拉一次宿主列表（见上面的取舍）。
				React.useEffect(() => {
					if (!open) return undefined;
					reload(true);
					return undefined;
				}, [open, reload]);

				const target = snapshot.sessionTarget ?? { mode: "", label: "尚未建立", id: null };
				const currentId = target.id;

				/** 切换后的统一收尾：重拉列表并折叠选择器。 */
				const act = async (operation) => {
					setBusy(true);
					try {
						await operation();
						setRows(controller.listSessions());
						setOpen(false);
					} finally {
						setBusy(false);
					}
				};

				return h(
					"div",
					{ className: "xfv-sessions" },
					h(
						"div",
						{ className: "xfv-sessions-head" },
						h("span", { className: "k" }, "语音去向"),
						h("span", { className: "v", "data-mode": target.mode }, target.label),
					),
					h(
						"div",
						{ className: "xfv-actions" },
						h(
							"button",
							{ type: "button", className: "xfv-btn", onClick: () => setOpen((value) => !value), disabled: busy },
							open ? "收起会话列表" : "切换会话…",
						),
						h(
							"button",
							{
								type: "button",
								className: "xfv-btn",
								disabled: busy,
								onClick: () => act(() => controller.newSession({})),
							},
							"新建会话",
						),
						target.mode !== "persistent"
							? h(
									"button",
									{
										type: "button",
										className: "xfv-btn",
										disabled: busy,
										onClick: () => act(() => controller.backToAssistant()),
									},
									"回到常驻助手",
								)
							: null,
					),
					open
						? h(
								"div",
								{ className: "xfv-session-list" },
								rows.length === 0
									? h("div", { className: "xfv-hint" }, busy ? "正在读取会话…" : "没有可切换的会话。")
									: rows.map((row) =>
											h(
												"button",
												{
													type: "button",
													className: "xfv-session-item",
													key: row.id,
													"data-current": row.id === currentId ? "true" : "false",
													disabled: busy,
													onClick: () => act(() => controller.switchSession(row.id)),
												},
												h("span", { className: "t" }, row.title),
												h(
													"span",
													{ className: "m" },
													[
														row.running ? "运行中" : "",
														row.id === currentId ? "当前" : "",
														row.cwd === "" ? "" : shortPath(row.cwd),
													]
														.filter((part) => part !== "")
														.join(" · "),
												),
											),
										),
								h(
									"div",
									{ className: "xfv-actions" },
									h(
										"button",
										{ type: "button", className: "xfv-btn", onClick: () => reload(true), disabled: busy },
										"刷新列表",
									),
								),
							)
						: null,
				);
			}

			/**
			 * V2.4 需求④：专家会话状态区（逐个改 活跃/挂起/完结）。
			 *
			 * ## 为什么和上面的 `SessionsSection` 是两个组件
			 *
			 * `SessionsSection` 管的是**壹号自己的语音去向**（DSH 会话投影：切换到哪个
			 * 会话去说话）。这里是**每位专家名下的会话状态机** —— 两套"会话"概念在
			 * 数据源、操作、后果上都不同，硬合一个组件只会让两边都难懂。
			 *
			 * ## 为什么是独立组件（老坑）
			 *
			 * 同 `SessionsSection`：里面有 `useState` / `useEffect`，而 `renderPanel`
			 * 是"条件调用的普通函数"。hook 必须挂在真正的组件 fiber 上，否则面板开合
			 * 会让 hook 数量变化 → React error #310 → 整个浮层槽崩掉、语音球消失。
			 *
			 * ## 交互约定（需求④原文：状态改变必须由用户确认）
			 *
			 * 每个会话一行，右侧三颗按钮「活跃 / 挂起 / 完结」，**点击即确认**。
			 * 不额外弹确认框：按钮本身就是显式动作，再弹一层是把用户的确认问两遍。
			 * 当前状态那颗按钮高亮（`data-on`），所以"点哪个会变成什么"没有歧义。
			 *
			 * @param props - `{ controller, snapshot }`。
			 */
			function ExpertSessionsSection(props) {
				const { controller, snapshot } = props;
				const [open, setOpen] = React.useState(false);
				const [busy, setBusy] = React.useState(false);
				const [rows, setRows] = React.useState(null);

				const load = React.useCallback(async () => {
					setBusy(true);
					try {
						setRows(await controller.refreshExpertSessions());
					} finally {
						setBusy(false);
					}
				}, [controller]);

				// 展开时拉一次（与会话列表同一取舍：展开才付网络代价）。
				React.useEffect(() => {
					if (!open) return undefined;
					load();
					return undefined;
				}, [open, load]);

				const view = rows ?? snapshot.expertSessions ?? {};
				const experts = (controller.config.routing?.workers ?? []).filter((w) => w.id !== "general");
				const anySession = Object.keys(view).length > 0;

				/** 点状态按钮：交给 controller（它负责调宿主 + 刷新 + 播报）。 */
				const pick = async (workerId, sessionId, status) => {
					setBusy(true);
					try {
						await controller.setExpertSessionStatus(workerId, sessionId, status);
						setRows(await controller.refreshExpertSessions());
					} finally {
						setBusy(false);
					}
				};

				return h(
					"div",
					{ className: "xfv-sessions" },
					h(
						"div",
						{ className: "xfv-sessions-head" },
						h("span", { className: "k" }, "专家会话"),
						h(
							"span",
							{ className: "v" },
							open ? "改状态后立即生效" : "每位专家同时只有一个活跃会话",
						),
					),
					h(
						"div",
						{ className: "xfv-actions" },
						h(
							"button",
							{ type: "button", className: "xfv-btn", onClick: () => setOpen((value) => !value), disabled: busy },
							open ? "收起专家会话" : "管理专家会话…",
						),
						open
							? h("button", { type: "button", className: "xfv-btn", onClick: load, disabled: busy }, "刷新")
							: null,
					),
					open
						? h(
								"div",
								{ className: "xfv-expert-sessions" },
								!anySession
									? h("div", { className: "xfv-hint" }, busy ? "正在读取…" : "还没有专家会话。")
									: experts.map((worker) => {
											const entry = view[worker.id];
											const sessions = entry?.sessions ?? [];
											if (sessions.length === 0) return null;
											return h(
												"div",
												{
													className: "xfv-expert-sessions-group",
													key: worker.id,
													// 探针锚点 + 样式钩子：按专家定位一组会话行。
													"data-xfv": "session-group",
													"data-worker": worker.id,
												},
												h(
													"div",
													{ className: "name" },
													h("span", null, worker.label ?? worker.id),
													h(
														"span",
														null,
														entry?.activeSessionId
															? `活跃 ${sessions.findIndex((s) => s.sessionId === entry.activeSessionId) + 1}`
															: "无活跃会话",
													),
												),
												sessions.map((session) =>
													h(
														"div",
														{
															className: "xfv-session-row",
															key: session.sessionId,
															"data-status": session.status ?? (session.active ? "active" : "suspended"),
															// 探针锚点：真浏览器验证要能定位"哪个专家的哪一行"。
															"data-xfv": "session-row",
															"data-session-id": session.sessionId,
														},
														h(
															"span",
															{ className: "label", title: session.label ?? "" },
															session.label ?? "未命名",
														),
														h(
															"span",
															{ className: "st" },
															{ active: "活跃", suspended: "挂起", finished: "完结" }[
																session.status ?? (session.active ? "active" : "suspended")
															] ?? "—",
														),
														h(
															"span",
															{ className: "picks" },
															...[
																{ status: "active", text: "活跃" },
																{ status: "suspended", text: "挂起" },
																{ status: "finished", text: "完结" },
															].map((option) =>
																h(
																	"button",
																	{
																		type: "button",
																		key: option.status,
																		// 当前状态高亮；已是活跃再点活跃无意义但无害（幂等）。
																		"data-on": (session.status ?? (session.active ? "active" : "suspended")) === option.status ? "true" : "false",
																		// 探针锚点：`[data-xfv="session-pick"][data-status-pick="suspended"]`
																		"data-xfv": "session-pick",
																		"data-status-pick": option.status,
																		disabled: busy,
																		onClick: () => pick(worker.id, session.sessionId, option.status),
																	},
																	option.text,
																),
															),
														),
													),
												),
											);
										}),
							)
						: null,
				);
			}

			/**
			 * 把工作目录压短（面板窄，完整路径会撑破布局）。
			 * @param cwd - 完整路径。
			 * @returns 缩略路径。
			 */
			function shortPath(cwd) {
				const normalized = String(cwd).replace(/[\\/]+$/, "");
				const parts = normalized.split(/[\\/]/).filter((part) => part !== "");
				if (parts.length <= 2) return normalized;
				return `…/${parts.slice(-2).join("/")}`;
			}

			/**
			 * 「唤醒自检」行（V2.4.4）。
			 *
			 * 为什么要有：待机时识别结果**完全不显示**，所以"唤不醒"在界面上永远只有
			 * 一个表现：没反应。但它至少对应三种原因 —— 音频没录到、被 VAD 字节下限
			 * 丢掉、识别成别的字。点一下按钮录 3 秒，把**模型实际听到的原文**显示出来，
			 * 三种原因立刻分得清，用户也不必再来回描述"喊了没用"。
			 *
			 * 用 `useState` 管忙碌态是安全的：这是独立组件，hook 顺序固定
			 * （不能在 `renderPanel` 里直接调用带 hook 的组件，见 KeepWakeSection 注释）。
			 */
			function SelfCheckRow(props) {
				const { controller, snapshot } = props;
				void snapshot.selfCheckAt; // 读它，确保自检结束后本行会重渲染
				const [busy, setBusy] = React.useState(false);
				const result = controller.selfCheck ?? null;

				const onClick = React.useCallback(async () => {
					setBusy(true);
					try {
						await controller.selfCheckWake(3000);
					} finally {
						setBusy(false);
					}
				}, [controller]);

				const wakeWord = controller.config?.wake?.word || "壹号";
				let hint = `点一下，说「${wakeWord}」`;
				if (busy) hint = "正在录 3 秒…";
				else if (result) {
					if (result.ok === false) hint = `失败：${result.error}`;
					else if (result.hit) hint = `✓ 听到「${result.text}」`;
					else hint = `听到「${result.text === "" ? "（空）" : result.text}」，未命中`;
				}

				return h(
					"div",
					{ className: "xfv-asr-row", title: "录 3 秒做一次识别，显示模型实际听到的原文" },
					h("span", { className: "xfv-asr-label" }, "唤醒自检"),
					h(
						"button",
						{
							type: "button",
							className: "xfv-mini-btn",
							"data-xfv": "self-check",
							disabled: busy,
							onClick,
						},
						busy ? "录制中…" : "开始自检",
					),
					h("span", { className: "xfv-asr-hint" }, hint),
				);
			}

			/**
			 * 识别方式 / 语言 / 自检（设置面板的 ASR 段）。
			 *
			 * `onChange` 直接调 `controller.selectAsr()` —— 它一次性完成"改偏好 +
			 * 落 localStorage + 换引擎 + 广播"，界面上的「识别」行会立刻跟着变。
			 * 不另存 React state：真相在 controller 的偏好里，state 只会漂移。
			 *
			 * @param props - `{ controller, snapshot }`。
			 */
			function AsrSection(props) {
				const { controller, snapshot } = props;
				const preference = controller.asrPreference ?? { engine: "auto", language: "auto", manual: false };
				const options = engineOptions({
					ears: controller.earsAvailable === true,
					sensevoice: controller.speechAvailable === true,
					http: controller.config.asr?.httpReady === true,
				});
				// 探测完成会 patch 一个 speechProbeAt，读它强制本组件随探测结果刷新。
				void snapshot.speechProbeAt;

				const currentEngine = preference.manual ? preference.engine : "auto";
				const onEngine = React.useCallback(
					(event) => {
						controller.selectAsr(event.target.value);
					},
					[controller],
				);
				const onLanguage = React.useCallback(
					(event) => {
						controller.selectAsr("sensevoice", event.target.value);
					},
					[controller],
				);

				return h(
					"div",
					{ className: "xfv-asr-section" },
					h(
						"label",
						{ className: "xfv-asr-row" },
						h("span", { className: "xfv-asr-label" }, "识别方式"),
						h(
							"select",
							{ className: "xfv-select", value: currentEngine, onChange: onEngine },
							...options.map((option) =>
								h(
									"option",
									{ key: option.value, value: option.value, disabled: option.available === false },
									`${option.label}${option.available === false ? "（未检测到）" : ""}`,
								),
							),
						),
					),
					currentEngine === "sensevoice"
						? h(
								"label",
								{ className: "xfv-asr-row" },
								h("span", { className: "xfv-asr-label" }, "识别语言"),
								h(
									"select",
									{ className: "xfv-select", value: preference.language, onChange: onLanguage },
									...(controller.speechLanguages ?? ["auto", "zh", "en", "yue", "ja", "ko"]).map((lang) =>
										h("option", { key: lang, value: lang }, lang),
									),
								),
							)
						: null,
					h(SelfCheckRow, { controller, snapshot }),
				);
			}

			/**
			 * 「休眠常听唤醒词」开关（V2.4.2）。
			 *
			 * 不持有 React state：真相在 `controller.config.sleep.keepWakeWord`，
			 * `setKeepWakeWord()` 会 patch 一个字段触发重渲染；多存一份 state 只会漂移。
			 * 与 AsrSection 一样用 `h(Section, …)` 挂载，不能在 renderPanel 里直接调用。
			 *
			 * @param props - `{ controller, snapshot }`。
			 */
			function KeepWakeSection(props) {
				const { controller, snapshot } = props;
				void snapshot.keepWakeWordAt; // 读它，确保开关变更后面板会重渲染
				const wakeWord = controller.config?.wake?.word || "壹号";
				const on = controller.keepWakeWord !== false;
				return h(
					"label",
					{ className: "xfv-asr-row", title: "关闭后休眠会释放麦克风，需点语音球或快捷键唤醒" },
					h("span", { className: "xfv-asr-label" }, "休眠常听唤醒词"),
					h("input", {
						type: "checkbox",
						className: "xfv-check",
						checked: on,
						"data-xfv": "keep-wake-toggle",
						onChange: (event) => controller.setKeepWakeWord(event.target.checked),
					}),
					h("span", { className: "xfv-asr-hint" }, on ? `喊「${wakeWord}」随时唤醒（本地识别）` : "休眠时释放麦克风"),
				);
			}

			/**
			 * 「停止时长」选择器（静音多久算这一轮说完）。
			 *
			 * 与 AsrSection / KeepWakeSection 一样是独立组件：里面有 `useCallback`，
			 * 必须在 renderPanel 里以 `h(StopDurationSection, …)` 挂载，不能在条件分支里直接调用。
			 * 不持有 React state —— 真相在 controller 的偏好里，只读快照的 `stopDurationAt`
			 * 触发重渲染，多存一份 state 只会漂移。
			 *
			 * @param props - `{ controller, snapshot }`。
			 */
			function StopDurationSection(props) {
				const { controller, snapshot } = props;
				void snapshot.stopDurationAt;
				const selected = controller.stopSilencePreference === null
					? String(FOLLOW_CONFIG)
					: String(controller.stopSilencePreference);
				const onChange = React.useCallback(
					(event) => controller.setStopSilence(event.target.value),
					[controller],
				);
				return h(
					"label",
					{
						className: "xfv-asr-row",
						title: "静音多久算这轮说完；改设置不会立刻提交已攒内容，等不及请单击语音球",
					},
					h("span", { className: "xfv-asr-label" }, "停止时长"),
					h(
						"select",
						{ className: "xfv-select", value: selected, onChange, "data-xfv": "stop-duration" },
						...stopDurationOptions(controller.baseSilenceMs).map((option) =>
							h("option", { key: option.value, value: option.value }, option.label),
						),
					),
				);
			}

			/**
			 * 渲染设置/状态面板。
			 * @param controller - 语音控制器。
			 * @param snapshot - 当前快照。
			 * @param onClose - 关闭回调。
			 */
			function renderPanel(controller, snapshot, onClose) {
				const wakeWord = controller.config?.wake?.word || "壹号";
				const engineLabel = {
					webspeech: "浏览器识别",
					"webspeech-fallback": "浏览器识别（已降级）",
					http: "上游转写",
					"http-fallback": "上游转写（已降级）",
					ears: "内置本地 Whisper",
					sensevoice: "内置本地 SenseVoice",
					none: "无可用引擎",
				}[snapshot.engine] ?? snapshot.engine;

				const polishLabel =
					snapshot.polishVia === "llm"
						? "模型润色"
						: snapshot.polishVia === "rules"
							? "规则清理"
							: snapshot.polishVia === "raw"
								? "原样发送"
								: controller.config.polish.enabled
									? "就绪"
									: "已关闭";

				return h(
					"div",
					{ className: "xfv-panel", role: "dialog", "aria-label": "语音助手设置" },
					h(
						"div",
						{ className: "xfv-panel-head" },
						h("span", { className: "xfv-title" }, `${wakeWord} · 语音助手`),
						h("button", { type: "button", className: "xfv-close", onClick: onClose, "aria-label": "关闭" }, "×"),
					),
					row("状态", snapshot.label),
					row("唤醒词", `${controller.config.wake.word}${controller.config.wake.aliases.length > 0 ? `（含 ${controller.config.wake.aliases.length} 个同音）` : ""}`),
					row("识别", engineLabel),
					// 识别方式选择：用户可自主切换引擎 / SenseVoice 语言，即时生效并持久化。
					// 以组件形式挂载（不是函数调用），否则 hook 数量随面板开合变化会打崩浮层。
					h(AsrSection, { controller, snapshot }),
					row("润色", polishLabel),
					// 两层架构：路由开关 + 最近一次派给了哪位 worker 专家。
					row(
						"专家路由",
						controller.config.routing?.enabled === true
							? snapshot.routedWorker === ""
								? `开启（${(controller.config.routing.workers ?? []).length} 位专家；最近一条未分派/派给${wakeWord}）`
								: `开启 → ${snapshot.routedWorker}`
							: "已关闭",
					),
					row("休眠", `${Math.round(controller.config.sleep.idleTimeoutMs / 1000)} 秒无语音（播报完也按这个计时）`),
					// V2.6：播报期间开麦、可打断并记住话头。有断点时把"说继续能接上"
					// 写在面板上，用户不必猜这个机制是否生效。
					row(
						"插话续说",
						controller.config.turn?.barge === false
							? "已关闭（播报时关麦）"
							: controller.threadMemory?.has(controller.threadScope())
								? "开启（有断点，说「继续」接上）"
								: "开启（打断后说「继续」接上）",
					),
					// V2.4.8：工单确认闸。派单是有副作用的动作，所以识别出结果后先把
					// 「任务 + 目标」念回成一张工单，等用户**语音**确认才真派。
					// 当前有工单在等确认时，把它连倒计时一起显示在这里 —— 设置面板与
					// 语音球的 HUD 都看得到（用户可能开着设置面板在核对）。
					row(
						"派单确认",
						controller.config.confirm?.enabled === false
							? "已关闭（识别后直接派单）"
							: snapshot.pendingWorkOrder
								? `待确认：${snapshot.pendingWorkOrder.task}${orderCountdown(snapshot.pendingWorkOrder)}`
								: `开启（念回工单，语音确认后才派；${Math.round((controller.config.confirm?.timeoutMs ?? 20000) / 1000)} 秒未确认即作废）`,
					),
					// V2.4.2：休眠常听唤醒词的开关。默认开（内置识别是本地推理，音频
					// 只走 127.0.0.1，不上传云端），关掉后休眠真正释放麦克风。
					// 用独立组件挂载而不是直接调函数：与 AsrSection 同理，避免面板开合
					// 时 hook 数量变化打崩浮层。
					h(KeepWakeSection, { controller, snapshot }),
					// V1.3 委托汇报：派单期间显示"处理中"，完成后这里留最近一条要点。
					// 只看"专家路由"会以为派完单就没下文了 —— 用户需要一条可见的回执。
					row(
						"后台任务",
						(snapshot.pendingDelegations ?? 0) > 0
							? `${snapshot.pendingDelegations} 项处理中（完成后我会汇报要点）`
							: "无在途任务",
					),
					// 需求④：三类互动（审批 / 提问 / 汇报）走**同一条按时间的流**，
					// 这条留的是最近一条的原话。标签随类型变 —— 都写"最近汇报"会让
					// 用户以为念的是任务结果，实际可能是"某工具需要你去界面允许"。
					row(LAST_KIND_LABEL[String(snapshot.lastInteractionKind ?? "")] ?? "最近互动", snapshot.lastReport === "" ? "暂无" : snapshot.lastReport),
					// 互动流的总闸 + 两类旁听的开关（与宿主侧配置同口径，只读展示）。
					// 为什么把"不做语音代答"写死在这里：用户会对着屏幕喊"允许"，
					// 提前说清比事后解释便宜。
					row(
						"互动流",
						controller.config.interactions?.enabled === false
							? "已关闭（不播报审批 / 提问 / 汇报）"
							: `已开启（审批 ${controller.config.interactions?.announceApprovals === false ? "关" : "开"}，提问 ${controller.config.interactions?.announceQuestions === false ? "关" : "开"}；只播报，不代答）`,
					),
					row("完成判据", `静音 ${formatSeconds(controller.stopSilenceMs ?? SILENCE_SUBMIT_MS)} 秒提交（单击语音球可立即提交）`),
					// 同一旋钮的用户层入口：切档即时生效、刷新保留，「跟随配置」退回宿主值。
					h(StopDurationSection, { controller, snapshot }),
					row("回声抑制", controller.config.turn?.echoGuard === false ? "已关闭" : "已开启"),
					// 常驻会话在侧边栏的标注名。为什么不是"隐藏"：DSH 没有安全的隐藏
					// 机制（归档会让助手哑掉、subagent 标记会让会话连不上），所以需求 ①
					// 的落点是"可见但一眼可辨"。把标注名显示在这里，用户对得上侧边栏里
					// 那一条到底是哪来的。
					row(
						"常驻会话标注",
						controller.config.session?.label === ""
							? "未设置（用自动标题）"
							: `${controller.config.session?.label ?? `${wakeWord} · 常驻助手`}（侧边栏可见）`,
					),
					// 全局记忆：注册在根作用域的 prompt 段，对 DSH 全部会话生效。
					row(
						"全局记忆",
						controller.config.memory?.active === true
							? "已生效（对全部会话）"
							: controller.config.memory?.global === true
								? "已开启但未生效（正文为空或服务不可用）"
								: "未开启",
					),
					// 提问应答：**只做「模型提问」，不碰「工具审批」**。
					//   * 关闭 → 连旁听都不做（不念问题）
					//   * 已接入 → 显示当前是否正等作答
					//
					// 为什么把"工具审批不做"写进界面：用户会以为"语音助手能审批"，
					// 结果发现喊"允许"没用。提前说清楚比事后解释便宜。
					//
					// **范围说明必须任何时候都在**：早先只在"空闲"分支带这句，于是
					// 一进入待答态就消失了 —— 而那正是用户最可能对着屏幕喊"允许"的
					// 时刻（真机冒烟就是这么抓出来的）。所以拆成"状态 + 恒定范围"。
					row(
						"语音应答",
						`${questionSummary(controller)}（只答模型提问，工具审批请在界面操作）`,
					),
					// 会话切换区。**以组件形式渲染**（`h(SessionsSection, …)`）而不是
					// 调用 `renderSessions(...)` —— 后者会在 renderPanel 的调用栈里
					// 执行它的 useState，React 会直接抛 error #310 把浮层槽打崩。
					// 详见 SessionsSection 的注释。
					h(SessionsSection, { controller, snapshot }),
					// V2.4 需求④：专家会话状态机。与上面那个"语音去向"是两套会话概念，
					// 故独立成区（见 ExpertSessionsSection 的注释）。
					h(ExpertSessionsSection, { controller, snapshot }),
					row("语音会话", snapshot.sessionId === null ? "尚未创建" : String(snapshot.sessionId).slice(0, 8)),
					snapshot.error !== "" ? row("最近错误", snapshot.error) : null,
					h(
						"div",
						{ className: "xfv-actions" },
						h(
							"button",
							{
								type: "button",
								className: "xfv-btn",
								"data-primary": "true",
								onClick: () => (snapshot.status === STATES.OFF ? controller.start() : controller.wake()),
							},
							snapshot.status === STATES.OFF ? "启用语音" : "唤醒",
						),
						h(
							"button",
							{
								type: "button",
								className: "xfv-btn",
								onClick: () => controller.say(`你好，我是${wakeWord}。语音链路正常。`),
							},
							"试听",
						),
						h(
							"button",
							{
								type: "button",
								className: "xfv-btn",
								onClick: () => controller.sleep(),
								disabled: snapshot.status === STATES.SLEEPING || snapshot.status === STATES.OFF,
							},
							"休眠",
						),
						h(
							"button",
							{
								type: "button",
								className: "xfv-btn",
								onClick: () => controller.stop(),
								disabled: snapshot.status === STATES.OFF,
							},
							"停用",
						),
					),
					snapshot.history.length > 0
						? h(
								"div",
								{ className: "xfv-history" },
								snapshot.history.map((item, index) =>
									h(
										"div",
										{ className: "xfv-history-item", key: `${item.time}-${index}` },
										h("b", null, item.role === "user" ? "你说：" : `${wakeWord}：`),
										item.text.length > 60 ? `${item.text.slice(0, 60)}…` : item.text,
									),
								),
							)
						: null,
					h(
						"div",
						{ className: "xfv-hint" },
						"快捷键 ",
						h("span", { className: "xfv-kbd" }, "Alt"),
						" + ",
						h("span", { className: "xfv-kbd" }, "Shift"),
						" + ",
						h("span", { className: "xfv-kbd" }, "V"),
						" 唤醒 / 休眠。长按语音球打开此面板。",
					),
				);
			}

			/**
			 * 一行键值。
			 * @param key - 左侧说明。
			 * @param value - 右侧值。
			 */
			function row(key, value) {
				return h("div", { className: "xfv-row" }, h("span", { className: "k" }, key), h("span", { className: "v" }, value));
			}

			/**
			 * 面板里"语音应答"那一行的状态短语（不含范围说明）。
			 *
			 * 三种状态必须分得清，而且措辞要**如实**：
			 *   - 有 `continued` 问题 → 能语音答，说"可以直接说答案"；
			 *   - 有 `open` 问题 → 界面还能答，语音插不进去（DSH 的 `answer()`
			 *     只收 `continued`），说"我念给您听"；
			 *   - 没问题 → 报"已接入"或"未接入"。
			 *
			 * ⚠️ 措辞不要说"未接入（该会话无提问投影）"这种**把实现细节当结论**的话：
			 * 投影为空在本机默认配置（legacy）下是**正常**的，而播报走的是事件流，
			 * 与投影无关。说成"没接入"会让用户以为功能坏了。
			 *
			 * @param controller - 语音控制器。
			 * @returns 状态短语。
			 */
			function questionSummary(controller) {
				const current = controller.getSnapshot().question;
				if (current !== null && current !== undefined) {
					return current.state === "continued" ? "正等您作答，可以直接说答案" : "问题在界面上，我念给您听";
				}
				// 桥是否绑过会话（播报不依赖它，但能反映"会话就绪了没有"）。
				const bound = controller.questions?.sessionId !== null && controller.questions?.sessionId !== undefined;
				return bound ? "已接入，暂无待答问题" : "等会话就绪后开始旁听";
			}

			__exports({ VoiceOrb });
		});

		__def("ui/TianxiOrb.js", (__exports, __req) => {
			/**
			 * 天禧风格动态悬浮球（Canvas 2D 流体光晕球）。
			 *
			 * ## 设计原则
			 *   1. **统一视觉语言（不用颜色区分状态）**：所有状态共用同一套「深邃钴蓝流体核心 +
			 *      半透明电光蓝交织丝带壳层 + 顶部暖琥珀光晕」的天禧悬浮球配色；
			 *   2. **纯动态表达状态**：通过球体流体波纹频率、有机起伏幅度、壳层旋转速度、
			 *      外扩声波涟漪与轨道光点等运动形态平滑插值来区分 6 个状态：
			 *      - `off`      ：静止微暗，零动画开销（不启动 rAF）；
			 *      - `standby`  ：缓慢呼吸 + 轻柔流体漂移；
			 *      - `active`   ：灵动高频边缘波纹 + 向外扩散的收音涟漪环；
			 *      - `thinking` ：紧凑高速反向旋转壳层 + 双轨道流光粒子；
			 *      - `speaking` ：类语调节奏的饱满声浪起伏 + 弹性呼吸律动；
			 *      - `sleeping` ：极慢微幅舒缓漂移，静谧休眠态。
			 *   3. **低开销与可访问性**：监听 `visibilitychange` 与 `prefers-reduced-motion`，
			 *      页面不可见或开启减少动效时自动停止循环，仅保留静止帧。
			 */
			const React = require("react");

			const { STATES } = __req("core/constants.js");
			const { h } = __req("ui/dom.js");

			/** 画布逻辑尺寸（px）：比 68px 按钮略大，避免流体外溢与涟漪被裁切。 */
			const CANVAS_SIZE = 96;

			/**
			 * 各状态的纯运动学参数表（绝不含任何色相/颜色切换）。
			 *
			 * - `speed`      : 流体相位推进速率
			 * - `amp`        : 壳层有机波动幅度（占半径比例）
			 * - `scale`      : 整体缩放系数
			 * - `breatheAmp` : 呼吸缩放振幅
			 * - `breatheHz`  : 呼吸频率（rad/s）
			 * - `ripple`     : 外扩声波涟漪强度（0..1）
			 * - `orbit`      : 思考态轨道流光强度（0..1）
			 * - `voiceMod`   : 播报态语调包络调制强度（0..1）
			 * - `alpha`      : 球体整体通透度
			 */
			const MOTION_PROFILES = {
				[STATES.OFF]: {
					speed: 0,
					amp: 0.018,
					scale: 0.90,
					breatheAmp: 0,
					breatheHz: 0,
					ripple: 0,
					orbit: 0,
					voiceMod: 0,
					alpha: 0.66,
				},
				[STATES.STANDBY]: {
					speed: 0.58,
					amp: 0.056,
					scale: 0.98,
					breatheAmp: 0.022,
					breatheHz: 1.5,
					ripple: 0,
					orbit: 0,
					voiceMod: 0,
					alpha: 0.96,
				},
				[STATES.ACTIVE]: {
					speed: 1.48,
					amp: 0.088,
					scale: 1.04,
					breatheAmp: 0.032,
					breatheHz: 3.1,
					ripple: 1.0,
					orbit: 0,
					voiceMod: 0.22,
					alpha: 1.0,
				},
				[STATES.THINKING]: {
					speed: 2.35,
					amp: 0.072,
					scale: 1.0,
					breatheAmp: 0.024,
					breatheHz: 3.8,
					ripple: 0,
					orbit: 1.0,
					voiceMod: 0,
					alpha: 1.0,
				},
				[STATES.SPEAKING]: {
					speed: 1.95,
					amp: 0.105,
					scale: 1.05,
					breatheAmp: 0.048,
					breatheHz: 5.2,
					ripple: 0.65,
					orbit: 0,
					voiceMod: 1.0,
					alpha: 1.0,
				},
				[STATES.SLEEPING]: {
					speed: 0.18,
					amp: 0.032,
					scale: 0.93,
					breatheAmp: 0.014,
					breatheHz: 0.9,
					ripple: 0,
					orbit: 0,
					voiceMod: 0,
					alpha: 0.82,
				},
			};

			/** 三层交织流体丝带壳层定义（统一钴蓝-电蓝-暖琥珀天禧色调）。 */
			const SHELLS = [
				{
					radiusRatio: 1.03,
					lobesA: 3,
					lobesB: 4,
					dir: 1,
					phaseOffset: 0.0,
					tilt: -0.22,
					fillAlpha: 0.22,
					strokeWidth: 1.35,
					strokeAlpha: 0.82,
				},
				{
					radiusRatio: 0.98,
					lobesA: 4,
					lobesB: 2,
					dir: -1.15,
					phaseOffset: 2.1,
					tilt: 0.34,
					fillAlpha: 0.18,
					strokeWidth: 1.2,
					strokeAlpha: 0.72,
				},
				{
					radiusRatio: 0.93,
					lobesA: 3,
					lobesB: 5,
					dir: 0.82,
					phaseOffset: 4.2,
					tilt: 0.08,
					fillAlpha: 0.15,
					strokeWidth: 1.05,
					strokeAlpha: 0.62,
				},
			];

			function lerp(a, b, t) {
				return a + (b - a) * t;
			}

			/**
			 * 绘制单个闭合有机流体曲线路径（极坐标多谐波平滑轮廓）。
			 */
			function traceOrganicShell(ctx, cx, cy, baseR, amp, phase, shell, voiceBoost) {
				const steps = 72;
				const a1 = amp * (0.68 + voiceBoost * 0.42);
				const a2 = amp * (0.44 + voiceBoost * 0.28);
				const a3 = amp * 0.22;
				const p1 = phase * shell.dir + shell.phaseOffset;
				const p2 = -phase * shell.dir * 1.37 + shell.phaseOffset * 1.7;
				const p3 = phase * 0.65 - shell.phaseOffset;

				ctx.beginPath();
				for (let i = 0; i <= steps; i += 1) {
					const theta = (i / steps) * Math.PI * 2;
					const wave =
						a1 * Math.sin(shell.lobesA * theta + p1) +
						a2 * Math.cos(shell.lobesB * theta + p2) +
						a3 * Math.sin(2 * theta + p3);
					const r = baseR * (1 + wave);
					const x = cx + Math.cos(theta + shell.tilt) * r;
					const y = cy + Math.sin(theta + shell.tilt) * r;
					if (i === 0) ctx.moveTo(x, y);
					else ctx.lineTo(x, y);
				}
				ctx.closePath();
			}

			/**
			 * 渲染一帧天禧风格动态流体球。
			 */
			function drawTianxiFrame(ctx, size, timeSec, phase, cur) {
				const cx = size / 2;
				const cy = size / 2;
				ctx.clearRect(0, 0, size, size);

				// 语调/声浪包络（多频率叠加产生自然对话起伏，不死板）
				const speechEnv =
					cur.voiceMod > 0.01
						? cur.voiceMod *
							(0.5 +
								0.32 * Math.sin(timeSec * 7.2) +
								0.18 * Math.sin(timeSec * 12.6 + 1.1) +
								0.14 * Math.cos(timeSec * 4.3))
						: 0;

				const breathe =
					cur.breatheAmp > 0 ? Math.sin(timeSec * cur.breatheHz) * cur.breatheAmp : 0;
				const dynamicScale = cur.scale + breathe + speechEnv * 0.045;
				const baseR = 27.5 * dynamicScale;

				ctx.save();
				ctx.globalAlpha = Math.max(0.4, Math.min(1, cur.alpha));

				// 1. 柔和外围环境蓝光（统一钴蓝外辉光，深浅背景都立体）
				const ambientGrad = ctx.createRadialGradient(cx, cy, baseR * 0.55, cx, cy, baseR * 1.52);
				ambientGrad.addColorStop(0, "rgba(22, 82, 255, 0.34)");
				ambientGrad.addColorStop(0.62, "rgba(28, 100, 255, 0.14)");
				ambientGrad.addColorStop(1, "rgba(28, 100, 255, 0)");
				ctx.fillStyle = ambientGrad;
				ctx.beginPath();
				ctx.arc(cx, cy, baseR * 1.52, 0, Math.PI * 2);
				ctx.fill();

				// 2. 收音/播报外扩涟漪环（仅靠动效表达活跃状态，保持同一电光蓝色）
				if (cur.ripple > 0.02) {
					for (let i = 0; i < 2; i += 1) {
						const progress = ((timeSec * 0.72 + i * 0.5) % 1);
						const rippleR = baseR * (1.02 + progress * 0.52);
						const fade = (1 - progress) * (1 - progress) * cur.ripple * 0.48;
						ctx.save();
						ctx.strokeStyle = `rgba(92, 166, 255, ${fade.toFixed(3)})`;
						ctx.lineWidth = 1.4 - progress * 0.6;
						ctx.beginPath();
						ctx.arc(cx, cy, rippleR, 0, Math.PI * 2);
						ctx.stroke();
						ctx.restore();
					}
				}

				// 3. 深邃钴蓝流体核心球体（天禧核心质感：中心暗幽蓝 → 边缘电光蓝）
				const coreGrad = ctx.createRadialGradient(
					cx - baseR * 0.18,
					cy + baseR * 0.16,
					baseR * 0.08,
					cx,
					cy,
					baseR * 1.06,
				);
				coreGrad.addColorStop(0, "#05124a");
				coreGrad.addColorStop(0.54, "#0b2cb3");
				coreGrad.addColorStop(0.84, "#1a5bff");
				coreGrad.addColorStop(1, "rgba(44, 128, 255, 0.92)");
				ctx.fillStyle = coreGrad;
				ctx.beginPath();
				ctx.arc(cx, cy, baseR * 0.97, 0, Math.PI * 2);
				ctx.fill();

				// 4. 球体内流动的深浅光斑（随相位缓移，营造 3D 液体深度感）
				ctx.save();
				ctx.beginPath();
				ctx.arc(cx, cy, baseR * 0.96, 0, Math.PI * 2);
				ctx.clip();

				const swirlX = cx + Math.cos(phase * 0.7) * baseR * 0.34;
				const swirlY = cy + Math.sin(phase * 0.85) * baseR * 0.28;
				const innerGlow = ctx.createRadialGradient(swirlX, swirlY, 1, swirlX, swirlY, baseR * 0.85);
				innerGlow.addColorStop(0, "rgba(78, 160, 255, 0.52)");
				innerGlow.addColorStop(0.55, "rgba(22, 84, 255, 0.22)");
				innerGlow.addColorStop(1, "rgba(5, 16, 68, 0)");
				ctx.fillStyle = innerGlow;
				ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);

				// 顶部暖琥珀光晕（本地天禧悬浮球最具辨识度的暖橘-金顶光，所有状态恒定不变）
				const crownDriftX = Math.sin(phase * 0.55) * baseR * 0.12;
				const crownX = cx + crownDriftX;
				const crownY = cy - baseR * 0.74;
				const crownGrad = ctx.createRadialGradient(crownX, crownY, 1, crownX, crownY, baseR * 0.78);
				crownGrad.addColorStop(0, "rgba(255, 198, 138, 0.88)");
				crownGrad.addColorStop(0.38, "rgba(255, 132, 66, 0.54)");
				crownGrad.addColorStop(0.75, "rgba(186, 86, 98, 0.16)");
				crownGrad.addColorStop(1, "rgba(20, 62, 210, 0)");
				ctx.fillStyle = crownGrad;
				ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);
				ctx.restore();

				// 5. 三层交织半透明流体丝带壳层（天禧标志性重叠光膜效果）
				const strokeGrad = ctx.createLinearGradient(cx, cy - baseR * 1.12, cx, cy + baseR * 1.12);
				strokeGrad.addColorStop(0, "rgba(255, 212, 166, 0.92)");
				strokeGrad.addColorStop(0.24, "rgba(164, 212, 255, 0.88)");
				strokeGrad.addColorStop(0.68, "rgba(74, 152, 255, 0.84)");
				strokeGrad.addColorStop(1, "rgba(128, 198, 255, 0.92)");

				ctx.save();
				ctx.globalCompositeOperation = "screen";
				for (let i = 0; i < SHELLS.length; i += 1) {
					const shell = SHELLS[i];
					const r = baseR * shell.radiusRatio;
					traceOrganicShell(ctx, cx, cy, r, cur.amp, phase, shell, speechEnv);

					const fillGrad = ctx.createRadialGradient(
						cx + crownDriftX * 0.5,
						cy - r * 0.55,
						r * 0.1,
						cx,
						cy,
						r * 1.15,
					);
					fillGrad.addColorStop(0, `rgba(255, 168, 108, ${(shell.fillAlpha * 0.55).toFixed(3)})`);
					fillGrad.addColorStop(0.45, `rgba(42, 122, 255, ${shell.fillAlpha.toFixed(3)})`);
					fillGrad.addColorStop(1, `rgba(26, 86, 255, ${(shell.fillAlpha * 0.35).toFixed(3)})`);
					ctx.fillStyle = fillGrad;
					ctx.fill();

					ctx.strokeStyle = strokeGrad;
					ctx.lineWidth = shell.strokeWidth;
					ctx.globalAlpha = Math.max(0.3, cur.alpha * shell.strokeAlpha);
					ctx.stroke();
				}
				ctx.restore();

				// 6. 球体顶部轻盈玻璃高光弧
				ctx.save();
				const specGrad = ctx.createRadialGradient(
					cx + crownDriftX * 0.6,
					cy - baseR * 0.78,
					0.5,
					cx + crownDriftX * 0.6,
					cy - baseR * 0.78,
					baseR * 0.46,
				);
				specGrad.addColorStop(0, "rgba(255, 240, 224, 0.72)");
				specGrad.addColorStop(0.5, "rgba(255, 180, 126, 0.24)");
				specGrad.addColorStop(1, "rgba(255, 180, 126, 0)");
				ctx.fillStyle = specGrad;
				ctx.beginPath();
				ctx.arc(cx + crownDriftX * 0.6, cy - baseR * 0.78, baseR * 0.46, 0, Math.PI * 2);
				ctx.fill();
				ctx.restore();

				// 7. 思考态双轨道流光粒子（纯动态表达思考，沿同一星蓝-暖白光轨旋转）
				if (cur.orbit > 0.02) {
					ctx.save();
					ctx.globalCompositeOperation = "screen";
					for (let k = 0; k < 2; k += 1) {
						const dir = k === 0 ? 1 : -1;
						const angle = timeSec * 3.1 * dir + k * Math.PI;
						const orbitR = baseR * (1.17 + k * 0.08);
						const arcSpan = 0.85;

						// 拖尾光弧
						ctx.strokeStyle = `rgba(170, 218, 255, ${(0.58 * cur.orbit).toFixed(3)})`;
						ctx.lineWidth = 1.6;
						ctx.lineCap = "round";
						ctx.beginPath();
						ctx.arc(cx, cy, orbitR, angle - arcSpan * dir, angle, dir < 0);
						ctx.stroke();

						// 领航光点
						const px = cx + Math.cos(angle) * orbitR;
						const py = cy + Math.sin(angle) * orbitR;
						const dotGrad = ctx.createRadialGradient(px, py, 0.4, px, py, 4.4);
						dotGrad.addColorStop(0, `rgba(255, 246, 234, ${(0.95 * cur.orbit).toFixed(3)})`);
						dotGrad.addColorStop(0.5, `rgba(130, 198, 255, ${(0.55 * cur.orbit).toFixed(3)})`);
						dotGrad.addColorStop(1, "rgba(130, 198, 255, 0)");
						ctx.fillStyle = dotGrad;
						ctx.beginPath();
						ctx.arc(px, py, 4.4, 0, Math.PI * 2);
						ctx.fill();
					}
					ctx.restore();
				}

				ctx.restore();
			}

			/**
			 * 动态天禧悬浮球组件。
			 *
			 * @param props - `{ status }`，当前语音控制器状态。
			 */
			function TianxiOrb({ status }) {
				const canvasRef = React.useRef(null);
				const targetRef = React.useRef(MOTION_PROFILES[status] ?? MOTION_PROFILES[STATES.STANDBY]);

				// 更新目标运动参数（由 rAF 内部平滑插值，避免状态切换时重开动画循环产生跳帧）
				targetRef.current = MOTION_PROFILES[status] ?? MOTION_PROFILES[STATES.STANDBY];

				React.useEffect(() => {
					const canvas = canvasRef.current;
					if (canvas === null || typeof window === "undefined") return undefined;
					const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
					if (ctx === null) return undefined;

					const dpr = Math.min(window.devicePixelRatio || 1, 2);
					canvas.width = Math.round(CANVAS_SIZE * dpr);
					canvas.height = Math.round(CANVAS_SIZE * dpr);
					ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

					const reducedMotion =
						typeof window.matchMedia === "function" &&
						window.matchMedia("(prefers-reduced-motion: reduce)").matches;

					const current = { ...targetRef.current };
					let phase = 0.6;
					let rafId = 0;
					let lastTs = 0;
					let stopped = false;

					const renderOnce = (ts) => {
						const nowSec = ts * 0.001;
						drawTianxiFrame(ctx, CANVAS_SIZE, nowSec, phase, current);
					};

					if (reducedMotion) {
						renderOnce(0);
						return undefined;
					}

					const tick = (ts) => {
						if (stopped) return;
						const dt = lastTs === 0 ? 0.016 : Math.min(0.05, Math.max(0.001, (ts - lastTs) * 0.001));
						lastTs = ts;

						const target = targetRef.current;
						const blend = 1 - Math.exp(-dt * 6.5);
						current.speed = lerp(current.speed, target.speed, blend);
						current.amp = lerp(current.amp, target.amp, blend);
						current.scale = lerp(current.scale, target.scale, blend);
						current.breatheAmp = lerp(current.breatheAmp, target.breatheAmp, blend);
						current.breatheHz = lerp(current.breatheHz, target.breatheHz, blend);
						current.ripple = lerp(current.ripple, target.ripple, blend);
						current.orbit = lerp(current.orbit, target.orbit, blend);
						current.voiceMod = lerp(current.voiceMod, target.voiceMod, blend);
						current.alpha = lerp(current.alpha, target.alpha, blend);

						phase += dt * current.speed;
						renderOnce(ts);

						// `off` 状态收敛后自动停帧省电；切回其它状态时由下方 status effect 或页面可见性重唤醒
						const settledOff =
							target.speed === 0 &&
							current.speed < 0.01 &&
							current.ripple < 0.01 &&
							current.orbit < 0.01 &&
							Math.abs(current.alpha - target.alpha) < 0.01;
						if (!settledOff && (typeof document === "undefined" || !document.hidden)) {
							rafId = window.requestAnimationFrame(tick);
						} else {
							rafId = 0;
						}
					};

					const kick = () => {
						if (stopped || rafId !== 0) return;
						if (typeof document !== "undefined" && document.hidden) return;
						lastTs = 0;
						rafId = window.requestAnimationFrame(tick);
					};

					const onVisibility = () => {
						if (typeof document === "undefined") return;
						if (document.hidden) {
							if (rafId !== 0) {
								window.cancelAnimationFrame(rafId);
								rafId = 0;
							}
						} else {
							kick();
						}
					};

					canvas.__xfvKick = kick;
					if (typeof document !== "undefined") {
						document.addEventListener("visibilitychange", onVisibility);
					}
					kick();

					return () => {
						stopped = true;
						delete canvas.__xfvKick;
						if (rafId !== 0) window.cancelAnimationFrame(rafId);
						if (typeof document !== "undefined") {
							document.removeEventListener("visibilitychange", onVisibility);
						}
					};
				}, []);

				// 状态从 `off`（已停帧）切回活跃态时，唤醒 rAF 循环
				React.useEffect(() => {
					const canvas = canvasRef.current;
					if (canvas && typeof canvas.__xfvKick === "function") {
						canvas.__xfvKick();
					}
				}, [status]);

				return h("canvas", {
					ref: canvasRef,
					className: "xfv-tianxi-canvas",
					width: CANVAS_SIZE,
					height: CANVAS_SIZE,
					"aria-hidden": "true",
				});
			}

			__exports({ TianxiOrb });
		});

		__def("ui/dom.js", (__exports, __req) => {
			/**
			 * 极简元素构造助手。
			 *
			 * 本插件不引入 JSX 构建链（构建脚本保持零依赖纯字符串拼装），
			 * 统一用 `h(tag, props, ...children)`。组件是普通函数组件，
			 * 与 DSH 官方的槽插件契约一致。
			 */
			const React = require("react");

			/**
			 * 创建 React 元素。
			 * @param tag - 标签名或组件。
			 * @param props - 属性；`null` 表示无属性。
			 * @param children - 子节点（自动扁平化，剔除假值）。
			 */
			function h(tag, props, ...children) {
				const flat = [];
				const push = (value) => {
					if (value === null || value === undefined || typeof value === "boolean") return;
					if (Array.isArray(value)) {
						for (const item of value) push(item);
						return;
					}
					flat.push(value);
				};
				for (const child of children) push(child);

				const nextProps = props === null || props === undefined ? {} : { ...props };
				if (flat.length === 1) nextProps.children = flat[0];
				else if (flat.length > 1) nextProps.children = flat;
				return React.createElement(tag, nextProps);
			}

			/**
			 * 拼接类名。
			 * @param parts - 片段，假值被忽略。
			 */
			function cx(...parts) {
				return parts.filter(Boolean).join(" ");
			}

			/**
			 * 订阅外部 store 的 hook。
			 *
			 * `useSyncExternalStore` 在 React 18 才有；这里做一次能力降级，
			 * 避免在旧版 React 上直接抛 "not a function"。降级版的退化是
			 * "可能撕裂渲染"，对浮层这种低频更新可以接受。
			 *
			 * @param subscribe - `(cb) => unsubscribe`。
			 * @param getSnapshot - 取当前快照。
			 */
			function useStore(subscribe, getSnapshot) {
				if (typeof React.useSyncExternalStore === "function") {
					return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
				}
				const [value, setValue] = React.useState(getSnapshot());
				React.useEffect(() => {
					const unsubscribe = subscribe(() => setValue(getSnapshot()));
					setValue(getSnapshot());
					return unsubscribe;
				}, [subscribe, getSnapshot]);
				return value;
			}

			__exports({ h, cx, useStore });
		});

		__def("ui/drag.js", (__exports, __req) => {
			/**
			 * 浮层拖拽：几何收敛 + 位置持久化（V1.6，纯函数 + 薄 DOM 壳）。
			 *
			 * ## 为什么要拆出纯函数
			 *
			 * 拖拽里最容易错的是边界收敛的符号（右边界减宽度、下边界减高度），
			 * 在浏览器里靠肉眼查极难定位。几何计算抽成 `clampPosition`，用数值单测
			 * 钉住四个角与窗口缩放后回收的场景。DOM 部分只负责把指针事件翻译成坐标。
			 *
			 * ## 为什么位置要持久化
			 *
			 * 用户把音球/专家拖到顺手的地方后刷新页面，位置必须还在 —— 否则每次
			 * 开机都要重拖一遍。存 localStorage，key 按角色区分；存储不可用时
			 * （隐私模式、配额满）静默退化成"本次会话有效"，不抛错、不影响拖拽。
			 */

			/** localStorage 的 key 前缀（与播报账本 `xfv:v1:` 同族，便于统一管理）。 */
			const STORAGE_PREFIX = "xfv:v1:pos:";

			/**
			 * 把期望位置收敛进视口（纯函数，可单测）。
			 *
			 * @param desired - 期望的 `{x, y}`（相对视口左上，元素左上角坐标）。
			 * @param size - 元素尺寸 `{w, h}`。
			 * @param viewport - 视口尺寸 `{w, h}`。
			 * @param margin - 四周留白，默认 8px。
			 * @returns 收敛后的 `{x, y}`（整数）。
			 */
			function clampPosition(desired, size, viewport, margin = 8) {
				const w = Math.max(0, Number(size?.w) || 0);
				const h = Math.max(0, Number(size?.h) || 0);
				const vw = Math.max(1, Number(viewport?.w) || 1);
				const vh = Math.max(1, Number(viewport?.h) || 1);
				const m = Math.max(0, Number(margin) || 0);

				// 元素比视口还大时，允许负坐标（否则左上角会被死钉在 margin），
				// 但至少保证露出 margin 那么宽的一角，不至于整个拖没。
				const maxX = Math.max(m - w, vw - w - m);
				const maxY = Math.max(m - h, vh - h - m);
				const x = Math.min(Math.max(Number(desired?.x) || 0, m), maxX);
				const y = Math.min(Math.max(Number(desired?.y) || 0, m), maxY);
				return { x: Math.round(x), y: Math.round(y) };
			}

			/**
			 * 从指针事件里算新的左上角坐标（纯函数，可单测）。
			 *
			 * @param origin - 按下时的元素左上角 `{x, y}`。
			 * @param start - 按下时的指针位置 `{x, y}`。
			 * @param current - 当前指针位置 `{x, y}`。
			 * @returns 期望的新左上角坐标。
			 */
			function positionFromPointer(origin, start, current) {
				return {
					x: (Number(origin?.x) || 0) + (Number(current?.x) || 0) - (Number(start?.x) || 0),
					y: (Number(origin?.y) || 0) + (Number(current?.y) || 0) - (Number(start?.y) || 0),
				};
			}

			/**
			 * 是否构成"拖拽"（而不是点击）：移动超过阈值才算。
			 *
			 * @param start - 按下位置。
			 * @param current - 当前位置。
			 * @param threshold - 阈值像素，默认 5。
			 * @returns 超过阈值返回 true。
			 */
			function isDragGesture(start, current, threshold = 5) {
				const dx = Math.abs((Number(current?.x) || 0) - (Number(start?.x) || 0));
				const dy = Math.abs((Number(current?.y) || 0) - (Number(start?.y) || 0));
				return dx > threshold || dy > threshold;
			}

			/** 取存储对象；不可用时返回 null（调用方据此退化为内存模式）。 */
			function storageOrNull() {
				try {
					if (typeof localStorage === "undefined" || localStorage === null) return null;
					return localStorage;
				} catch {
					return null;
				}
			}

			/**
			 * 读持久位置。
			 * @param key - 角色 key（如 `orb` / `worker-bioinfo`）。
			 * @returns `{x,y}`；无记录或格式坏时返回 null。
			 */
			function readPosition(key) {
				const storage = storageOrNull();
				if (storage === null || typeof key !== "string" || key === "") return null;
				try {
					const raw = storage.getItem(`${STORAGE_PREFIX}${key}`);
					if (raw === null) return null;
					const parsed = JSON.parse(raw);
					const x = Number(parsed?.x);
					const y = Number(parsed?.y);
					if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
					return { x, y };
				} catch {
					return null;
				}
			}

			/**
			 * 写持久位置（失败静默，绝不因存储问题打断拖拽）。
			 * @param key - 角色 key。
			 * @param pos - `{x,y}`。
			 */
			function writePosition(key, pos) {
				const storage = storageOrNull();
				if (storage === null || typeof key !== "string" || key === "") return false;
				try {
					storage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify({ x: pos.x, y: pos.y }));
					return true;
				} catch {
					return false;
				}
			}

			/**
			 * 把位置写成可直接塞进 `style` 的对象（React 的 style prop 形状）。
			 *
			 * ⚠️ **必须显式 `position: fixed`**：`.xfv-orb` 的 CSS 默认 `position: relative`，
			 * 而这里存的 `pos` 是**视口绝对坐标**（由 `positionFromPointer` 用
			 * `getBoundingClientRect()` + `clientX/Y` 算出、并经 `clampPosition` 按视口收敛）。
			 * relative 下 `left/top` 是"相对自身原位的偏移"，把这些绝对坐标塞进去会让球
			 * 在原位基础上再叠加一次 —— 拖到视口中央，球却飞到视口外（实测原位 (746,524)
			 * 设 left:280 top:280 → 落在 (1026,804)，视口只有 974×600）。表现就是"拖一下
			 * 球就没了"，刷新后位置从 localStorage 恢复仍飞出屏幕，且看不到就没法拖回来。
			 * fixed 让 `left/top` 相对视口，与坐标语义一致。
			 *
			 * @param pos - 视口绝对坐标 `{x,y}`（应已经过 `clampPosition`）。
			 */
			function positionStyle(pos) {
				return {
					position: "fixed",
					left: `${pos.x}px`,
					top: `${pos.y}px`,
					right: "auto",
					bottom: "auto",
					transform: "none",
				};
			}

			__exports({ clampPosition, positionFromPointer, isDragGesture, readPosition, writePosition, positionStyle });
		});

		__def("ui/expert-visual.js", (__exports, __req) => {
			/**
			 * 桌宠显隐/排布的纯决策层（V1.9，零依赖，可单测）。
			 *
			 * ## 为什么单独抽一层
			 *
			 * V1.6–V1.8 的桌宠是"全员常驻竖排 + 整组一个收起按钮"，显隐状态只有一个
			 * `collapsed` 布尔值。V1.9 改成三件事后，规则一下子变复杂：
			 *   1. 空闲专家的桌宠**完全隐藏**，只在它 busy 时才冒出来；
			 *   2. 每一位专家**各自**可最小化，互不影响（不再是整组开关）；
			 *   3. 排列位置按 id 各自独立（拖拽/最小化状态分别持久化）。
			 *
			 * 这些判断如果散在 React 组件里，单测够不着、真机又难复现（要真的派单
			 * 才能看到 busy）。所以把"该不该显示、显示成什么形态、默认排在哪"抽成
			 * 纯函数，用数值单测钉死，组件只负责把结果渲染出来。
			 */

			/**
			 * 桌宠尺寸（与 styles.js 的 .xfv-expert-figure / .xfv-expert 对齐，含名字行）。
			 *
			 * 需求②：用户要求形象"增大一倍"，故由 64×82 提到 128×152。
			 *   128 = 64 × 2（形象本体）；
			 *   152 = 128 + 名字行（font-size 14 × line-height 1.3 ≈ 18.2）+ margin-top 3 ≈ 149，
			 *         取 152 留 3px 容差，避免把名字行算到卡片外。
			 *
			 * ⚠️ 改这里必须同步 styles.js 的 `.xfv-expert` / `.xfv-expert-figure` 宽度与高度，
			 * 以及 `.xfv-expert-initial` 字号 —— 三处不一致会让拖拽边界收敛用错尺寸
			 * （元素比视口大时的 clampPosition 分支会算歪），单测 `visuals.test.mjs` 钉着这个值。
			 */
			const EXPERT_SIZE = Object.freeze({ w: 128, h: 152 });

			/**
			 * 左侧竖排的默认起点与间距（未拖拽过的桌宠按此错开，避免叠在一起）。
			 *
			 * gap 必须 ≥ EXPERT_SIZE.h，否则两张桌宠会互相压住。原 90（对应 82 高）
			 * 留 8px 余量；尺寸翻倍后取 164（152 + 12），保持同样的观感间距。
			 */
			const DEFAULT_LAYOUT = Object.freeze({ left: 18, top: 96, gap: 164 });

			/**
			 * 某张桌宠此刻是否该显示。
			 *
			 * 规则：只有在岗（busy）且未被单独最小化的专家才冒出来；空闲专家完全隐藏。
			 *
			 * @param worker - 工作态行 `{busy, ...}`（来自 /activities）。
			 * @param minimizedIds - 被单独最小化的专家 id 集合（Set 或数组）。
			 * @returns true = 渲染桌宠。
			 */
			function isExpertVisible(worker, minimizedIds) {
				if (worker === null || typeof worker !== "object") return false;
				if (worker.busy !== true) return false;
				const set = minimizedIds instanceof Set
					? minimizedIds
					: new Set(Array.isArray(minimizedIds) ? minimizedIds : []);
				return !set.has(worker.id);
			}

			/**
			 * 依据当前在岗桌宠，算出一张桌宠的默认停靠位置（纯函数）。
			 *
			 * 只按"在岗名单里的序号"错开，不按全体专家索引 —— 这样同时只有 1 位忙时，
			 * 它出现在最上面而不是屏幕中间；多人忙时依次往下排。已被用户拖过（有持久
			 * 位置）的桌宠不会用这个值。
			 *
			 * @param order - 该桌宠在**当前可见名单**里的序号（0 起）。
			 * @param layout - 布局常量 `{left, top, gap}`，可注入以便测试。
			 * @returns `{x, y}` 视口坐标（未做视口收敛，交给 clampPosition）。
			 */
			function defaultExpertPosition(order, layout = DEFAULT_LAYOUT) {
				const i = Math.max(0, Number(order) || 0);
				return {
					x: Number(layout?.left) || 0,
					y: (Number(layout?.top) || 0) + i * (Number(layout?.gap) || 0),
				};
			}

			/**
			 * 计算当前应渲染的桌宠名单（在岗且未最小化），并给每张分配默认序号。
			 *
			 * @param workers - 工作态行数组。
			 * @param minimizedIds - 被单独最小化的 id 集合。
			 * @returns `[{worker, order}]`。
			 */
			function visibleExperts(workers, minimizedIds) {
				const list = Array.isArray(workers) ? workers : [];
				return list
					.filter((worker) => isExpertVisible(worker, minimizedIds))
					.map((worker, order) => ({ worker, order }));
			}

			/**
			 * 切换单个专家的最小化状态，返回新的 id 数组（不可变更新）。
			 *
			 * @param minimizedIds - 当前最小化 id 数组。
			 * @param id - 要切换的专家 id。
			 * @returns 新数组（原数组不变）。
			 */
			function toggleMinimized(minimizedIds, id) {
				const list = Array.isArray(minimizedIds) ? minimizedIds : [];
				if (typeof id !== "string" || id === "") return list.slice();
				return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
			}

			__exports({ EXPERT_SIZE, DEFAULT_LAYOUT, isExpertVisible, defaultExpertPosition, visibleExperts, toggleMinimized });
		});

		__def("ui/fallback-mount.js", (__exports, __req) => {
			/**
			 * 兜底挂载：槽注册失败时，直接把语音球挂到 `<body>` 上。
			 *
			 * ## 为什么需要这条退路
			 *
			 * 官方浮层槽 `shell.overlay` 由布局插件声明。如果某个 profile 用了自定义
			 * 整壳（接管 root 但没声明 `shell.overlay`），`slots.inject` 会一直等不到
			 * 声明 —— **不报错，也不渲染**，表现就是"装了插件但界面上什么都没有"。
			 * 这类静默失败对用户最不友好：没有任何线索指向"槽没声明"。
			 *
			 * 所以注册失败/超时后主动退一步：把组件挂到一个 fixed 定位的宿主节点上。
			 * 视觉效果与走槽几乎一致（我们的样式本来就是 `position: fixed`），
			 * 只是脱离了官方的层级管理。
			 *
			 * ## 为什么用超时而不是只靠 try/catch
			 *
			 * `slots.inject` 的行为是"等声明出现再执行回调"，不抛错。因此要靠一个
			 * 超时来判断"等了这么久还没声明，估计不会声明了"。
			 */
			const React = require("react");

			/** 兜底宿主节点的 id。 */
			const HOST_ID = "xfv-fallback-host";

			/** 判定"槽大概不会出现了"的等待时长。 */
			const FALLBACK_DELAY_MS = 2500;

			/**
			 * 把组件挂到 body 上。
			 *
			 * @param component - React 组件。
			 * @returns 卸载函数；环境不具备 DOM 时返回 `null`。
			 */
			function mountToBody(component, hostId = HOST_ID) {
				if (typeof document === "undefined" || document.body === null) return null;
				if (document.getElementById(hostId) !== null) return null;

				const host = document.createElement("div");
				host.id = hostId;
				// 宿主本身不参与布局：子组件自己 fixed 定位。
				host.style.position = "fixed";
				host.style.inset = "0";
				host.style.pointerEvents = "none";
				host.style.zIndex = "2147483000";
				document.body.appendChild(host);

				// react-dom 的两种入口：18+ 用 react-dom/client，17 及以下用 render。
				let root = null;
				try {
					// eslint-disable-next-line global-require
					const client = require("react-dom/client");
					if (typeof client?.createRoot === "function") {
						root = client.createRoot(host);
						root.render(React.createElement(component, null));
						return () => {
							root.unmount();
							host.remove();
						};
					}
				} catch {
					// 没有 react-dom/client，继续试老入口。
				}

				try {
					// eslint-disable-next-line global-require
					const legacy = require("react-dom");
					const render = legacy?.render ?? legacy?.default?.render;
					if (typeof render === "function") {
						render(React.createElement(component, null), host);
						return () => {
							const unmount = legacy?.unmountComponentAtNode ?? legacy?.default?.unmountComponentAtNode;
							if (typeof unmount === "function") unmount(host);
							host.remove();
						};
					}
				} catch {
					// 两条路都不通。
				}

				host.remove();
				return null;
			}

			/**
			 * 等待一段时间后，如果槽还没注册成功就兜底挂载。
			 *
			 * @param component - React 组件。
			 * @param onFallback - 兜底发生时的回调（用于日志/提示）。
			 * @returns `{ cancel, settle }`：`settle()` 表示槽已成功注册，取消兜底。
			 */
			function scheduleFallback(component, onFallback) {
				return scheduleFallbackPair([component], onFallback);
			}

			/**
			 * V1.6：一次兜底挂载多个组件（语音球 + 专家桌宠）。
			 *
			 * 与单组件版共用同一套超时与 settle 语义；差别只是每个组件各拿一个
			 * 独立宿主节点（都 fixed 定位、互不遮挡），卸载时一并收掉。之所以不让
			 * 它们共用一个 body 宿主：`mountToBody` 用固定 id 且只允许一个实例，
			 * 两个组件塞同一个 React 根会互相覆盖状态。
			 *
			 * @param components - React 组件数组。
			 * @param onFallback - 兜底发生时的回调。
			 * @returns `{ cancel, settle }`。
			 */
			function scheduleFallbackPair(components, onFallback) {
				const list = Array.isArray(components) ? components : [];
				const timer = setTimeout(() => {
					const disposers = list
					.map((component, index) => mountToBody(component, index === 0 ? HOST_ID : `${HOST_ID}-${index}`))
					.filter((fn) => typeof fn === "function");
					if (disposers.length > 0) onFallback?.();
					activeDisposers = disposers;
				}, FALLBACK_DELAY_MS);

				let activeDisposers = [];
				return {
					settle() {
						clearTimeout(timer);
					},
					cancel() {
						clearTimeout(timer);
						for (const dispose of activeDisposers) {
							try {
								dispose();
							} catch {
								// 已卸载。
							}
						}
						activeDisposers = [];
					},
				};
			}

			__exports({ mountToBody, scheduleFallback, scheduleFallbackPair });
		});

		__def("ui/styles.js", (__exports, __req) => {
			/**
			 * 浮层样式（注入 `<style>`，不依赖任何外部 CSS）。
			 *
			 * ## 为什么要自己写一套而不是套 DSH 的令牌
			 *
			 * 语音球挂在 `shell.overlay` 上，需要**悬浮在整个应用之上**：层级、阴影、
			 * 毛玻璃、动画都得自己控。官方 `--dsw-alias-*` 令牌是给文档型界面用的，
			 * 拿来做浮层会出现"浅色主题下球体透明到看不见"这类问题。
			 *
			 * 只借用一个东西：`--xfv-accent` 由配置传入，其余全部自带，
			 * 并跟随 `prefers-color-scheme` 切换深浅 —— 浮层不跟随页面主题，
			 * 是因为浮层是"画外"的，跟着系统走更稳定。
			 */

			/** 样式表 id（重复注入时先删旧的，避免 HMR 叠出多份）。 */
			const STYLE_ID = "xfv-style";

			/**
			 * 生成样式文本。
			 * @param accent - 强调色（六位十六进制）。
			 * @returns CSS 文本。
			 */
			function css(accent) {
				return `
			.xfv-root {
				--xfv-accent: ${accent};
				--xfv-ink: #171a21;
				--xfv-sub: #5b6472;
				--xfv-surface: rgba(255, 255, 255, 0.94);
				--xfv-border: rgba(16, 24, 40, 0.10);
				--xfv-shadow: 0 10px 30px rgba(16, 24, 40, 0.16), 0 2px 6px rgba(16, 24, 40, 0.08);
				position: fixed;
				/* 贴底放，但横向让出右下角：那一带被「🧠 Memory」胶囊（约 135px 宽）和
				   输入卡的发送按钮占着 —— 22px 时球被胶囊盖住，84px 时球压住发送键。
				   右移 170px 后正好落在卡片下方的空白条里，三者互不遮挡。 */
				bottom: 18px;
				right: 170px;
				z-index: 2147483000;
				display: flex;
				flex-direction: column;
				align-items: flex-end;
				gap: 10px;
				font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
				color: var(--xfv-ink);
				pointer-events: none;
			}
			.xfv-root[data-position="bottom-left"] { left: 22px; right: auto; align-items: flex-start; }
			.xfv-root[data-position="bottom-center"] { left: 50%; right: auto; transform: translateX(-50%); align-items: center; }

			@media (prefers-color-scheme: dark) {
				.xfv-root {
					--xfv-ink: #eef1f6;
					--xfv-sub: #a4adbb;
					--xfv-surface: rgba(28, 32, 40, 0.94);
					--xfv-border: rgba(255, 255, 255, 0.12);
					--xfv-shadow: 0 12px 34px rgba(0, 0, 0, 0.5), 0 2px 8px rgba(0, 0, 0, 0.4);
				}
			}

			/* ── 语音球（天禧风格动态流体悬浮球，纯动态表达状态，不用颜色区分状态） ── */
			.xfv-orb {
				pointer-events: auto;
				position: relative;
				width: 68px;
				height: 68px;
				border-radius: 50%;
				border: none;
				background: transparent;
				box-shadow: none;
				overflow: visible;
				display: grid;
				place-items: center;
				cursor: pointer;
				transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), filter 180ms ease;
				-webkit-user-select: none;
				user-select: none;
				padding: 0;
				color: inherit;
			}
			.xfv-orb:hover { transform: translateY(-2px) scale(1.06); }
			.xfv-orb:active { transform: scale(0.95); }
			.xfv-orb:focus-visible { outline: 2px solid var(--xfv-accent); outline-offset: 4px; }

			.xfv-tianxi-canvas {
				position: absolute;
				left: 50%;
				top: 50%;
				width: 96px;
				height: 96px;
				transform: translate(-50%, -50%);
				pointer-events: none;
				user-select: none;
				filter: drop-shadow(0 6px 16px rgba(14, 52, 184, 0.36));
			}
			.xfv-orb:hover .xfv-tianxi-canvas {
				filter: drop-shadow(0 8px 20px rgba(24, 76, 232, 0.48));
			}

			/* ── 字幕气泡 ────────────────────────────────────────────────────── */
			.xfv-bubble {
				pointer-events: none;
				max-width: 340px;
				padding: 8px 12px;
				border-radius: 12px;
				background: var(--xfv-surface);
				border: 1px solid var(--xfv-border);
				box-shadow: 0 6px 18px rgba(16, 24, 40, 0.12);
				font-size: 13px;
				line-height: 1.5;
				color: var(--xfv-ink);
				white-space: pre-wrap;
				word-break: break-word;
				animation: xfv-fade 140ms ease-out;
			}
			.xfv-bubble[data-kind="warn"] { border-color: #f79009; }
			.xfv-bubble[data-kind="error"] { border-color: #f04438; }
			.xfv-bubble .xfv-tag {
				display: inline-block;
				font-size: 11px;
				color: var(--xfv-sub);
				margin-right: 6px;
			}

			@keyframes xfv-fade { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }

			/* ── 设置面板 ────────────────────────────────────────────────────── */
			/*
			 * 需求①：面板内容会随版本增长（识别方式、会话列表、互动流…），而
			 * .xfv-root 是"贴底 flex 列、面板排在音球上方"。面板一高，它的**顶部**
			 * 就顶出视口，标题栏与关闭按钮被切掉 —— 用户点不到 × 。
			 *
			 * 三道闸一起上，缺一不可：
			 *   1. max-height 用 dvh 且留出音球 + 边距的余量 —— 视觉上永不超屏；
			 *   2. overflow-y: auto —— 超高时**面板内部**滚动，而不是往外溢；
			 *   3. 标题栏 sticky 吸顶 —— 滚动时关闭按钮恒定可见（治本的那道）。
			 *
			 * 用 dvh 而不是 vh：移动端/带地址栏时 vh 会算得比可视区高，
			 * 那样"贴着底边"的面板仍会被顶掉一截。
			 *
			 * ⚠️ 本文件整体是**一个模板字符串**（第 24 行的 return 反引号到文件末尾）。
			 * 注释与 CSS 里**绝不能出现反引号**：会提前闭合字符串，把后面的 CSS
			 * 属性名当成 JS 代码 → SyntaxError → 客户端模块 import 失败整站白屏。
			 * 需要引用属性名时用「」或直接裸写。（2026-11-26 真踩，见 tools/smoke-bundle.mjs）
			 */
			.xfv-panel {
				pointer-events: auto;
				width: 288px;
				max-height: calc(100dvh - 120px);
				overflow-y: auto;
				overscroll-behavior: contain;
				border-radius: 14px;
				background: var(--xfv-surface);
				border: 1px solid var(--xfv-border);
				box-shadow: var(--xfv-shadow);
				padding: 14px;
				font-size: 13px;
				line-height: 1.55;
			}
			.xfv-panel-head {
				position: sticky;
				top: -14px;
				z-index: 3;
				display: flex;
				align-items: center;
				justify-content: space-between;
				/* 负外边距把吸顶条拉满卡片宽度（抵消 .xfv-panel 的 padding），
				   再用等量 padding 把内容推回来 —— 否则滚动时下面的行会从两侧"漏"出来。 */
				margin: -14px -14px 10px;
				padding: 12px 14px 8px;
				background: var(--xfv-surface);
				border-bottom: 1px solid var(--xfv-border);
				border-radius: 14px 14px 0 0;
			}
			.xfv-title { font-weight: 600; font-size: 14px; }
			.xfv-close {
				border: 0;
				background: transparent;
				color: var(--xfv-sub);
				cursor: pointer;
				font-size: 16px;
				line-height: 1;
				padding: 4px;
				border-radius: 6px;
			}
			.xfv-close:hover { background: rgba(127, 127, 127, 0.12); }

			.xfv-row { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; }
			.xfv-row .k { color: var(--xfv-sub); }
			.xfv-row .v { text-align: right; word-break: break-all; }

			/* 识别方式 / 语言选择（V2.0）：紧凑一行，标签左、下拉右。 */
			.xfv-asr-section {
			\tpointer-events: auto;
			\tdisplay: flex;
			\tflex-direction: column;
			\tgap: 4px;
			\tpadding: 4px 0 6px;
			}
			.xfv-asr-row {
			\tdisplay: flex;
			\talign-items: center;
			\tjustify-content: space-between;
			\tgap: 10px;
			}
			.xfv-asr-label { color: var(--xfv-sub); white-space: nowrap; }
			.xfv-select {
			\tpointer-events: auto;
			\tflex: 1;
			\tmin-width: 0;
			\tmax-width: 170px;
			\tborder: 1px solid var(--xfv-border);
			\tbackground: var(--xfv-surface);
			\tcolor: var(--xfv-ink);
			\tborder-radius: 8px;
			\tpadding: 4px 6px;
			\tfont-size: 12px;
			\tcursor: pointer;
			\tfont-family: inherit;
			}
			.xfv-select:hover { border-color: var(--xfv-accent); }
			/* V2.4.2 休眠常听开关：checkbox 与一行说明文字共存，说明文字要能吃掉剩余宽度 */
				.xfv-check {
					pointer-events: auto;
					width: 15px;
					height: 15px;
					flex: 0 0 auto;
					accent-color: var(--xfv-accent);
					cursor: pointer;
				}
				.xfv-mini-btn {
					pointer-events: auto;
					flex: 0 0 auto;
					padding: 3px 10px;
					font-size: 11px;
					line-height: 1.4;
					color: var(--xfv-ink);
					background: var(--xfv-surface);
					border: 1px solid var(--xfv-border);
					border-radius: 999px;
					cursor: pointer;
				}
				.xfv-mini-btn:hover:not(:disabled) { border-color: var(--xfv-accent); color: var(--xfv-accent); }
				.xfv-mini-btn:disabled { opacity: 0.6; cursor: default; }
			.xfv-asr-hint { color: var(--xfv-sub); font-size: 11px; flex: 1; min-width: 0; text-align: right; }

			.xfv-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
			.xfv-btn {
				pointer-events: auto;
				border: 1px solid var(--xfv-border);
				background: transparent;
				color: var(--xfv-ink);
				border-radius: 8px;
				padding: 5px 10px;
				font-size: 12px;
				cursor: pointer;
				font-family: inherit;
			}
			.xfv-btn:hover { border-color: var(--xfv-accent); color: var(--xfv-accent); }
			.xfv-btn[data-primary="true"] {
				background: var(--xfv-accent);
				border-color: var(--xfv-accent);
				color: #fff;
			}
			.xfv-btn[data-primary="true"]:hover { filter: brightness(1.06); color: #fff; }

			.xfv-hint { margin-top: 10px; color: var(--xfv-sub); font-size: 11.5px; line-height: 1.5; }
			.xfv-kbd {
				font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
				font-size: 11px;
				border: 1px solid var(--xfv-border);
				border-radius: 4px;
				padding: 0 4px;
				background: rgba(127, 127, 127, 0.10);
			}

			.xfv-history { margin-top: 10px; border-top: 1px dashed var(--xfv-border); padding-top: 8px; }
			.xfv-history-item { color: var(--xfv-sub); font-size: 12px; margin-bottom: 4px; }
			.xfv-history-item b { color: var(--xfv-ink); font-weight: 600; }

			/* ── 会话切换（跨会话）─────────────────────────────────────────────── */
			.xfv-sessions {
				margin-top: 10px;
				border-top: 1px dashed var(--xfv-border);
				padding-top: 8px;
			}
			.xfv-sessions-head { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; }
			.xfv-sessions-head .k { color: var(--xfv-sub); }
			.xfv-sessions-head .v { text-align: right; word-break: break-all; font-weight: 600; }
			/* 非常驻模式下把"当前去向"标成强调色：这是最容易搞错的目标信息 */
			.xfv-sessions-head .v:not([data-mode="persistent"]) { color: var(--xfv-accent); }

			.xfv-session-list {
				max-height: 180px;
				overflow-y: auto;
				margin-top: 6px;
				display: flex;
				flex-direction: column;
				gap: 4px;
			}
			.xfv-session-item {
				pointer-events: auto;
				display: flex;
				flex-direction: column;
				align-items: flex-start;
				gap: 2px;
				text-align: left;
				width: 100%;
				border: 1px solid var(--xfv-border);
				background: transparent;
				color: var(--xfv-ink);
				border-radius: 8px;
				padding: 5px 8px;
				font-size: 12px;
				font-family: inherit;
				cursor: pointer;
			}
			.xfv-session-item:hover { border-color: var(--xfv-accent); }
			.xfv-session-item[data-current="true"] { border-color: var(--xfv-accent); background: rgba(47, 107, 255, 0.08); }
			.xfv-session-item .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
			.xfv-session-item .m { color: var(--xfv-sub); font-size: 11px; }

			/* ── V2.4 需求④：专家会话状态（逐个可改）────────────────────────── */
			/*
			 * 每个会话一行：左边是名字+状态标，右边三个小按钮（活跃/挂起/完结）。
			 * 用按钮而不是下拉：状态只有三档，点一下就切完，比"展开-选-收起"少两步。
			 * 当前状态那个按钮用 data-on="true" 高亮，一眼看出现在是什么状态。
			 */
			.xfv-expert-sessions {
				margin-top: 6px;
				display: flex;
				flex-direction: column;
				gap: 8px;
			}
			.xfv-expert-sessions-group { display: flex; flex-direction: column; gap: 4px; }
			.xfv-expert-sessions-group > .name {
				font-size: 11px;
				color: var(--xfv-sub);
				font-weight: 600;
				display: flex;
				justify-content: space-between;
				gap: 8px;
			}
			.xfv-session-row {
				display: flex;
				align-items: center;
				gap: 6px;
				border: 1px solid var(--xfv-border);
				border-radius: 8px;
				padding: 4px 6px;
			}
			.xfv-session-row[data-status="active"] { border-color: var(--xfv-accent); background: rgba(47, 107, 255, 0.07); }
			.xfv-session-row[data-status="finished"] { opacity: 0.62; }
			.xfv-session-row .label {
				flex: 1;
				min-width: 0;
				overflow: hidden;
				text-overflow: ellipsis;
				white-space: nowrap;
				font-size: 12px;
			}
			.xfv-session-row .st {
				flex: none;
				font-size: 10px;
				padding: 1px 5px;
				border-radius: 999px;
				border: 1px solid var(--xfv-border);
				color: var(--xfv-sub);
			}
			.xfv-session-row[data-status="active"] .st { color: var(--xfv-accent); border-color: var(--xfv-accent); }
			.xfv-session-row .picks { display: flex; flex: none; gap: 3px; }
			.xfv-session-row .picks button {
				pointer-events: auto;
				font-family: inherit;
				font-size: 10px;
				padding: 2px 5px;
				border-radius: 6px;
				border: 1px solid var(--xfv-border);
				background: transparent;
				color: var(--xfv-sub);
				cursor: pointer;
			}
			.xfv-session-row .picks button:hover { border-color: var(--xfv-accent); color: var(--xfv-accent); }
			.xfv-session-row .picks button[data-on="true"] {
				background: var(--xfv-accent);
				border-color: var(--xfv-accent);
				color: #fff;
				font-weight: 600;
			}
			.xfv-session-row .picks button[data-danger="true"]:hover { border-color: #d92d20; color: #d92d20; }

			/* ── 专家桌宠层（V1.9：透明底 + 空闲隐藏 + 单个控制）──────────── */
			/*
			 * V1.9 关键变化：
			 *   - 整层不再有容器定位 / 竖排 row / 整组收起按钮。每张桌宠都是独立 fixed
			 *     浮层，位置由 React 内联样式给出（拖拽过用持久位置，否则按可见序号错开）。
			 *   - layer 只是个空壳（无样式/无尺寸），保留 data-xfv="experts" 供探针查询。
			 *   - 桌宠本体透明底：素材 PNG 自带 alpha，figure 不再刷白卡片背景/边框/阴影，
			 *     改用 drop-shadow 勾边，深浅背景下都能看清形象。
			 */
			.xfv-experts {
				pointer-events: none;
				font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
				color: var(--xfv-ink, #171a21);
			}

			.xfv-expert {
				pointer-events: auto;
				/* position/left/top 由内联样式给出（fixed + 视口绝对坐标），见 drag.js。 */
				width: 128px;
				cursor: grab;
				touch-action: none; /* 触屏拖拽时不要滚页面 */
				user-select: none;
				-webkit-user-select: none;
				/* 入场：从左侧滑入 + 轻微弹跳，只播一次（元素每次忙时重新挂载）。 */
				animation: xfv-expert-enter 520ms cubic-bezier(0.22, 1.2, 0.36, 1) both;
			}
			.xfv-expert:active { cursor: grabbing; }
			@keyframes xfv-expert-enter {
				0%   { opacity: 0; transform: translateX(-26px) scale(0.7); }
				60%  { opacity: 1; transform: translateX(4px) scale(1.06); }
				100% { opacity: 1; transform: translateX(0) scale(1); }
			}

			/* 透明底：figure 本身无背景/边框，靠 drop-shadow 让形象与背景分离。
			   尺寸与 expert-visual.js 的 EXPERT_SIZE 必须同步（拖拽边界收敛读那个值）。 */
			.xfv-expert-figure {
				position: relative;
				width: 128px;
				height: 128px;
				overflow: visible;
				filter: drop-shadow(0 3px 6px rgba(16, 24, 40, 0.34));
				transition: filter 180ms ease;
			}
			.xfv-expert:hover .xfv-expert-figure { filter: drop-shadow(0 5px 10px rgba(16, 24, 40, 0.46)); }
			.xfv-expert[data-busy="true"] .xfv-expert-figure {
				animation: xfv-expert-work 1.6s ease-in-out infinite;
				filter: drop-shadow(0 3px 8px rgba(247, 144, 9, 0.5));
			}
			@keyframes xfv-expert-work {
				0%, 100% { transform: translateY(0) rotate(-1deg); }
				50%      { transform: translateY(-3px) rotate(1deg); }
			}
			.xfv-expert-img {
				width: 100%;
				height: 100%;
				object-fit: contain;
				display: block;
				pointer-events: none;
				user-select: none;
				-webkit-user-drag: none;
			}
			.xfv-expert-initial {
				display: grid;
				place-items: center;
				width: 100%;
				height: 100%;
				font-size: 52px;
				font-weight: 700;
				color: var(--xfv-accent, #2f6bff);
			}
			.xfv-expert-status {
				position: absolute;
				right: 4px;
				bottom: 4px;
				width: 20px;
				height: 20px;
				border-radius: 50%;
				border: 3px solid rgba(255, 255, 255, 0.9);
				background: #12b76a;
				box-shadow: 0 1px 3px rgba(16, 24, 40, 0.3);
			}
			.xfv-expert[data-busy="true"] .xfv-expert-status { background: #f79009; }
			.xfv-expert-name {
				text-align: center;
				font-size: 12px;
				font-weight: 600;
				line-height: 1.35;
				margin-top: 4px;
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
				color: var(--xfv-ink, #171a21);
				text-shadow: 0 1px 3px rgba(255, 255, 255, 0.95), 0 1px 2px rgba(255, 255, 255, 0.9);
			}

			/* 单个桌宠的最小化按钮：浮在形象右上角，逐 id 独立控制。 */
			.xfv-expert-min {
				position: absolute;
				z-index: 2;
				top: -6px;
				right: -6px;
				width: 28px;
				height: 28px;
				padding: 0;
				border-radius: 50%;
				border: 1px solid var(--xfv-border, rgba(16, 24, 40, 0.12));
				background: var(--xfv-surface, rgba(255, 255, 255, 0.94));
				box-shadow: 0 2px 6px rgba(16, 24, 40, 0.18);
				color: var(--xfv-sub, #5b6472);
				font-size: 15px;
				line-height: 1;
				cursor: pointer;
			}
			.xfv-expert-min:hover { border-color: var(--xfv-accent, #2f6bff); color: var(--xfv-accent, #2f6bff); }

			.xfv-expert-task {
				position: absolute;
				left: calc(100% + 10px);
				top: 0;
				width: 210px;
				padding: 8px 10px;
				border-radius: 10px;
				background: var(--xfv-surface, rgba(255, 255, 255, 0.96));
				border: 1px solid var(--xfv-border, rgba(16, 24, 40, 0.10));
				box-shadow: var(--xfv-shadow, 0 10px 30px rgba(16, 24, 40, 0.16));
				font-size: 12px;
				line-height: 1.5;
				color: var(--xfv-ink, #171a21);
				word-break: break-word;
				animation: xfv-fade 140ms ease-out;
			}
			.xfv-expert-task b { display: block; margin-bottom: 3px; color: #f79009; }

			@media (prefers-color-scheme: dark) {
				.xfv-expert-task { background: rgba(28, 32, 40, 0.94); }
				.xfv-expert-name { color: #a4adbb; text-shadow: 0 1px 3px rgba(0, 0, 0, 0.95), 0 1px 2px rgba(0, 0, 0, 0.8); }
			}

			/* 减少动效偏好：关掉所有动画，避免前庭不适 */
			@media (prefers-reduced-motion: reduce) {
				.xfv-bubble, .xfv-expert, .xfv-expert-figure { animation: none; }
				.xfv-orb, .xfv-tianxi-canvas, .xfv-expert-figure { transition: none; }
			}
			`;
			}

			/**
			 * 注入样式。
			 * @param accent - 强调色。
			 * @returns 卸载函数。
			 */
			function installStyles(accent) {
				if (typeof document === "undefined") return () => {};
				const existing = document.getElementById(STYLE_ID);
				if (existing !== null) existing.remove();
				const style = document.createElement("style");
				style.id = STYLE_ID;
				style.textContent = css(accent);
				document.head.appendChild(style);
				return () => {
					style.remove();
				};
			}

			__exports({ installStyles });
		});

		__def("ui/useDrag.js", (__exports, __req) => {
			/**
			 * 拖拽 hook（V1.6）：把 pointer 事件翻译成元素左上角坐标。
			 *
			 * ## 为什么不用 HTML5 draggable
			 *
			 * `draggable` 在触屏上不一致、拖影难看、且和"单击唤醒/长按设置"冲突。
			 * Pointer Events + `setPointerCapture` 是跨鼠标/触屏/笔的统一通道：
			 * 一旦按住就捕获指针，手指移出元素也不会丢事件。
			 *
			 * ## 和原有交互的关系
			 *
			 * 语音球本来就有「单击唤醒、长按设置」。拖拽不能误触发它们：
			 *   - 只有移动超过 `isDragGesture` 阈值才进入拖拽态；
			 *   - 一旦判定为拖拽，松开时通过 `onDragEnd` 的 `moved=true` 告诉调用方
			 *     抑制这次点击（调用方在 pointerup 处理里检查 `wasDrag()`）。
			 */
			const React = require("react");
			const { clampPosition, isDragGesture, positionFromPointer, readPosition, writePosition } = __req("ui/drag.js");

			/** 默认拖动阈值。 */
			const DRAG_THRESHOLD = 5;

			/**
			 * @param options.storageKey - 位置持久化 key；空串表示不持久化。
			 * @param options.getSize - 返回元素尺寸 `{w,h}` 的函数（拖拽时取实时值）。
			 * @param options.onDragStart - 开始拖拽时回调（可选，用于切 drag 姿态）。
			 * @param options.onDragEnd - 结束回调 `(moved, pos)`。
			 * @returns `{ position, bind, wasDrag, reset }`。
			 */
			function useDrag(options = {}) {
				const storageKey = typeof options.storageKey === "string" ? options.storageKey : "";
				const getSize = typeof options.getSize === "function" ? options.getSize : () => ({ w: 72, h: 72 });

				const [position, setPosition] = React.useState(() => {
					const saved = storageKey === "" ? null : readPosition(storageKey);
					if (saved === null) return null; // 没拖过，交给 CSS 默认定位
					// 保存时的窗口可能比现在大（换显示器 / 改缩放 / 缩小窗口）。恢复时
					// 必须按**当前视口**重新收敛，否则旧坐标会把球定位到屏幕外 —— 与
					// "看不到就没法拖回来"形成死循环。getSize 在这里可能取不到 DOM（初始化
					// 首帧），用传入的尺寸兜底即可，clampPosition 对尺寸是容错的。
					return clampPosition(saved, getSize(), { w: window.innerWidth, h: window.innerHeight });
				});

				const dragRef = React.useRef(null);
				const movedRef = React.useRef(false);
				const positionRef = React.useRef(position);
				positionRef.current = position;

				/** 本次 pointerup 是否属于拖拽（供单击处理判定，读完即清零）。 */
				const wasDrag = React.useCallback(() => {
					const moved = movedRef.current;
					movedRef.current = false;
					return moved;
				}, []);

				const onPointerDown = React.useCallback((event) => {
					// 只接管主键（鼠标左键 / 触摸 / 笔）；右键留给"设置"菜单。
					if (event.button !== undefined && event.button !== 0) return;
					const el = event.currentTarget;
					const rect = el.getBoundingClientRect();
					const current = positionRef.current ?? { x: rect.left, y: rect.top };
					dragRef.current = {
						pointerId: event.pointerId,
						start: { x: event.clientX, y: event.clientY },
						origin: { x: current.x, y: current.y },
						el,
					};
					movedRef.current = false;
					try {
						el.setPointerCapture?.(event.pointerId);
					} catch {
						// 某些环境不支持捕获，拖拽仍可用（只是移出元素会丢事件）。
					}
				}, []);

				const onPointerMove = React.useCallback((event) => {
					const drag = dragRef.current;
					if (drag === null || drag.pointerId !== event.pointerId) return;
					const point = { x: event.clientX, y: event.clientY };
					if (!movedRef.current && !isDragGesture(drag.start, point, DRAG_THRESHOLD)) return;
					if (!movedRef.current) {
						movedRef.current = true;
						options.onDragStart?.();
					}
					const desired = positionFromPointer(drag.origin, drag.start, point);
					const size = getSize();
					const next = clampPosition(desired, size, { w: window.innerWidth, h: window.innerHeight });
					positionRef.current = next;
					setPosition(next);
				}, [getSize, options]);

				const onPointerUp = React.useCallback((event) => {
					const drag = dragRef.current;
					if (drag === null || drag.pointerId !== event.pointerId) return;
					try {
						drag.el.releasePointerCapture?.(event.pointerId);
					} catch {
						// 已自动释放。
					}
					dragRef.current = null;
					if (movedRef.current) {
						if (storageKey !== "") writePosition(storageKey, positionRef.current);
						options.onDragEnd?.(true, positionRef.current);
					} else {
						options.onDragEnd?.(false, positionRef.current);
					}
				}, [storageKey, options]);

				const bind = React.useMemo(() => ({
					onPointerDown,
					onPointerMove,
					onPointerUp,
					onPointerCancel: onPointerUp,
				}), [onPointerDown, onPointerMove, onPointerUp]);

				// 窗口缩小时把已经拖过的位置重新收敛回视口。否则用户在大窗口拖好球，
				// 缩小窗口后球留在原地（此刻已是视口外）就再也找不回来。只在有显式位置
				// 时才处理（null = 交给 CSS 默认定位，它自己会跟着视口走）。
				React.useEffect(() => {
					if (storageKey === "") return undefined;
					const onResize = () => {
						const cur = positionRef.current;
						if (cur === null) return;
						const next = clampPosition(cur, getSize(), { w: window.innerWidth, h: window.innerHeight });
						if (next.x === cur.x && next.y === cur.y) return;
						positionRef.current = next;
						setPosition(next);
						writePosition(storageKey, next);
					};
					window.addEventListener("resize", onResize);
					return () => window.removeEventListener("resize", onResize);
				}, [storageKey, getSize]);

				/** 清除持久位置并回到 CSS 默认定位（设置面板的"位置重置"用）。 */
				const reset = React.useCallback(() => {
					if (storageKey !== "") {
						try {
							localStorage.removeItem(`xfv:v1:pos:${storageKey}`);
						} catch {
							// 存储不可用，只重置内存。
						}
					}
					positionRef.current = null;
					setPosition(null);
				}, [storageKey]);

				return { position, bind, wasDrag, reset };
			}

			__exports({ useDrag });
		});

		__def("index.js", (__exports, __req) => {
			/**
			 * 客户端入口：装配语音球。
			 *
			 * ## 装配顺序（有依赖，不可调换）
			 *
			 *   1. 读宿主下发的配置（同步，首帧即就位）；
			 *   2. 注入样式（先于组件渲染，避免首帧无样式闪动）；
			 *   3. 构造控制器（此时还不会碰麦克风）；
			 *   4. 挂到官方 `shell.overlay` 槽；
			 *   5. 绑定全局快捷键；
			 *   6. 注册卸载清理。
			 *
			 * **第 3 步刻意不自动申请麦克风**：浏览器要求"用户手势之后"才能拿到
			 * 麦克风与音频输出许可。自动申请会被静默拒绝，表现为"提示音不响、
			 * 喊了没反应"，反而更难排查。所以启用动作交给用户的一次点击
			 * （语音球 / 快捷键 / 面板按钮）。
			 *
			 * ## 为什么用 `slots.inject` 而不是裸 `register`
			 *
			 * `shell.overlay` 由 `ui-layout`（或接管的整壳插件）在自己的 root
			 * children 里声明，其声明时机可能早于或晚于本插件。`inject` 是惰性等待，
			 * 顺序无关；裸 `register` 在声明未到时直接抛 "slot is not declared"。
			 * 同时 `inject` 也保证插件卸载时把注册一起收掉。
			 */
			const { readConfig, log, warn } = __req("core/runtime.js");
			const { VoiceController } = __req("core/controller.js");
			const { setController, clearController } = __req("core/instance.js");
			const { unlockAudio } = __req("core/chime.js");
			const { VoiceOrb } = __req("ui/Orb.js");
			const { ExpertTeam } = __req("ui/Experts.js");
			const { installStyles } = __req("ui/styles.js");
			const { scheduleFallbackPair } = __req("ui/fallback-mount.js");

			/** 需要 `slots` 服务（槽注册的唯一入口）。 */
			const inject = ["slots"];

			/** 全局快捷键：Alt + Shift + V。 */
			const HOTKEY = { alt: true, shift: true, code: "KeyV" };

			/**
			 * 插件主体。
			 *
			 * ## 为什么整体套 try/catch
			 *
			 * 客户端 bundle 的 `apply` 一旦抛出，DSH 的前端启动器会把本插件标记为
			 * `failed`，并**直接中断整个 web boot** —— 用户看到的是"Failed to load
			 * plugins"的空白页，而不是"语音球没出来"。一个可选功能不该有这种杀伤力，
			 * 所以装配异常一律就地吞掉并落一条带堆栈的 console.error：
			 * 丢的是语音球，不是整个界面。
			 *
			 * @param ctx - 客户端 Cordis 上下文。
			 */
			function apply(ctx) {
				try {
					mount(ctx);
				} catch (error) {
					reportInstallFailure(error);
				}
			}

			/**
			 * 装配失败时的兜底：只报错，不抛。
			 * @param error - 捕获到的异常。
			 */
			function reportInstallFailure(error) {
				const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
				console.error("[壹号] 装配失败，语音球未挂载：", detail);
			}

			/**
			 * 真正的装配逻辑（异常由 `apply` 统一兜住）。
			 * @param ctx - 客户端 Cordis 上下文。
			 */
			function mount(ctx) {
				const { config, fromHost } = readConfig();
				const disposeStyles = installStyles(config.ui.accent);

				const controller = new VoiceController({ ctx, config, fromHost });
				setController(controller);

				// 1) 注册到官方浮层槽。
				//
				//    `shell.overlay` 是 **list 槽**：同一个位置可以叠多个浮层，
				//    所以 `register` 必须带 `id`（唯一键，否则重复挂载会互相覆盖），
				//    `order` 决定同优先级下的叠放顺序（小的先渲染）。少写 `id`
				//    会直接抛 "list slot ... requires options.id"，把整个 web boot 带崩。
				//
				//    同时挂一个 2.5s 的兜底：如果当前 profile 用的是自定义整壳、
				//    没有声明 `shell.overlay`，`slots.inject` 会**永远静默等待**
				//    （不抛错、不渲染）。超时后直接把语音球挂到 body 上，
				//    把"装了但界面上没有"变成"看起来正常"。
				// V1.6：兜底时语音球与专家桌宠一起挂（两者都是 fixed 定位，互不干扰）。
				const fallback = scheduleFallbackPair([VoiceOrb, ExpertTeam], () =>
					warn("没有等到 shell.overlay 槽（可能是自定义整壳未声明），已兜底挂载到页面。"),
				);
				ctx.effect(
					() =>
						ctx.slots.inject("shell.overlay", () => {
							fallback.settle();
							return ctx.slots.register({ name: "shell.overlay", id: "voice-assistant", order: 60 }, VoiceOrb);
						}),
					"voice-assistant: 语音球浮层",
				);

				// 1b) V1.6 专家桌宠层。与语音球并列的另一个浮层条目，独立 id。
				//     它自己会轮询 /activities，端点不可用时整层静默隐藏，
				//     所以这里不需要额外的降级/告警逻辑。
				ctx.effect(
					() =>
						ctx.slots.inject("shell.overlay", () =>
							ctx.slots.register({ name: "shell.overlay", id: "voice-assistant-experts", order: 55 }, ExpertTeam),
						),
					"voice-assistant: 专家桌宠浮层",
				);

				// 2) 全局快捷键。
				//
				//    不用官方 `shortcuts` 服务，是为了让本插件在未加载该服务的
				//    精简 profile 里也能用；代价是不进 "快捷键" 设置页，因此
				//    在面板与 README 里都写明。
				const onKeyDown = (event) => {
					if (event.repeat) return;
					if (event.altKey !== HOTKEY.alt || event.shiftKey !== HOTKEY.shift) return;
					if (event.code !== HOTKEY.code) return;
					// 有输入焦点时也让快捷键生效：唤醒是"我要说话"，不会误伤打字
					// （Alt+Shift 组合本身不产生字符）。
					event.preventDefault();
					unlockAudio();
					const status = controller.getSnapshot().status;
					if (status === "off") controller.start();
					else if (status === "sleeping" || status === "standby") controller.wake();
					else controller.sleep();
				};
				if (typeof window !== "undefined") window.addEventListener("keydown", onKeyDown);

				ctx.effect(
					() => () => {
						if (typeof window !== "undefined") window.removeEventListener("keydown", onKeyDown);
						fallback.cancel();
						if (typeof document !== "undefined") {
							document.querySelectorAll('[id^="xfv-fallback-host"]').forEach((node) => node.remove());
						}
						controller.dispose();
						clearController();
						disposeStyles();
					},
					"voice-assistant: 资源清理",
				);

				if (!fromHost) {
					warn("没有拿到宿主配置，已退回内置默认值（润色与上游语音不可用）。");
				}
				log(
					`已装配（唤醒词「${config.wake.word}」，识别 ${controller.getSnapshot().engine}，休眠 ${Math.round(config.sleep.idleTimeoutMs / 1000)}s）`,
				);
			}

			__exports({ inject, apply });
		});

		const __entry = __req("index.js");
		exports.apply = __entry.apply;
		if (__entry.inject !== undefined) exports.inject = __entry.inject;
		if (__entry.name !== undefined) exports.name = __entry.name;
		return module.exports;
	}
});
