/**
 * 内置识别子进程：SenseVoice（sherpa-onnx）与本地 Whisper（whisper.cpp）。
 *
 * ## 为什么必须放子进程
 *
 * 两条推理路径都是**同步 native 调用**：SenseVoice 的 `decode()` 会占满
 * 一个线程几十秒，Whisper 的 addon 甚至有不可恢复的 native assertion。
 * 放在 DSH 宿主进程里，一次长音频就能卡住整个会话/API。子进程里失败
 * 只影响这一条识别，宿主可以杀掉重启。
 *
 * ## 代码来源
 *
 * SenseVoice 的 VAD 切句 / recognizer 配置逐字搬自官方
 * `dsh-experimental-speech-to-text-sensevoice/lib/worker.js`；
 * Whisper 的 `initWhisper` / `transcribeFile` 调用搬自 `dsh-ears/lib/asr/whisper-worker.js`。
 * 差别是：不再依赖 zod / schemastery / dsh-timeout，也不再从 DSH 的
 * 远程服务取模型路径 —— 全部由本项目的 manifest + HTTP API 提供。
 *
 * ## 协议
 *
 * 父进程通过 `DSH_ASR_WORKER_CONFIG`（JSON，环境变量）传初始化参数；
 * 加载完成后向 IPC 发 `{type:"ready"}`。之后每条请求是
 * `{id, type:"transcribe", audioBase64, language}`，回
 * `{id, ok, text, audioSeconds?, inferenceSeconds?}` 或 `{id, ok:false, error}`。
 */
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VENDOR_MODULES } from "./manifest.js";
import {
	DEFAULT_SHORT_UTTERANCE_SECONDS,
	needsWholeAudioFallback,
	shouldDecodeDirectly,
} from "./segment.js";
import {
	SPEECH_GATE_DEFAULTS,
	analyzeSpeechLikelihood,
	hasMeaningfulText,
	samplesFromPcm16Wav,
} from "./speech-gate.js";

/**
 * 门控是否启用：`config.speechGate.enabled !== false` 默认开。
 * 真机应急可在 `asr.local.speechGate.enabled` 写 false 关闭，无需改代码。
 */
function gateConfig(config) {
	const override = config?.speechGate;
	return {
		enabled: override?.enabled !== false,
		options: { ...SPEECH_GATE_DEFAULTS, ...(override ?? {}) },
	};
}

/**
 * 「本次没有产出有效转录」的统一返回形状（所有引擎共用，真机探针据此断言）。
 *
 * 两种来源都用 `mode: "silence-gate"`，靠 `gate.reason` 区分：
 *   - `silence` / `no-speech`：信号闸在 decode **之前**拦下，`segments=0`；
 *   - `no-speech-text`：信号闸漏过、decode 跑了，但文本闸判定为幻觉，
 *     `segments >= 1`（如实反映真的跑过推理，便于诊断）。
 */
function gatedResult(audioSeconds, analysis, overrides = {}) {
	const gate = { reason: analysis?.reason ?? "no-speech" };
	for (const key of ["r1Std", "voicedRatio", "rms", "frames"]) {
		if (Number.isFinite(analysis?.[key])) gate[key] = analysis[key];
	}
	return {
		text: "",
		audioSeconds,
		inferenceSeconds: 0,
		mode: "silence-gate",
		segments: 0,
		gate,
		...overrides,
	};
}

/** 从本项目 `vendor/node_modules` 解析原生包（不碰 DSH profile 的依赖树）。 */
const vendorRequire = createRequire(join(VENDOR_MODULES, "__xfv-noop__.cjs"));

/** 支持的语言（与 SenseVoice 官方一致）。 */
export const LANGUAGES = ["auto", "zh", "en", "yue", "ja", "ko"];

/** 校验 16 kHz 单声道 PCM16 WAV（与官方 `validateWave` 同款硬判据）。 */
function validateWave(audio, maxDurationSeconds) {
	const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
	if (
		data.length < 46 ||
		data.toString("ascii", 0, 4) !== "RIFF" ||
		data.toString("ascii", 8, 12) !== "WAVE" ||
		data.toString("ascii", 12, 16) !== "fmt " ||
		data.readUInt32LE(16) !== 16 ||
		data.readUInt16LE(20) !== 1 ||
		data.readUInt16LE(22) !== 1 ||
		data.readUInt32LE(24) !== 16000 ||
		data.readUInt32LE(28) !== 32000 ||
		data.readUInt16LE(32) !== 2 ||
		data.readUInt16LE(34) !== 16 ||
		data.toString("ascii", 36, 40) !== "data" ||
		data.readUInt32LE(4) !== data.length - 8 ||
		data.readUInt32LE(40) !== data.length - 44 ||
		(data.length - 44) % 2 !== 0
	) {
		throw new Error("audio must be a canonical 16 kHz mono PCM16 WAV recording");
	}
	const seconds = (data.length - 44) / 32000;
	if (seconds > maxDurationSeconds) throw new Error(`audio exceeds ${maxDurationSeconds} seconds`);
	return seconds;
}

/**
 * 建立 SenseVoice + Silero VAD 的一次性 recognizer。
 *
 * `sherpa` 可注入：真机由 `main()` 传 vendored native，单测传假实现，
 * 这样「短音频到底有没有跑 decode」能进 `npm test` 闸门而不必加载几百 MB 模型。
 * @param config - worker 初始化参数。
 * @param sherpa - `sherpa-onnx-node`（或等价假实现）。
 */
export function createSensevoiceTranscriber(config, sherpa = vendorRequire("sherpa-onnx-node")) {
	const nativeConfig = {
		featConfig: { sampleRate: 16000, featureDim: 80 },
		modelConfig: {
			senseVoice: {
				model: config.paths.model,
				language: "auto",
				useInverseTextNormalization: 1,
			},
			tokens: config.paths.tokens,
			numThreads: config.threads ?? 2,
			provider: "cpu",
			debug: 0,
		},
	};
	const recognizer = new sherpa.OfflineRecognizer(nativeConfig);
	const detector = new sherpa.Vad(
		{
			sileroVad: {
				model: config.paths.vad,
				threshold: config.vadThreshold ?? 0.5,
				minSilenceDuration: config.minSilenceSeconds ?? 0.5,
				minSpeechDuration: config.minSpeechSeconds ?? 0.25,
				maxSpeechDuration: config.segmentSeconds ?? 30,
				windowSize: 512,
			},
			sampleRate: 16000,
			numThreads: config.threads ?? 2,
			provider: "cpu",
			debug: 0,
		},
		(config.segmentSeconds ?? 30) + (config.minSilenceSeconds ?? 0.5) + 1,
	);
	/**
	 * 整段直推 decode（不经过 Silero VAD）。SenseVoice 是 non-autoregressive
	 * 短句模型，官方 demo 就是把整段音频一次性喂给一个 stream。
	 */
	const decodeWhole = (samples) => {
		const stream = recognizer.createStream();
		stream.acceptWaveform({ sampleRate: 16000, samples });
		recognizer.decode(stream);
		return recognizer.getResult(stream).text.trim();
	};

	const gate = gateConfig(config);
	/** 文本闸也受同一个应急开关控制：关闭时恢复「空串即空串」的旧行为。 */
	const keepText = (text) => gate.enabled
		? hasMeaningfulText(text)
		: (typeof text === "string" && text.trim() !== "");
	let lastLanguage = nativeConfig.modelConfig.senseVoice.language;

	return (audio, language) => {
		const audioSeconds = validateWave(audio, (config.maxAudioBytes ?? 4 * 1024 * 1024) / 32000);
		const samples = samplesFromPcm16Wav(audio);

		/**
		 * V2.4.6 纵深防御：decode 之前先判「这段像不像人声」。
		 *
		 * 客户端 V2.4.6 出站闸只按 RMS 动态范围判，挡不住调幅噪声/低通风声
		 * （包络起伏跟真语音一样大），且只覆盖 HttpAsrEngine 一条路径；用户
		 * 没硬刷新换 bundle、或走 ears / Web Speech 时那道闸也不存在。后端
		 * 若无条件整段直推 decode，SenseVoice 会在纯噪声上幻觉出「嗯。」「我。」。
		 *
		 * 这里用 `speech-gate.js` 的帧级 r1 标准差判据（纯时域、不做分段，
		 * 因此不会像 Silero VAD 那样吞掉短唤醒词）。必须 early return：
		 * 一旦落进下面的 direct / vad 分支，`needsWholeAudioFallback()` 会在
		 * 零段时再补一次 decode，门控就白做了。
		 */
		if (gate.enabled) {
			const analysis = analyzeSpeechLikelihood(samples, gate.options);
			if (!analysis.speech) return gatedResult(audioSeconds, analysis);
		}

		const nextLanguage = LANGUAGES.includes(language) ? language : "auto";
		if (nextLanguage !== lastLanguage) {
			nativeConfig.modelConfig.senseVoice.language = nextLanguage;
			recognizer.setConfig(nativeConfig);
			lastLanguage = nextLanguage;
		}
		const started = performance.now();
		const shortSeconds = Number.isFinite(config.shortUtteranceSeconds) && config.shortUtteranceSeconds > 0
			? config.shortUtteranceSeconds
			: DEFAULT_SHORT_UTTERANCE_SECONDS;

		/**
		 * V2.4.3 关键修复：客户端 `HttpAsrEngine` 已经用 VAD 切好段，送来的
		 * blob 本身就是「一句话/一个词」。再套一层 Silero VAD 会把「壹号」
		 * 这种 0.5–0.9s 的短片段整段判成非语音（minSpeech 0.25 /
		 * minSilence 0.5），一个 segment 都不吐 → 一次 decode 都没有 →
		 * 返回空文本 → 客户端 `onFinal` 不触发 → 唤醒判定根本没机会跑。
		 *
		 * 短音频直接整段 decode；长音频才保留 VAD 切句（避免长录音里
		 * 多句话/长静音串在一起）。两路都带兜底：只要一个 segment 都没
		 * decode 过，就整段直推一次，绝不静默返回空文本。
		 */
		const texts = [];
		let decodedSegments = 0;
		let mode = "vad";

		if (shouldDecodeDirectly(audioSeconds, shortSeconds)) {
			const text = decodeWhole(samples);
			decodedSegments = 1;
			mode = "direct";
			// V2.4.6 文本闸：模型在噪声上吐的「没。」「嗯。」「。」是幻觉，不是转录。
			if (keepText(text)) texts.push(text);
		} else {
			detector.reset();
			const onsetPadding = Math.round((config.vadOnsetPaddingSeconds ?? 0.35) * 16000);
			let prevSegmentEnd = 0;
			const drain = () => {
				while (!detector.isEmpty()) {
					const segment = detector.front(false);
					let speech = segment.samples;
					// 对每个分句都补一段起音前上下文（夹到上一段末尾，不重复），防止多句停顿后漏掉后半句首字。
					const from = Math.max(prevSegmentEnd, segment.start - onsetPadding);
					if (from < segment.start) {
						const restored = new Float32Array(segment.start - from + speech.length);
						restored.set(samples.subarray(from, segment.start));
						restored.set(speech, segment.start - from);
						speech = restored;
					}
					prevSegmentEnd = Math.max(prevSegmentEnd, segment.start + segment.samples.length);
					const stream = recognizer.createStream();
					stream.acceptWaveform({ sampleRate: 16000, samples: speech });
					recognizer.decode(stream);
					decodedSegments += 1;
					const text = recognizer.getResult(stream).text.trim();
					if (keepText(text)) texts.push(text);
					detector.pop();
				}
			};
			for (let offset = 0; offset < samples.length; offset += 512) {
				detector.acceptWaveform(samples.subarray(offset, offset + 512));
				drain();
			}
			detector.flush();
			drain();
		}

		// 兜底：VAD 一个段都没吐（或任何未来改动导致零段），整段直推一次。
		// 空文本在客户端等价于「没听到」，且不报错、不提示，是最坏的失败形态。
		if (needsWholeAudioFallback(decodedSegments)) {
			const text = decodeWhole(samples);
			mode = "fallback";
			if (keepText(text)) texts.push(text);
		}

		/**
		 * V2.4.6 文本闸（兜底）：信号闸漏过真实链路噪声时，decode 仍会跑，
		 * 但产出的只是「。」「嗯。」这类幻觉。此时统一返回「本次没有有效
		 * 转录」，客户端 `onSegmentReady` 见空串就不调 `onFinal`，用户看到的
		 * 「没声音也一直转录」到此终止。`segments` 如实保留（真的跑过推理），
		 * `gate.reason` 标明是哪一层拦的，便于真机定位。
		 */
		const finalText = texts.filter(Boolean).join(" ").trim();
		if (finalText === "" && gate.enabled) {
			return gatedResult(audioSeconds, { reason: "no-speech-text" }, {
				inferenceSeconds: (performance.now() - started) / 1000,
				segments: decodedSegments,
			});
		}

		return {
			text: finalText,
			audioSeconds,
			inferenceSeconds: (performance.now() - started) / 1000,
			// 诊断字段：真机探针据此断言走的是哪条路，不必猜。
			mode,
			segments: decodedSegments,
		};
	};
}

/** 建立本地 Whisper 的 recognizer，并固定语言避免短片段自动检测幻觉。 */
async function createWhisperTranscriber(config) {
	const module = vendorRequire("@fugood/whisper.node");
	await module.loadWhisperModule("default");
	const context = await module.initWhisper({ filePath: config.paths.model, useGpu: false }, "default");
	const gate = gateConfig(config);
	return async (audio, language) => {
		const audioSeconds = validateWave(audio, 60);
		// 与 SenseVoice 同一道纵深门控：Whisper 在静音/噪声上同样爱编「谢谢观看」。
		if (gate.enabled) {
			const analysis = analyzeSpeechLikelihood(samplesFromPcm16Wav(audio), gate.options);
			if (!analysis.speech) return { ...gatedResult(audioSeconds, analysis), isAborted: false };
		}
		const tempPath = join(tmpdir(), `xfv-asr-${process.pid}-${randomUUID()}.wav`);
		writeFileSync(tempPath, audio);
		try {
			const hint = language && language !== "auto" ? language : config.language || undefined;
			const job = context.transcribeFile(tempPath, {
				language: hint,
				translate: false,
				temperature: 0,
			});
			const result = await job.promise;
			const text = String(result?.result ?? "").trim();
			// 与 SenseVoice 同一道文本闸：Whisper 在长静音上爱编「谢谢观看」，
			// 短幻觉（「嗯。」「。」）也一并挡掉。
			if (gate.enabled && !hasMeaningfulText(text)) {
				return { ...gatedResult(audioSeconds, { reason: "no-speech-text" }), isAborted: false };
			}
			return { text, isAborted: result?.isAborted === true };
		} finally {
			try {
				unlinkSync(tempPath);
			} catch {
				// 临时文件删不掉不影响识别结果，别让它盖掉真正的成功。
			}
		}
	};
}

function send(message) {
	if (typeof process.send !== "function" || !process.connected) return;
	try {
		process.send(message, () => {});
	} catch {
		// 父进程已退出：无需再报。
	}
}

async function main() {
	const config = JSON.parse(process.env.DSH_ASR_WORKER_CONFIG ?? "{}");
	const transcribe = config.engine === "whisper"
		? await createWhisperTranscriber(config)
		: createSensevoiceTranscriber(config, vendorRequire("sherpa-onnx-node"));
	send({ type: "ready", engine: config.engine });

	process.on("message", async (message) => {
		if (message?.type !== "transcribe") return;
		try {
			const audio = message.audio !== undefined && message.audio !== null
				? Buffer.from(message.audio.buffer ?? message.audio, message.audio.byteOffset ?? 0, message.audio.byteLength ?? message.audio.length)
				: Buffer.from(message.audioBase64 ?? "", "base64");
			if (audio.length === 0) throw new Error("empty audio");
			const result = await transcribe(audio, message.language ?? "auto");
			send({ id: message.id, ok: true, ...result });
		} catch (error) {
			send({ id: message.id, ok: false, error: String(error?.message ?? error) });
		}
	});
	process.on("disconnect", () => process.exit(0));
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
}

// 只有被 `fork()` 成 IPC 子进程时才启动；单测 import 本模块不应触发 main()
// （否则会加载几百 MB 模型，且失败分支里的 process.exit 会直接结束测试进程）。
if (typeof process.send === "function") {
	main().catch((error) => {
		process.stderr.write(`${String(error?.stack ?? error)}\n`);
		send({ type: "error", message: String(error?.message ?? error) });
		setTimeout(() => process.exit(1), 50).unref();
	});
}
