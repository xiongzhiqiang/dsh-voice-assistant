/**
 * 本机 WAV 语音合成服务（Windows SAPI5 / .NET System.Speech 常驻子进程）。
 *
 * ## 为什么要把系统 TTS 从浏览器 `window.speechSynthesis` 搬到宿主输出 WAV
 *
 * 1. **激活浏览器硬件级 WebRTC AEC3**：`window.speechSynthesis` 直接走 Windows
 *    OS 混音器，绕过 Chromium 音频输出图，导致 `getUserMedia({ echoCancellation: true })`
 *    完全拿不到播报参考信号；改为宿主合成 WAV → 浏览器 `AudioContext` 播放后，
 *    Chromium WebRTC AEC3 立即生效，先在底层消掉 20–35 dB 外放回声。
 * 2. **提供精确数字参考波形供信号级回音相减**：浏览器拿到完整 PCM 样本与毫秒级
 *    起止时间戳，可直接对录制的麦克风 WAV 做时延对齐的自适应 NLMS 回音相减。
 * 3. **彻底消除 SAPI5 早触发 `onend` 幽灵尾音**：`AudioBufferSourceNode.onended`
 *    按真实采样长度精确结束，不再提前 300–1200ms 误判播完。
 *
 * ## 延迟与编码
 *
 * - 常驻 PowerShell + `.NET SpeechSynthesizer` 进程懒启动后保持热态，单句合成仅
 *   **30–70ms**，零外网、零密钥；
 * - 输入文本与输出 WAV 均用 UTF-8 Base64 走单行 JSON 协议，彻底规避 Windows
 *   控制台 GBK/CP936 乱码问题。
 */
import { spawn } from "node:child_process";

/** 单句合成超时上限（毫秒）。 */
const SYNTH_TIMEOUT_MS = 8000;
/** 文本最大字符数（防恶意超长文本卡住常驻进程）。 */
const MAX_TEXT_CHARS = 800;
/** 单线程 SAPI5 串行队列最大等待数（防频繁打断/并发请求无限积压过期合成）。 */
const MAX_QUEUE_DEPTH = 6;

/**
 * 把 Web 倍速（0.5–2.0，默认 1.0）映射到 SAPI5 整数语速（-10..+10，默认 0）。
 * @param rate - 倍速值。
 * @returns SAPI5 Rate 整数。
 */
export function mapRateToSapi(rate) {
	const r = Number(rate);
	if (!Number.isFinite(r) || r <= 0) return 0;
	const clamped = Math.min(2.0, Math.max(0.5, r));
	// 1.0 -> 0, 1.25 -> +2, 1.5 -> +4, 2.0 -> +7, 0.75 -> -2, 0.5 -> -4（正负对称取整）
	const scaled = (clamped - 1) * 7;
	const rounded = Math.sign(scaled) * Math.round(Math.abs(scaled));
	return Math.max(-10, Math.min(10, rounded));
}

/** 常驻 PowerShell SAPI5 合成脚本（全部走 Base64，避免编码问题）。 */
const WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled })
$defaultZh = $voices | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' } | Select-Object -First 1
if ($defaultZh) { $synth.SelectVoice($defaultZh.VoiceInfo.Name) }
$currentVoice = $synth.Voice.Name
[Console]::Out.WriteLine('{"ready":true,"voice":"' + ($currentVoice -replace '"','\\"') + '"}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if ($trimmed -eq '') { continue }
    $id = 0
    try {
        $req = $trimmed | ConvertFrom-Json
        $id = [int]$req.id
        $textBytes = [Convert]::FromBase64String([string]$req.textBase64)
        $text = [System.Text.Encoding]::UTF8.GetString($textBytes)
        $rate = [int]$req.rate
        if ($rate -lt -10) { $rate = -10 }
        if ($rate -gt 10) { $rate = 10 }
        $synth.Rate = $rate

        $hint = [string]$req.voice
        if ($hint -ne '' -and $hint -ne $currentVoice) {
            $picked = $voices | Where-Object { $_.VoiceInfo.Name -eq $hint } | Select-Object -First 1
            if (-not $picked) {
                $picked = $voices | Where-Object { $_.VoiceInfo.Name.ToLower().Contains($hint.ToLower()) } | Select-Object -First 1
            }
            if ($picked) {
                $synth.SelectVoice($picked.VoiceInfo.Name)
                $currentVoice = $picked.VoiceInfo.Name
            }
        }

        $ms = New-Object System.IO.MemoryStream
        try {
            $synth.SetOutputToWaveStream($ms)
            $synth.Speak($text)
            $synth.SetOutputToNull()
            $wavBytes = $ms.ToArray()
        } finally {
            $ms.Dispose()
        }
        $b64 = [Convert]::ToBase64String($wavBytes)
        [Console]::Out.WriteLine(('{"id":' + $id + ',"ok":true,"wavBase64":"' + $b64 + '"}'))
        [Console]::Out.Flush()
    } catch {
        $err = ($_.Exception.Message -replace '[\\r\\n]+',' ' -replace '\\\\','\\\\' -replace '"','\\"')
        [Console]::Out.WriteLine(('{"id":' + $id + ',"ok":false,"error":"' + $err + '"}'))
        [Console]::Out.Flush()
    }
}
$synth.Dispose()
`.trim();

/**
 * 创建本机 WAV TTS 合成器（仅 Windows 启用，其余平台安全返回 `available: false`）。
 *
 * @param logger - 可选日志器。
 * @returns `{ available, synthesize, status, dispose }`。
 */
export function createLocalTts(logger = null) {
	const supported = process.platform === "win32";
	let child = null;
	let readyPromise = null;
	let disposed = false;
	let nextId = 1;
	let voiceName = "";
	let lastError = "";
	let stdoutBuf = "";
	/** 当前在途请求（串行队列，每次只派一个给单线程 SAPI5）。 */
	const pending = new Map();
	let chain = Promise.resolve();
	let queuedCount = 0;

	function failAllPending(reason) {
		for (const [id, item] of pending) {
			clearTimeout(item.timer);
			item.reject(new Error(reason));
			pending.delete(id);
		}
	}

	function killChild() {
		if (child === null) return;
		const proc = child;
		child = null;
		readyPromise = null;
		stdoutBuf = "";
		try {
			proc.stdin?.end?.();
		} catch {
			// 忽略。
		}
		try {
			proc.kill();
		} catch {
			// 忽略。
		}
	}

	function ensureWorker() {
		if (!supported) return Promise.reject(new Error("local-tts-unsupported-platform"));
		if (disposed) return Promise.reject(new Error("local-tts-disposed"));
		if (readyPromise !== null && child !== null) return readyPromise;

		readyPromise = new Promise((resolve, reject) => {
			const encoded = Buffer.from(WORKER_SCRIPT, "utf16le").toString("base64");
			const proc = spawn(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
				{ windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
			);
			child = proc;
			let readySettled = false;

			const startupTimer = setTimeout(() => {
				if (readySettled) return;
				readySettled = true;
				lastError = "local-tts-startup-timeout";
				killChild();
				reject(new Error(lastError));
			}, 6000);

			const handleLine = (line) => {
				const trimmed = line.trim();
				if (trimmed === "" || !trimmed.startsWith("{")) return;
				let msg;
				try {
					msg = JSON.parse(trimmed);
				} catch {
					return;
				}
				if (msg.ready === true) {
					voiceName = typeof msg.voice === "string" ? msg.voice : "";
					if (!readySettled) {
						readySettled = true;
						clearTimeout(startupTimer);
						resolve();
					}
					return;
				}
				const item = pending.get(msg.id);
				if (!item) return;
				pending.delete(msg.id);
				clearTimeout(item.timer);
				if (msg.ok === true && typeof msg.wavBase64 === "string" && msg.wavBase64.length > 0) {
					item.resolve(Buffer.from(msg.wavBase64, "base64"));
				} else {
					lastError = String(msg.error ?? "local-tts-synth-failed");
					item.reject(new Error(lastError));
				}
			};

			proc.stdout.setEncoding("utf8");
			proc.stdout.on("data", (chunk) => {
				stdoutBuf += chunk;
				let idx = stdoutBuf.indexOf("\n");
				while (idx !== -1) {
					const line = stdoutBuf.slice(0, idx);
					stdoutBuf = stdoutBuf.slice(idx + 1);
					handleLine(line);
					idx = stdoutBuf.indexOf("\n");
				}
			});

			let errBuf = "";
			proc.stderr.setEncoding("utf8");
			proc.stderr.on("data", (chunk) => {
				errBuf += chunk;
				if (errBuf.length > 1000) errBuf = errBuf.slice(-1000);
			});

			proc.on("error", (error) => {
				lastError = String(error?.message ?? error);
				if (!readySettled) {
					readySettled = true;
					clearTimeout(startupTimer);
					reject(error);
				}
				if (child === proc) {
					child = null;
					readyPromise = null;
				}
				failAllPending(`local-tts-error: ${lastError}`);
			});

			proc.on("exit", (code) => {
				const msg = `local-tts-exited(${code})${errBuf.trim() ? `: ${errBuf.trim()}` : ""}`;
				if (!disposed && code !== 0) {
					lastError = msg;
					logger?.warn?.(`voice-assistant: 本机 WAV TTS 子进程退出 —— ${msg}`);
				}
				if (!readySettled) {
					readySettled = true;
					clearTimeout(startupTimer);
					reject(new Error(msg));
				}
				if (child === proc) {
					child = null;
					readyPromise = null;
				}
				failAllPending(msg);
			});
		});

		return readyPromise;
	}

	/**
	 * 合成一段中文/英文文本为 WAV Buffer。
	 * @param text - 待朗读文本。
	 * @param options - `{ rate?, voice? }`。
	 * @returns `{ bytes: Buffer, contentType: "audio/wav" }`。
	 */
	function synthesize(text, options = {}) {
		const clean = String(text ?? "").trim().slice(0, MAX_TEXT_CHARS);
		if (clean === "") return Promise.reject(new Error("empty-text"));
		if (!supported) return Promise.reject(new Error("local-tts-unsupported-platform"));
		if (disposed) return Promise.reject(new Error("local-tts-disposed"));
		if (queuedCount >= MAX_QUEUE_DEPTH) return Promise.reject(new Error("local-tts-queue-full"));
		queuedCount += 1;

		const task = async () => {
			try {
				await ensureWorker();
				if (child === null || !child.stdin || child.stdin.destroyed) {
					throw new Error("local-tts-stdin-closed");
				}
				const id = nextId++;
				const payload = JSON.stringify({
					id,
					textBase64: Buffer.from(clean, "utf8").toString("base64"),
					rate: mapRateToSapi(options.rate ?? 1),
					voice: typeof options.voice === "string" ? options.voice.trim() : "",
				});
				const bytes = await new Promise((resolve, reject) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						lastError = "local-tts-timeout";
						killChild();
						reject(new Error(lastError));
					}, SYNTH_TIMEOUT_MS);
					pending.set(id, { resolve, reject, timer });
					try {
						child.stdin.write(`${payload}\n`, "utf8");
					} catch (error) {
						clearTimeout(timer);
						pending.delete(id);
						reject(error);
					}
				});
				return { bytes, contentType: "audio/wav" };
			} finally {
				queuedCount = Math.max(0, queuedCount - 1);
			}
		};

		const run = chain.then(task, task);
		chain = run.then(() => {}, () => {});
		return run;
	}

	return {
		available: supported,
		synthesize,
		status() {
			return {
				available: supported && !disposed,
				running: child !== null,
				voice: voiceName,
				lastError,
			};
		},
		dispose() {
			disposed = true;
			failAllPending("local-tts-disposed");
			killChild();
		},
	};
}
