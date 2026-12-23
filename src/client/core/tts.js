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
import { splitForSpeech, stripForSpeech } from "./text.js";
import { SPEECH_CHUNK_MAX } from "./constants.js";
import { synthesize, synthesizeLocal, warn } from "./runtime.js";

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
export function pickVoice(voices, hint, language) {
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
export class Speaker {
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
