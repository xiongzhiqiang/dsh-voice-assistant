/**
 * 自包含本地识别服务（宿主侧）。
 *
 * ## 它替代了什么
 *
 * V2.0 之前，`sensevoice` 走 DSH 官方 `voice-input-bundle` 的 `remote.speech`，
 * `ears` 走 `dsh-ears` 的 `remote.dshEars`。两个都是**外部插件**，没装就没得用。
 * V2.1 把这两条推理链连同原生包、模型清单一起搬进本项目：
 *
 *     浏览器 PCM16 WAV → 本插件 HTTP API → 本项目子进程 → vendored native → 文本
 *
 * 全程不经过 DSH 的 remote/typert 通道，也不读任何插件目录。
 *
 * ## 可用性判定
 *
 * `status()` 只查"原生包在不在 + 模型字节数/SHA256 对不对"，**不加载 addon**。
 * 加载 native 放到第一次真实转写（子进程）里做 —— 宿主进程不能承担
 * native assertion 的风险。校验结果按 `{size,mtimeMs}` 缓存，避免每次
 * health 都重新哈希几百 MB 模型。
 *
 * ## 一个引擎一个子进程
 *
 * native recognizer 不是并发安全的；同一引擎的请求用 promise 链串行。
 * 不同引擎各有独立子进程，可以并行。子进程退出（崩溃/超时）后置空，
 * 下一条请求会重新拉起。
 */
import { fork } from "node:child_process";
import { statSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	PROJECT_ROOT, SENSEVOICE_ASSETS, WHISPER_MODELS, asrDataRoot,
	nativeRuntimeState, sensevoiceAssetPath, verifyFile, whisperModelPath,
} from "./manifest.js";

/** worker 入口（绝对路径，避免 cwd 差异）。 */
const WORKER_PATH = fileURLToPath(new URL("./worker.js", import.meta.url));

/** 子进程启动等待（首次要加载几百 MB 模型，给足时间）。 */
const READY_TIMEOUT_MS = 180000;
/** 单条转写超时。 */
const TRANSCRIBE_TIMEOUT_MS = 180000;
/** 子进程最近一段 stderr（诊断用，防止无限增长）。 */
const STDERR_LIMIT = 8192;

/** 带超时的 promise 竞速；超时后由调用方决定如何处理子进程。 */
function withTimeout(promise, ms, label) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label}-timeout-${ms}ms`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * 创建自包含识别服务。
 *
 * @param config - 归一化配置（用 `config.asr.local`）。
 * @param logger - 可选 logger（只用于成功/失败的可观测日志）。
 */
export function createLocalAsr(config, logger = null) {
	const local = config?.asr?.local ?? {};
	const enabled = local.enabled !== false;
	const whisperModel = Object.hasOwn(WHISPER_MODELS, local.whisperModel) ? local.whisperModel : "small";
	const precision = local.sensevoicePrecision === "fp32" ? "fp32" : "int8";
	const whisperLanguage = typeof local.whisperLanguage === "string" && local.whisperLanguage !== ""
		? local.whisperLanguage
		: "zh";
	// V2.4.3：短音频（唤醒词）不再过宿主 Silero VAD，直接整段 decode。
	// 阈值可调，默认 3s；非法值由 worker 侧回落到默认。
	const shortUtteranceSeconds = Number(local.shortUtteranceSeconds);
	// V2.4.6：decode 前的「语音有效性」门控。默认启用；真机若发现误杀，
	// 在 asr.local.speechGate.enabled 写 false 即可应急关闭（无需改代码）。
	const speechGate = local.speechGate ?? {};

	const threads = Number.isInteger(local.threads) && local.threads > 0
		? Math.min(16, local.threads)
		: Math.min(6, Math.max(2, Math.floor((cpus()?.length || 4) / 2)));

	/** engine → 子进程运行态 `{ child, pending, next, stderr, modelKey }`。 */
	const workers = new Map();
	/** 模型校验缓存：`path` → `{ sig, result }`。 */
	const verifyCache = new Map();
	let disposed = false;

	/** 校验结果缓存（模型几百 MB，不能每次 status 都重新哈希）。 */
	async function cachedVerify(filePath, spec) {
		let sig = "missing";
		try {
			const stat = statSync(filePath);
			sig = `${stat.size}:${stat.mtimeMs}`;
		} catch {
			// 文件不存在：直接返回 missing，不进缓存。
			verifyCache.delete(filePath);
			return { ok: false, reason: "missing" };
		}
		const cached = verifyCache.get(filePath);
		if (cached !== undefined && cached.sig === sig) return cached.result;
		const result = await verifyFile(filePath, spec);
		verifyCache.set(filePath, { sig, result });
		return result;
	}

	/** SenseVoice 推理所需的全部文件是否齐备。 */
	async function sensevoiceStatus() {
		if (!enabled) return { available: false, reason: "disabled", model: "", files: [] };
		const native = nativeRuntimeState();
		if (!native.sensevoice) return { available: false, reason: "native-runtime-missing", model: "", files: [] };
		const keys = precision === "fp32"
			? ["model.onnx", "tokens.txt", "silero_vad.onnx"]
			: ["model.int8.onnx", "tokens.txt", "silero_vad.onnx"];
		const files = [];
		for (const key of keys) {
			const path = sensevoiceAssetPath(key);
			const result = await cachedVerify(path, SENSEVOICE_ASSETS[key]);
			files.push({ key, path, ok: result.ok, reason: result.reason ?? "" });
		}
		const missing = files.filter((file) => !file.ok);
		return {
			available: missing.length === 0,
			reason: missing.length === 0 ? "" : `invalid:${missing.map((file) => file.key).join(",")}`,
			model: precision === "fp32" ? "SenseVoice Small fp32" : "SenseVoice Small int8",
			precision,
			files,
		};
	}

	/** 本地 Whisper 模型是否齐备。 */
	async function whisperStatus() {
		if (!enabled) return { available: false, reason: "disabled", model: "", files: [] };
		const native = nativeRuntimeState();
		if (!native.whisper) return { available: false, reason: "native-runtime-missing", model: "", files: [] };
		const path = whisperModelPath(whisperModel);
		const result = await cachedVerify(path, WHISPER_MODELS[whisperModel]);
		return {
			available: result.ok,
			reason: result.ok ? "" : result.reason ?? "invalid",
			model: whisperModel,
			language: whisperLanguage,
			files: [{ key: whisperModel, path, ok: result.ok, reason: result.reason ?? "" }],
		};
	}

	/** 对外状态（health / UI 探测共用）。 */
	function status() {
		return Promise.all([sensevoiceStatus(), whisperStatus()]).then(([sensevoice, whisper]) => ({
			enabled,
			dataRoot: asrDataRoot(),
			sensevoice,
			whisper,
		}));
	}

	/** 组装子进程初始化参数。 */
	function workerConfig(engine) {
		if (engine === "whisper") {
			return {
				engine,
				paths: { model: whisperModelPath(whisperModel) },
				language: whisperLanguage,
				speechGate,
			};
		}
		return {
			engine: "sensevoice",
			paths: {
				model: sensevoiceAssetPath(precision === "fp32" ? "model.onnx" : "model.int8.onnx"),
				tokens: sensevoiceAssetPath("tokens.txt"),
				vad: sensevoiceAssetPath("silero_vad.onnx"),
			},
			threads,
			segmentSeconds: 30,
			shortUtteranceSeconds: Number.isFinite(shortUtteranceSeconds) && shortUtteranceSeconds > 0
				? shortUtteranceSeconds
				: 3,
			vadThreshold: 0.38,
			minSilenceSeconds: 0.4,
			minSpeechSeconds: 0.15,
			vadOnsetPaddingSeconds: 0.35,
			maxAudioBytes: 4 * 1024 * 1024,
			speechGate,
		};
	}

	/** 启动一个引擎的子进程（并发调用共享同一个 promise）。 */
	function ensureWorker(engine) {
		const existing = workers.get(engine);
		if (existing !== undefined) return existing;
		const runtime = {
			child: null,
			pending: new Map(),
			next: Promise.resolve(),
			stderr: "",
			seq: 0,
		};
		workers.set(engine, runtime);

		const child = fork(WORKER_PATH, [], {
			cwd: PROJECT_ROOT,
			env: { ...process.env, DSH_ASR_WORKER_CONFIG: JSON.stringify(workerConfig(engine)) },
			stdio: ["ignore", "pipe", "pipe", "ipc"],
			serialization: "advanced",
		});
		runtime.child = child;
		child.stderr?.on("data", (chunk) => {
			runtime.stderr = (runtime.stderr + String(chunk)).slice(-STDERR_LIMIT);
		});
		child.stdout?.on("data", (chunk) => {
			runtime.stderr = (runtime.stderr + String(chunk)).slice(-STDERR_LIMIT);
		});

		// 就绪 / 失败信号：只在启动阶段关心。
		const started = new Promise((resolveReady, rejectReady) => {
			const onMessage = (message) => {
				if (message?.type === "ready") {
					// 不能在这里 off：同一个监听器还负责后续每条 transcribe 的回包。
					resolveReady();
				} else if (message?.type === "error") {
					child.off("message", onMessage);
					rejectReady(new Error(String(message.message ?? "worker-init-failed")));
				} else if (typeof message?.id === "number") {
					const pending = runtime.pending.get(message.id);
					if (pending === undefined) return;
					runtime.pending.delete(message.id);
					clearTimeout(pending.timer);
					if (message.ok === true) pending.resolve(message);
					else pending.reject(new Error(String(message.error ?? "transcribe-failed")));
				}
			};
			child.on("message", onMessage);
			child.once("exit", (code, signal) => {
				for (const pending of runtime.pending.values()) {
					clearTimeout(pending.timer);
					pending.reject(new Error(`asr-worker-exited:${code ?? signal}:${runtime.stderr.trim()}`));
				}
				runtime.pending.clear();
				if (workers.get(engine) === runtime) workers.delete(engine);
				logger?.warn?.(`voice-assistant: ${engine} 识别子进程退出（${code ?? signal}） ${runtime.stderr.trim()}`);
			});
			child.once("error", (error) => {
				rejectReady(new Error(`worker-spawn-failed:${error.message}`));
			});
		});

		runtime.ready = withTimeout(started, READY_TIMEOUT_MS, "asr-worker-ready")
			.then(() => {
				logger?.info?.(`voice-assistant: 内置 ${engine} 识别子进程已就绪`);
				return runtime;
			})
			.catch((error) => {
				try {
					child.kill();
				} catch {
					// 已退出：忽略。
				}
				if (workers.get(engine) === runtime) workers.delete(engine);
				throw new Error(`${error.message}${runtime.stderr.trim() ? `: ${runtime.stderr.trim()}` : ""}`);
			});
		return runtime.ready;
	}

	/** 真正发一条转写请求（同一引擎串行）。 */
	function transcribeOn(engine, audio, language) {
		const run = async () => {
			const runtime = await ensureWorker(engine);
			const id = ++runtime.seq;
			return withTimeout(
				new Promise((resolve, reject) => {
					const timer = setTimeout(() => {
						runtime.pending.delete(id);
						reject(new Error("asr-transcribe-timeout"));
					}, TRANSCRIBE_TIMEOUT_MS);
					runtime.pending.set(id, { resolve, reject, timer });
					runtime.child.send({
						id,
						type: "transcribe",
						audio: Buffer.isBuffer(audio) ? audio : Buffer.from(audio),
						language: language ?? "auto",
					});
				}),
				TRANSCRIBE_TIMEOUT_MS + 1000,
				"asr-transcribe",
			);
		};
		const runtime = workers.get(engine);
		if (runtime === undefined) return run();
		const chained = runtime.next.then(run, run);
		runtime.next = chained.then(() => {}, () => {});
		return chained;
	}

	/** 对外转写入口：`engine` 只接受 `sensevoice` / `whisper`。 */
	async function transcribe(engine, audio, language = "auto") {
		if (disposed) throw new Error("asr-local-disposed");
		if (engine !== "sensevoice" && engine !== "whisper") throw new Error("asr-unsupported-engine");
		if (!Buffer.isBuffer(audio) || audio.length === 0) throw new Error("empty-audio");
		const result = await transcribeOn(engine, audio, language);
		return {
			text: typeof result.text === "string" ? result.text : "",
			via: "local",
			engine,
			...(Number.isFinite(result.audioSeconds) ? { audioSeconds: result.audioSeconds } : {}),
			...(Number.isFinite(result.inferenceSeconds) ? { inferenceSeconds: result.inferenceSeconds } : {}),
			// V2.4.3 诊断字段：direct / vad / fallback / silence-gate，
			// 真机探针据此断言切句路径与门控是否拦下。
			...(typeof result.mode === "string" ? { mode: result.mode } : {}),
			...(Number.isFinite(result.segments) ? { segments: result.segments } : {}),
			// V2.4.6：门控拦下时带上判据实测值，便于真机定位「为什么被拦」。
			...(result.gate && typeof result.gate === "object" ? { gate: result.gate } : {}),
		};
	}

	/**
	 * 预加载一个引擎的识别子进程（V2.8 预热）。
	 *
	 * ## 它补的是哪个洞（用户实测反馈②）
	 *
	 * `ensureWorker()` 是**按需**的：第一次 `transcribe` 才 `fork` 子进程，
	 * 而子进程 `main()` 里要先把几百 MB 模型读进内存、native addon 初始化，
	 * 之后才发 `ready`。实测 fp32 SenseVoice 冷启动 **约 2.8s**
	 * （见 `tools/bench-sensevoice-precision.mjs`）。
	 *
	 * 于是"启用语音后说的第一句"必然顶在这 2.8s 上：用户说完、VAD 切段、
	 * 上传，然后**等近三秒**才拿到文字。用户的主观感受是
	 * **「语音接收比较慢，前几个语音会漏掉」**。
	 *
	 * 而这个代价**只在进程生命周期里发生一次**（worker 长驻，只 `dispose()`
	 * 时回收）—— 所以正确做法不是"让识别更快"，而是**把这一次提前**：
	 * 用户启用语音 → 助手播报应答 → 用户开口，中间通常有几秒，足够预热完。
	 *
	 * ## 与 `transcribe` 的关系：不是新链路，只是提前触发
	 *
	 * 内部直接复用 `ensureWorker`（它已有"并发调用共享同一个 promise"的语义），
	 * 所以预热与真实识别**不会拉起两个子进程**，也不会互相排队。
	 * 失败**不抛给调用方之外**：预热是增强，失败时真实识别仍会自己 fork
	 * （那时照旧慢，但功能不坏）。
	 *
	 * @param engine - `sensevoice` / `whisper`。
	 * @returns `{ ok, engine, ms, pid?, error? }`；`ok=false` 时带 `error`。
	 */
	async function warm(engine) {
		if (disposed) return { ok: false, engine, ms: 0, error: "asr-local-disposed" };
		if (engine !== "sensevoice" && engine !== "whisper") {
			return { ok: false, engine, ms: 0, error: "asr-unsupported-engine" };
		}
		const started = Date.now();
		const existing = workers.get(engine);
		if (existing !== undefined) {
			// 已经在跑：预热是幂等的，报现状即可（不重复加载模型）。
			await existing.ready;
			return { ok: true, engine, ms: Date.now() - started, pid: existing.child?.pid ?? null, already: true };
		}
		try {
			const runtime = await ensureWorker(engine);
			logger?.info?.(`voice-assistant: ${engine} 识别子进程预热完成（${Date.now() - started}ms）`);
			return { ok: true, engine, ms: Date.now() - started, pid: runtime.child?.pid ?? null, already: false };
		} catch (error) {
			// 预热失败**必须留可见结论**（铁律 10）——否则"预热一直没生效"
			// 在界面上与"预热生效了但识别还是慢"完全分辨不出。
			logger?.warn?.(`voice-assistant: ${engine} 预热失败 —— ${error?.message ?? error}`);
			return { ok: false, engine, ms: Date.now() - started, error: String(error?.message ?? error) };
		}
	}

	/** 简易健康视图（同步字段 + 最新校验结果由 status() 另取）。 */
	function state() {
		return {
			enabled,
			whisperModel,
			precision,
			whisperLanguage,
			dataRoot: asrDataRoot(),
			workers: [...workers.entries()].map(([engine, runtime]) => ({
				engine,
				pid: runtime.child?.pid ?? null,
				pending: runtime.pending.size,
			})),
			native: nativeRuntimeState(),
		};
	}

	/**
	 * 预热识别子进程（非阻塞后台加载模型，消除第一句冷启动 2–4 秒卡顿）。
	 * 仅在可用时才启动，缺失模型/原生包时静默跳过。
	 */
	async function warmup(engine = "sensevoice") {
		if (disposed || !enabled) return false;
		if (engine !== "sensevoice" && engine !== "whisper") return false;
		const info = engine === "sensevoice" ? await sensevoiceStatus() : await whisperStatus();
		if (disposed || info?.available !== true) return false;
		try {
			await ensureWorker(engine);
			return true;
		} catch (error) {
			logger?.warn?.(`voice-assistant: ${engine} 预热失败（首次说话时重试）—— ${error?.message ?? error}`);
			return false;
		}
	}

	/** 卸载：杀掉所有子进程，拒绝在途请求。 */
	function dispose() {
		disposed = true;
		for (const runtime of workers.values()) {
			for (const pending of runtime.pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(new Error("asr-local-disposed"));
			}
			runtime.pending.clear();
			try {
				runtime.child?.kill();
			} catch {
				// 已退出：忽略。
			}
		}
		workers.clear();
	}

	return { status, transcribe, warm, warmup, state, dispose };
}
