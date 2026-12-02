/**
 * V2.4.2 唤醒监听档（VAD profile）自检。
 *
 * ## 为什么单开一个文件
 *
 * 这次报障的根因**不在唤醒词匹配**（findWake 一直是对的），而在
 * `HttpAsrEngine` 用调给整句指令的 VAD 参数去听两个字的唤醒词：
 * 2000 字节下限把短片段直接丢了，14 帧（700ms）静音又让用户等半天。
 * 这类"参数对了没有"的回归，纯函数单测就能钉死，不必开浏览器。
 *
 * 这里用**假的 analyser / MediaRecorder**驱动真实 `tick()`，验证两档
 * 在同样的短语音上分别"收尾 / 不收尾"，以及短 Blob 是否被丢弃。
 */
import { HttpAsrEngine } from "../src/client/core/engines/http.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

/** 造一个能手动喂 RMS 的引擎替身（不碰真实麦克风/AudioContext）。 */
function makeEngine(options = {}) {
	const finals = [];
	const errors = [];
	const engine = new HttpAsrEngine({
		language: "zh-CN",
		maxSegmentMs: 15000,
		recognize: async () => "小凤",
		onFinal: (text) => finals.push(text),
		onError: (error) => errors.push(String(error?.message ?? error)),
		...options,
	});
	// 直接摆好 VAD 内部状态，跳过 open()（那要 getUserMedia）。
	engine.wanted = true;
	engine.buffer = new Float32Array(1024);
	engine.analyser = {
		getFloatTimeDomainData: (buffer) => {
			buffer.fill(engine.__rms ?? 0);
		},
	};
	// 用假的 recorder 替身，避免依赖浏览器 MediaRecorder。
	// 必须是 **class**：引擎里是 `new MediaRecorder(...)`，箭头函数不能 new
	// （第一版测试替身就栽在这，报 "is not a constructor"）。
	class FakeRecorder {
		constructor(stream, options) {
			void stream;
			void options;
			this.ondataavailable = null;
			this.onstop = null;
		}
		start() {}
		stop() {
			// 模拟 MediaRecorder 产出一段短 blob，再触发 onstop。
			const bytes = engine.__blobBytes ?? 1200;
			this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]), size: bytes });
			this.onstop?.();
		}
	}
	FakeRecorder.isTypeSupported = () => true;
	return { engine, finals, errors, fakeRecorder: FakeRecorder };
}

/** 喂 n 帧指定 RMS。 */
function feed(engine, rms, frames) {
	engine.__rms = rms;
	for (let i = 0; i < frames; i += 1) engine.tick();
}

// ── 档位参数本身 ──────────────────────────────────────────────────────
const { engine } = makeEngine();
check("默认走常规档（不接 controller 时行为与改动前一致）", engine.profile.hangover, 14);
check("常规档最小片段 2000 字节", engine.profile.minBlobBytes, 2000);
engine.setWakeMode(true);
check("唤醒档收尾缩短到 6 帧（300ms）", engine.profile.hangover, 6);
check("唤醒档最小片段降到 600 字节", engine.profile.minBlobBytes, 600);
check("唤醒档起音 1 帧（少丢半个字，V2.4.4）", engine.profile.onset, 1);
engine.setWakeMode(false);
check("切回常规档能复原", engine.profile.hangover, 14);
check("起音阈值不随档位变化（不放宽误唤醒口子）", engine.noiseFloor > 0, true);

// ── 同样的短语音，两档分别「快收尾 / 不收尾」────────────────────────
//
// 关键：只喂 7 帧静音（350ms）。常规档要 14 帧才收尾，唤醒档 6 帧就收。
// 这正是用户「喊完小凤要等好久」的差别。
function timeToFinal(wakeMode, quietFrames) {
	const { engine: e, fakeRecorder } = makeEngine();
	e.setWakeMode(wakeMode);
	globalThis.MediaRecorder = fakeRecorder;
	// `inSpeech` 在两档都是「起音帧数满足」才置位；喂足 4 帧让两档都进段。
	feed(e, 0.05, 4);
	const entered = e.inSpeech === true;
	feed(e, 0, quietFrames); // 静音
	// 收尾判据看 quietFrames 是否已被 endSegment 清零且退出说话态。
	return { entered, ended: entered && e.inSpeech === false };
}
check("唤醒档：静音 6 帧就收尾", timeToFinal(true, 6).ended, true);
check("常规档：静音 6 帧还不收尾（等整句说完）", timeToFinal(false, 6).ended, false);
check("常规档：静音 14 帧才收尾", timeToFinal(false, 14).ended, true);
check("两档都确实进入了录音段（排除假绿）", timeToFinal(false, 6).entered, true);

// ── 短 Blob 不被当噪声丢掉（本次报障的直接根因）─────────────────────
async function recognizeShortBlob(wakeMode, bytes) {
	const { engine: e, finals, fakeRecorder } = makeEngine();
	e.setWakeMode(wakeMode);
	e.__blobBytes = bytes;
	globalThis.MediaRecorder = fakeRecorder;
	// 直接走 onSegmentReady，绕过 VAD（两档的差别就在这一行阈值）。
	e.chunks = [new Blob([new Uint8Array(bytes)])];
	await e.onSegmentReady();
	return finals.length;
}
check("唤醒档：1200 字节短片段送出识别", await recognizeShortBlob(true, 1200), 1);
check("常规档：1200 字节短片段被丢弃（改动前的行为）", await recognizeShortBlob(false, 1200), 0);
check("常规档：3000 字节正常片段仍送出", await recognizeShortBlob(false, 3000), 1);

// ── V2.4.4：唤醒片段要带标记给识别器 ────────────────────────────────
//
// 短片段做语言自动检测必错（同 Whisper 那条坑），识别器得知道"这段是
// 唤醒词"才能把 auto 钉成中文。这里钉住标记确实传下去了。
{
	const seen = [];
	const { engine: e, fakeRecorder } = makeEngine({
		recognize: async (blob, language, meta) => {
			void blob;
			void language;
			seen.push(meta?.wake === true);
			return "小凤";
		},
	});
	globalThis.MediaRecorder = fakeRecorder;
	e.setWakeMode(true);
	e.chunks = [new Blob([new Uint8Array(1200)])];
	await e.onSegmentReady();
	e.setWakeMode(false);
	e.chunks = [new Blob([new Uint8Array(3000)])];
	await e.onSegmentReady();
	check("唤醒档片段带 wake=true、常规档为 false", seen, [true, false]);
}

// ── V2.4.4：被字节下限丢掉必须留痕（以前是静默 return）──────────────
{
	const events = [];
	const { engine: e } = makeEngine({ onSegment: (info) => events.push(info.dropped === true) });
	e.setWakeMode(false);
	e.chunks = [new Blob([new Uint8Array(300)])];
	await e.onSegmentReady();
	check("短片段被丢时上报 dropped", events, [true]);
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} ≠ ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("\nV2.4.2 唤醒监听档自检全部通过");
