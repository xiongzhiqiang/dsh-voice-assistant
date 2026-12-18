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
import { UTTERANCE_SETTLE_MS } from "../constants.js";
import { audioToPcm16Wav } from "../audio/wav.js";
import { transcribe, warn } from "../runtime.js";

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
export function isAvailable() {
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
export class HttpAsrEngine {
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
