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
import { blobToPcm16Wav } from "../audio/wav.js";
import { asrStatus, asrTranscribeWav, warn } from "../runtime.js";

/**
 * 按优先级列出 `speech` 命名空间的所有可能取法（不筛方法）。
 * 单独抽出来是为了排障时能看清"到底哪条路通、取到的是什么形状"。
 *
 * @param ctx - 客户端 Cordis 上下文。
 * @returns `{ from, value, error? }` 列表。
 */
export function speechCandidates(ctx) {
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
export function speechNamespace(ctx) {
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
export const SPEECH_LANGUAGES = ["auto", "zh", "en", "yue", "ja", "ko"];

/**
 * 探测官方 speech 识别是否可用，并取回 provider / 语言清单。
 *
 * @param ctx - 客户端 Cordis 上下文。
 * @returns `{ available, providers, languages, selection, paths }`。
 */
export async function probeSpeech(ctx) {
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
export function resolveClipLanguage(preferred, wakeWord, wake) {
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
export function makeSpeechRecognizer(ctx, options = {}) {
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
