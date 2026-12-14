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
 * 「小凤」两个音节也稳过。这道闸不改任何 VAD 档位参数，V2.4.2~V2.4.4
 * 的唤醒修复不受影响；直接注入 blob 的自检/单测不带 VAD 统计，维持原行为。
 */
import { UTTERANCE_SETTLE_MS } from "../constants.js";
import { transcribe, warn } from "../runtime.js";

/** 绝对能量下限（经验值：安静房间底噪约 0.002–0.006）。 */
const RMS_FLOOR = 0.008;

/** 段内 RMS 动态范围下限：低于它判定为恒定背景音（风扇/正弦波/白噪声）。 */
const MIN_SEGMENT_DYNAMIC_RANGE = 1.6;
/** 段内至少要有这么多帧「明显高于起音阈值」才算真有人声。 */
const MIN_SPEECH_FRAMES = 2;
/** 动态范围计算时的下限，避免除零。 */
const RMS_EPSILON = 1e-6;

/**
 * VAD 参数分两档（V2.4.2）。
 *
 * ## 为什么需要「唤醒监听模式」
 *
 * 常规档是为**整句指令**调的：14 帧（700ms）静音才收尾，防止句中换气
 * 把一句话切碎；2000 字节下限挡掉噪声碎片。但唤醒词只有「小凤」两个字，
 * 约 0.4–0.6 秒，webm/opus 编出来往往**不到 2000 字节**，于是被
 * `onSegmentReady` 直接丢掉 —— 用户喊了却什么都没发生。再加上要等
 * 700ms 静音才收尾，体感是「喊完等好久」。
 *
 * 待机/休眠只等唤醒词，不需要防「句中换气」，所以改用短档：
 * 6 帧（300ms）收尾 + 600 字节下限。这两档只影响**切段时机**，
 * 起音阈值（RMS_FLOOR / ONSET_FRAMES）保持不变 —— 放宽起音会让
 * 环境噪声误触发，那才是真正难收拾的误唤醒。
 */
const VAD_PROFILE = {
	normal: { onset: 3, hangover: 14, minBlobBytes: 2000 },
	// V2.4.4：起音从 2 帧降到 1 帧。`beginSegment()` 是"确认起音之后"才
	// `recorder.start()`，所以确认用的那几帧**录不到** —— 2 帧（100ms）足以
	// 把「小」的声母 x 切掉，剩下一段从韵母开始的音频，识别结果容易变成
	// 「小」以外的字（或干脆只有一个音节）。唤醒词只有两个字，丢 100ms
	// 就是丢掉半个字；整句指令丢 100ms 无所谓，所以只调短档。
	// 噪声误触发的代价只是多一次本地推理（不到 1KB 的片段还会被下限挡掉）。
	wake: { onset: 1, hangover: 6, minBlobBytes: 600 },
};

/** VAD 采样间隔（毫秒）。 */
const TICK_MS = 50;

/** 探测本引擎的前置条件。 */
export function isAvailable() {
	return (
		typeof globalThis.navigator?.mediaDevices?.getUserMedia === "function" &&
		typeof globalThis.MediaRecorder === "function"
	);
}

/** 基于 VAD 分段 + 外部转写的引擎。 */
export class HttpAsrEngine {
	/**
	 * @param options - `{ language, maxSegmentMs, recognize?, onPartial, onFinal, onError, onClose }`。
	 *   `recognize(blob, language) => Promise<string>`；缺省走本插件 `/api/asr`。
	 */
	constructor(options) {
		this.options = options;
		this.recognize = options.recognize ?? ((blob, language) => transcribe(blob, language).then((r) => r?.text ?? ""));
		this.wanted = false;
		this.stream = null;
		this.context = null;
		this.analyser = null;
		this.buffer = null;
		this.timer = null;
		this.recorder = null;
		this.chunks = [];
		this.segmentStart = 0;
		this.loudFrames = 0;
		this.quietFrames = 0;
		this.inSpeech = false;
		this.busy = false;
		this.noiseFloor = RMS_FLOOR / 2;
		/** 当前段的 RMS 能量统计（V2.4.6 出站闸用）。 */
		this.segStats = { max: 0, min: Infinity, speechFrames: 0 };
		/**
		 * 唤醒监听档（待机/休眠时为 true）。默认 `normal`，由 controller
		 * 在状态迁移时调 `setWakeMode()` 切换；没接 controller 的纯单测
		 * 走常规档，行为与改动前完全一致。
		 */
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
		const source = this.context.createMediaStreamSource(stream);
		this.analyser = this.context.createAnalyser();
		this.analyser.fftSize = 1024;
		this.analyser.smoothingTimeConstant = 0.4;
		source.connect(this.analyser);
		this.buffer = new Float32Array(this.analyser.fftSize);
		this.timer = setInterval(() => this.tick(), TICK_MS);
	}

	/** 停止监听并释放设备。 */
	stop() {
		this.wanted = false;
		clearInterval(this.timer);
		this.timer = null;
		this.abortSegment();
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
		this.options.onClose?.();
	}

	/**
	 * 一帧 VAD 判定。
	 */
	tick() {
		if (!this.analyser || !this.buffer) return;
		this.analyser.getFloatTimeDomainData(this.buffer);
		let sum = 0;
		for (let i = 0; i < this.buffer.length; i += 1) sum += this.buffer[i] * this.buffer[i];
		const rms = Math.sqrt(sum / this.buffer.length);

		// 噪声地板：只用"安静帧"更新，且缓慢下降，避免把说话音量当底噪。
		if (rms < this.noiseFloor) this.noiseFloor = this.noiseFloor * 0.98 + rms * 0.02;
		else this.noiseFloor = this.noiseFloor * 0.9995 + Math.min(rms, this.noiseFloor * 3) * 0.0005;

		const threshold = Math.max(RMS_FLOOR, this.noiseFloor * 2.5);

		if (!this.inSpeech) {
			if (rms > threshold) {
				this.loudFrames += 1;
				if (this.loudFrames >= this.profile.onset) this.beginSegment();
			} else {
				this.loudFrames = 0;
			}
			return;
		}

		// 已在说话中：累计本段能量特征，供出站闸区分「人声」与「恒定背景音」。
		if (rms > this.segStats.max) this.segStats.max = rms;
		if (rms < this.segStats.min) this.segStats.min = rms;
		if (rms > threshold * 1.15) this.segStats.speechFrames += 1;

		// 检查收音，或超过单段上限强制切段。
		if (rms < threshold * 0.7) this.quietFrames += 1;
		else this.quietFrames = 0;

		const duration = Date.now() - this.segmentStart;
		const reachedHangover = this.quietFrames >= this.profile.hangover;
		const reachedLimit = duration >= this.options.maxSegmentMs;
		if (reachedHangover || reachedLimit) this.endSegment();
	}

	/** 开始一段录音。 */
	beginSegment() {
		// V2.8：**不再看 `busy`**。原实现是
		//     `if (this.busy || this.recorder !== null) return;`
		// 会在"上一段还在识别"期间把新起的语音段**整段丢弃**。
		//
		// 这条痕很贵：fp32 SenseVoice 首段含冷启动约 **2.8s**（实测），
		// 而识别流水是整段上传的 —— 用户在第一句切段之后继续说的每一句，
		// 在识别回来之前**根本没被录进去**（`recorder` 从未 `start()`）。
		// 用户的主观感受就是反馈②：「语音接收比较慢，前几个语音会漏掉」。
		//
		// 而 `recorder !== null` 已经足以防"同一时刻两个录音器"（它只在
		// `endSegment` / `abortSegment` 里被置空）。识别请求的并发由**宿主侧**
		// `lib/asr/runtime.js` 的 `runtime.next` 链串行化（native recognizer
		// 不是并发安全的），顺序不会乱 —— 客户端这边没有理由再自己丢段。
		//
		// ⚠️ 与 `endSegment()` 的**同步快照**是一对，不能只改一处：
		// 允许识别在途起新段之后，`this.chunks` / `this.segStats` 会随时
		// 被新段接管，所以段结束时必须在那一刻把数据取走（见那里的注释）。
		if (this.recorder !== null) return;
		this.inSpeech = true;
		this.quietFrames = 0;
		this.loudFrames = 0;
		this.segmentStart = Date.now();
		this.segStats = { max: 0, min: Infinity, speechFrames: 0 };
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
		// 兜底回调：MediaRecorder **自己**停（异常/资源回收）走这条，
		// 此时实例字段还没被新段接管（新段的 `onstop` 只在 `endSegment`
		// 里覆写），所以沿用实例字段读。正常路径由 `endSegment` 覆写。
		this.recorder.onstop = () => this.onSegmentReady();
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

	/** 丢弃当前段（停止监听时用）。 */
	abortSegment() {
		this.inSpeech = false;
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
	 * 一段录完：上传转写。
	 *
	 * ## 入参为什么有两种形状（V2.8）
	 *
	 * - **快照对象** `{ chunks, stats }`：`endSegment()` 在停录音器的那一刻
	 *   同步取走的数据。识别在途时新段可以立刻开始，所以**只能**用快照 ——
	 *   否则本段的音频会被新段接管（段 A 读成段 B 的空数组，整句话消失）。
	 * - **裸 stats**（或什么都不传）：`MediaRecorder` 自停的兜底路径，
	 *   以及直接注入 blob 的自检/单测。此时从实例字段读音频。
	 *
	 * @param snapshot - `{ chunks, stats }` 或裸 `stats`，可省略。
	 */
	async onSegmentReady(snapshot) {
		const hasChunks = snapshot !== null && typeof snapshot === "object"
			&& Array.isArray(snapshot.chunks);
		const chunks = hasChunks ? snapshot.chunks : this.chunks;
		const stats = hasChunks ? snapshot.stats : snapshot;
		if (!hasChunks) this.chunks = [];
		if (chunks.length === 0) return;
		const blob = new Blob(chunks, { type: chunks[0].type || "audio/webm" });
		const wake = this.profile === VAD_PROFILE.wake;
		if (blob.size < this.profile.minBlobBytes) {
			// V2.4.4：丢片段**必须留痕**。以前这里是纯 `return`，短唤醒词被
			// 下限丢掉时整条链路一声不响 —— 这正是「喊破喉咙没反应」最难的
			// 那一类：既不报错、也没有任何可观测信号。
			this.options.onSegment?.({ bytes: blob.size, ms: 0, text: "", wake, dropped: true });
			return;
		}

		// V2.4.6 出站闸：恒定能量（静音/底噪/正弦波/白噪声）不是人声。
		// 后端短音频整段直推 decode，对它们会幻觉出「没。」「我。」「嗯。」——
		// 这正是「没有声音也一直转录」的文字来源。直接注入 blob 的自检/单测
		// 没有 VAD 统计（stats 为空），保持原行为、不做判定。
		const dynamicRange = stats === undefined || stats === null
			? null
			: stats.max / Math.max(stats.min, RMS_EPSILON);
		const diagnostics = dynamicRange === null
			? {}
			: { speechFrames: stats.speechFrames, dynamicRange: Number(dynamicRange.toFixed(2)) };
		if (
			dynamicRange !== null &&
			(stats.speechFrames < MIN_SPEECH_FRAMES || dynamicRange < MIN_SEGMENT_DYNAMIC_RANGE)
		) {
			this.options.onSegment?.({
				bytes: blob.size,
				ms: 0,
				text: "",
				wake,
				dropped: true,
				reason: "no-speech",
				...diagnostics,
			});
			return;
		}

		// ⚠️ V2.8：`busy` 不再阻止新段开始（见 `beginSegment`），它现在只作为
		// 「有识别请求在途」的**诊断标记**（`state()`/探针据此看积压）。
		// 请求的并发仍由宿主 `lib/asr/runtime.js` 的 `runtime.next` 串行化。
		this.busy = true;
		const started = Date.now();
		this.options.onPartial?.("（识别中…）");
		try {
			const text = await this.recognize(blob, this.options.language ?? "zh-CN", { wake });
			const trimmed = typeof text === "string" ? text.trim() : "";
			this.options.onSegment?.({ bytes: blob.size, ms: Date.now() - started, text: trimmed, wake, ...diagnostics });
			if (trimmed !== "") this.options.onFinal?.(trimmed);
		} catch (error) {
			this.options.onSegment?.({
				bytes: blob.size,
				ms: Date.now() - started,
				text: "",
				wake,
				error: String(error?.message ?? error),
			});
			warn("转写失败", error);
			this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
		} finally {
			this.busy = false;
			this.options.onPartial?.("");
		}
	}
}
