/**
 * 语音识别防漏字、播报期插话、SenseVoice 优化与联合润色路由回归测试。
 */
import { HttpAsrEngine } from "../src/client/core/engines/http.js";
import { audioToPcm16Wav, blobToPcm16Wav, isPcm16Mono16kWav } from "../src/client/core/audio/wav.js";
import { TurnGate } from "../src/client/core/turn.js";
import { VoiceController } from "../src/client/core/controller.js";
import { Speaker } from "../src/client/core/tts.js";
import { EVENTS, STATES } from "../src/client/core/constants.js";
import { detectEcho, stripMixedEcho } from "../src/client/core/echo.js";
import { AcousticEchoCanceller } from "../src/client/core/audio/aec.js";
import { classifySmallTalk } from "../src/client/core/small-talk.js";
import { isBargeWorthy, bargeCueKind } from "../src/client/core/barge-policy.js";
import { createSensevoiceTranscriber } from "../lib/asr/worker.js";
import { polishAndRouteUtterance, inferWorkerByMention } from "../lib/router.js";
import { resolveRoute, streamLlmText } from "../lib/polish.js";
import { createDelegationHub } from "../lib/delegation.js";
import { projectActivities } from "../lib/activities.js";
import { mapRateToSapi } from "../lib/tts-local.js";
import { parseTaskListQuery, renderProgressSpeech, TASK_STATUS } from "../lib/task-status.js";
import { installApiRoutes, API_PREFIX } from "../lib/routes.js";
import { installAvatarRoutes } from "../lib/avatars.js";
import { normalizeConfig } from "../lib/config.js";
import { EventEmitter } from "node:events";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

// ── 1. WAV 快速路径：已是 16kHz PCM16 WAV 时跳过 AudioContext 解码 ───────
console.log("── 1. WAV 快速路径 ──");
{
	const samples = new Float32Array(1600);
	for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin(i / 20) * 0.2;
	const wav = audioToPcm16Wav({ sampleRate: 16000, channelData: [samples] });
	check("16kHz 单声道直出通过 WAV 校验", isPcm16Mono16kWav(wav), true);
	let audioCtxCreated = 0;
	const out = await blobToPcm16Wav(new Blob([wav], { type: "audio/wav" }), {
		createAudioContext: () => {
			audioCtxCreated += 1;
			throw new Error("should-not-create-audio-context");
		},
	});
	check("已是标准 WAV 时不建 AudioContext", audioCtxCreated, 0);
	check("快速路径返回完整 WAV 字节", out.bytes.byteLength, wav.byteLength);
}

// ── 2. HttpAsrEngine：直采 PCM + 400ms 预录 + 非阻塞队列 + reset ─────────
console.log("── 2. HttpAsrEngine 预录、非阻塞队列与 reset ──");
{
	const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const savedCtx = globalThis.AudioContext;
	let processorCb = null;
	let now = 10_000;
	const savedNow = Date.now;
	Date.now = () => now;
	try {
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
				},
			},
		});
		globalThis.AudioContext = class FakeAudioContext {
			constructor() {
				this.sampleRate = 16000;
				this.destination = {};
			}
			createMediaStreamSource() {
				return { connect() {} };
			}
			createAnalyser() {
				return { fftSize: 1024, smoothingTimeConstant: 0.4, getFloatTimeDomainData() {} };
			}
			createGain() {
				return { gain: { value: 1 }, connect() {}, disconnect() {} };
			}
			createScriptProcessor() {
				const node = {
					connect() {},
					disconnect() {},
					set onaudioprocess(fn) {
						processorCb = fn;
					},
				};
				return node;
			}
			async close() {}
		};

		const receivedBlobs = [];
		const finals = [];
		let releaseFirst = null;
		const engine = new HttpAsrEngine({
			language: "zh-CN",
			maxSegmentMs: 15000,
			recognize: async (blob) => {
				receivedBlobs.push(blob);
				if (receivedBlobs.length === 1) {
					await new Promise((resolve) => {
						releaseFirst = resolve;
					});
					return "第一句";
				}
				return "第二句";
			},
			onFinal: (text) => finals.push(text),
		});
		await engine.start();
		check("支持 ScriptProcessor 时启用直采 PCM 模式", engine.pcmMode, true);

		const feedPcm = (amp, blocks = 1) => {
			for (let b = 0; b < blocks; b += 1) {
				now += 64; // 1024 @ 16kHz = 64ms
				const arr = new Float32Array(1024);
				for (let i = 0; i < arr.length; i += 1) arr[i] = amp * Math.sin((i + b * 17) / 5);
				processorCb({ inputBuffer: { getChannelData: () => arr } });
			}
		};

		// 先喂 5 块安静预录（320ms），再喂 6 块人声起伏，再喂 15 块静音收尾。
		feedPcm(0.003, 5);
		feedPcm(0.08, 3);
		feedPcm(0.03, 3);
		feedPcm(0.001, 15);
		await settle();
		check("第一段已进入识别队列且处于 busy", engine.busy, true);
		check("第一段直出为 WAV Blob", receivedBlobs[0]?.type, "audio/wav");
		// 400ms 预录 + 6*64ms 人声 + 14*64ms 尾静音 > 1s => > 32000 字节
		check("第一段包含起音前预录音频（未截断首字）", (receivedBlobs[0]?.size ?? 0) > 25000, true);

		// 第一段仍在识别（未 releaseFirst），此时立刻说第二句，不能被 busy 吞掉。
		feedPcm(0.09, 4);
		feedPcm(0.03, 2);
		feedPcm(0.001, 15);
		await settle();
		check("上一轮识别未完时，第二段已入队而非丢弃", engine.pendingCount, 2);

		releaseFirst();
		await settle();
		check("两段按顺序全部输出 onFinal", finals, ["第一句", "第二句"]);

		// reset()：清空缓冲并使在途识别结果自废。
		feedPcm(0.09, 4);
		check("reset 前处于说话态", engine.inSpeech, true);
		engine.reset();
		check("reset 后退出说话态", engine.inSpeech, false);
		check("reset 后预录缓冲已清空", engine.preRollSamples, 0);

		// bargeMode：底噪不上漂、7 帧收尾、且 >=750ms 触发段内提前探针（不中断录音）。
		const peeks = [];
		const bargeEngine = new HttpAsrEngine({
			language: "zh-CN",
			maxSegmentMs: 15000,
			recognize: async () => "完整插话",
			onBargeCheck: (blob, meta) => peeks.push({ size: blob.size, meta }),
		});
		await bargeEngine.start();
		bargeEngine.setBargeMode(true);
		const floorBefore = bargeEngine.noiseFloor;
		// 弱环境音（rms ≈ 0.015）在播报期不触发起音与探针
		feedPcm(0.022, 12);
		check("播报期弱环境音不触发起音", bargeEngine.inSpeech, false);
		check("播报期弱环境音不触发提前探针", peeks.length, 0);
		// 正常音量近场插话（rms ≈ 0.042，约 1.1s）可轻松触发起音与提前探针
		feedPcm(0.06, 18);
		check("播报期底噪冻结不上漂", bargeEngine.noiseFloor <= floorBefore, true);
		check("播报期段内提前探针已触发", peeks.length >= 1, true);
		check("提前探针触发时仍在录音（未打断用户后半句）", bargeEngine.inSpeech, true);
		feedPcm(0.001, 7); // 7 帧即收尾（常规档要 14 帧）
		check("播报期 7 帧静音即收尾", bargeEngine.inSpeech, false);

		engine.stop();
		bargeEngine.stop();
	} finally {
		Date.now = savedNow;
		if (savedNavDesc) Object.defineProperty(globalThis, "navigator", savedNavDesc);
		else delete globalThis.navigator;
		globalThis.AudioContext = savedCtx;
	}
}

// ── 3. TurnGate：静默耗时补偿 ─────────────────────────────────────────────
console.log("── 3. TurnGate 静默耗时补偿 ──");
{
	const delays = [];
	const gate = new TurnGate({
		silenceMs: 500,
		setTimer: (_cb, delay) => {
			delays.push(delay);
			return delays.length;
		},
		clearTimer: () => {},
	});
	gate.push("第一句");
	check("不传补偿时保持完整 500ms", delays.at(-1), 500);
	gate.reset();
	gate.push("第二句", { elapsedSilenceMs: 350 });
	check("传入 350ms 已静默时长 → 剩余 150ms", delays.at(-1), 150);
	gate.reset();
	gate.push("第三句", { elapsedSilenceMs: 900 });
	check("已静默超过阈值时夹到 80ms 边界", delays.at(-1), 80);
}

// ── 4. Controller：纯叫停词不送 LLM，提前探针秒停 TTS ────────────────────
console.log("── 4. Controller 播报期插话行为 ──");
{
	const map = new Map();
	globalThis.localStorage = {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
	};
	let cancels = 0;
	const controller = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-barge-test", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 500, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	controller.engine = {
		wanted: true,
		epoch: 1,
		start() { this.wanted = true; },
		stop() { this.wanted = false; },
		reset() {},
		setWakeMode() {},
		setBargeMode() {},
		recognize: async () => "停一下",
	};
	controller.speaker.cancel = () => { cancels += 1; };
	controller.machine.send(EVENTS.START);
	controller.machine.send(EVENTS.WAKE);
	controller.machine.send(EVENTS.AGENT_MESSAGE);
	controller.speaker.onStart("这是一段很长的播报内容。");
	controller.recordSpokenChunk("这是一段很长的播报内容。", 0);
	controller.bargeArmUntil = 0;

	await controller.handleFinal("停一下");
	check("纯叫停词「停一下」立即取消播报", cancels, 1);
	check("纯叫停词切回 ACTIVE 态", controller.machine.get(), STATES.ACTIVE);
	check("纯叫停词不进 TurnGate（避免 LLM 回复「已停止，请说」）", controller.turnGate.text, "");

	// 段内提前探针秒停 TTS，随后同一句纯叫停词收尾也不进 TurnGate
	controller.machine.send(EVENTS.AGENT_MESSAGE);
	controller.bargeArmUntil = 0;
	await controller.handleBargeCheck(new Blob([new Uint8Array(100)]), { epoch: 1 });
	check("段内提前探针取消播报", cancels, 2);
	check("段内提前探针切回 ACTIVE", controller.machine.get(), STATES.ACTIVE);
	await controller.handleFinal("停一下");
	check("紧随提前探针的纯叫停词收尾仍被抑制", controller.turnGate.text, "");
	await controller.handleFinal("帮我打开D盘");
	check("紧随打断的真实指令正常进入 TurnGate", controller.turnGate.text, "帮我打开D盘");
	controller.dispose();
}

// ── 5. SenseVoice worker：多段 VAD 均补起音 + setConfig 去重 ──────────────
console.log("── 5. SenseVoice worker 多段起音补偿与 setConfig 缓存 ──");
{
	const sr = 16000;
	const seconds = 4;
	const total = sr * seconds;
	const wavBuf = Buffer.alloc(44 + total * 2);
	wavBuf.write("RIFF", 0, "ascii");
	wavBuf.writeUInt32LE(36 + total * 2, 4);
	wavBuf.write("WAVE", 8, "ascii");
	wavBuf.write("fmt ", 12, "ascii");
	wavBuf.writeUInt32LE(16, 16);
	wavBuf.writeUInt16LE(1, 20);
	wavBuf.writeUInt16LE(1, 22);
	wavBuf.writeUInt32LE(sr, 24);
	wavBuf.writeUInt32LE(sr * 2, 28);
	wavBuf.writeUInt16LE(2, 32);
	wavBuf.writeUInt16LE(16, 34);
	wavBuf.write("data", 36, "ascii");
	wavBuf.writeUInt32LE(total * 2, 40);
	// 类语音波形通过 speech-gate
	for (let i = 0; i < total; i += 1) {
		const t = i / sr;
		const env = Math.sin(2 * Math.PI * 3 * t) > 0 ? 0.3 : 0.02;
		const v = env * Math.sin(2 * Math.PI * 180 * t) + 0.05 * Math.sin(2 * Math.PI * 900 * t);
		wavBuf.writeInt16LE(Math.round(v * 30000), 44 + i * 2);
	}

	const decodedLengths = [];
	let setConfigCalls = 0;
	const fakeSherpa = {
		Vad: class {
			constructor() { this.q = []; this.done = false; }
			reset() { this.q = []; this.done = false; }
			acceptWaveform() {
				if (!this.done) {
					this.done = true;
					this.q.push({ start: 16000, samples: new Float32Array(8000) });
					this.q.push({ start: 48000, samples: new Float32Array(8000) });
				}
			}
			isEmpty() { return this.q.length === 0; }
			front() { return this.q[0]; }
			pop() { this.q.shift(); }
			flush() {}
		},
		OfflineRecognizer: class {
			setConfig() { setConfigCalls += 1; }
			createStream() {
				return {
					acceptWaveform({ samples }) { decodedLengths.push(samples.length); },
				};
			}
			decode() {}
			getResult() { return { text: "测试一句" }; }
		},
	};
	const transcribe = createSensevoiceTranscriber({
		paths: { model: "m", tokens: "t", vad: "v" },
		shortUtteranceSeconds: 3,
		vadOnsetPaddingSeconds: 0.3,
		speechGate: { enabled: false },
	}, fakeSherpa);
	transcribe(wavBuf, "zh");
	transcribe(wavBuf, "zh");
	check("相同语言重复调用只触发一次 setConfig", setConfigCalls, 1);
	// 两段都应该从 8000 扩到 8000 + 4800 = 12800
	check("第一段 VAD 补了起音前缓冲", decodedLengths[0], 12800);
	check("第二段 VAD 也补了起音前缓冲", decodedLengths[1], 12800);
}

// ── 6. 联合润色路由 + 低推理开销选择 ─────────────────────────────────────
console.log("── 6. 联合润色路由与快速模型选择 ──");
{
	let calls = 0;
	const workers = [
		{ id: "general", label: "壹号", description: "总控调度" },
		{ id: "coder", label: "小码", description: "写代码改脚本" },
	];
	const ctx = {
		logger: { warn() {} },
		get: (name) => {
			if (name === "llm") {
				return {
					stream: async function* () {
						calls += 1;
						yield { type: "text-delta", text: '{"worker":"coder","polished":"帮我优化一下脚本。","task":"优化脚本性能"}' };
					},
				};
			}
			return undefined;
		},
	};
	const res = await polishAndRouteUtterance(ctx, { polish: { style: "clean", fallback: true }, routing: { timeoutMs: 4000 } }, "嗯 那个 帮我优化一下脚本", workers, { provider: "p", model: "m" });
	check("联合润色路由只调 1 次 LLM", calls, 1);
	check("联合结果选对专家", res.worker, "coder");
	check("联合结果带润色正文", res.polished, "帮我优化一下脚本。");
	check("联合结果带任务描述", res.task, "优化脚本性能");

	// prepareCall 自动下压 reasoningEffort 且未显式指定时将 deepseek-reasoner 切到 deepseek-chat
	const preparedModels = [];
	const preparedEfforts = [];
	const fastCtx = {
		get: (name) => {
			if (name === "agentDefaultModel") return { currentSelection: () => ({ provider: "deepseek", model: "deepseek-reasoner" }) };
			if (name === "llm") {
				return {
					stream: async function* () {},
					prepareCall: async (cfg, _signal, configure) => {
						preparedModels.push(cfg.model);
						const controls = configure({ temperature: cfg.temperature }, { reasoning: { efforts: [{ id: "low" }, { id: "high" }] } });
						preparedEfforts.push(controls.reasoningEffort);
						return {
							config: { ...cfg, ...controls },
							stream: async function* () {
								yield { type: "text-delta", text: "好的。" };
							},
						};
					},
				};
			}
			return undefined;
		},
	};
	const routeInfo = resolveRoute(fastCtx, { polish: { provider: "", model: "" } });
	const textOut = await streamLlmText(fastCtx, routeInfo, { system: "s", userText: "u", timeoutMs: 2000 });
	check("未显式指定时 reasoner 优先借用 deepseek-chat", preparedModels[0], "deepseek-chat");
	check("prepareCall 自动选择最低 reasoningEffort", preparedEfforts[0], "low");
	check("streamLlmText 正常返回文本", textOut, "好的。");

	// 7. 模糊回声拦挡 & 混合回声剥离 & 短跟进免 LLM 快通道
	const spoken = [{ text: "好的，我马上帮你查一下基因数据。", at: Date.now() }];
	check("同音单字误差回声被 detectEcho 拦下", detectEcho("马山帮你查一下基因数据", spoken).echo, true);
	const mixed = stripMixedEcho("我马上帮你查一下基因数据，换成hg38看看", spoken);
	check("混合回声剥离前缀保留用户插话", mixed, { stripped: true, text: "换成hg38看看" });

	let fastCalls = 0;
	const fastFollowupCtx = {
		logger: { warn() {} },
		get: (name) => (name === "llm" ? { stream: async function* () { fastCalls += 1; } } : undefined),
	};
	const fastRes = await polishAndRouteUtterance(fastFollowupCtx, { polish: { style: "clean", fallback: true }, routing: { timeoutMs: 4000 } }, "详细说说", workers, { provider: "p", model: "m" });
	check("纯跟进短句走快通道 0 次 LLM 调用", fastCalls, 0);
	check("纯跟进短句直接落 general", fastRes.worker, "general");
}

// ── 7. AEC 模块：NLMS 线性抵消 + 双讲保护 + 尾音衰减闸 ──────────────────
console.log("── 7. AEC 模块（NLMS + 尾音衰减闸 + 动态门限）──");
{
	let now = 50_000;
	const aec = new AcousticEchoCanceller({ now: () => now, filterLength: 32, mu: 0.35 });

	// 构造 2400 样本随机参考音频，模拟 6 样本延迟、0.55 衰减的房间回声。
	const N = 2400;
	const ref = new Float32Array(N);
	let seed = 42;
	const rand = () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return (seed / 0x7fffffff) * 2 - 1;
	};
	for (let i = 0; i < N; i += 1) ref[i] = rand() * 0.25;
	const mic = new Float32Array(N);
	for (let i = 6; i < N; i += 1) mic[i] = ref[i - 6] * 0.55;

	aec.feedReference(ref, 16000);
	let lastRes = null;
	// 分块跑 NLMS 让权重收敛
	for (let off = 0; off < N; off += 400) {
		lastRes = aec.cancelLinearEcho(mic.subarray(off, off + 400), 16000);
	}
	const inRms = Math.sqrt(mic.subarray(N - 400).reduce((s, v) => s + v * v, 0) / 400);
	const outRms = Math.sqrt(lastRes.samples.reduce((s, v) => s + v * v, 0) / 400);
	check("NLMS 成功启用线性抵消", lastRes.applied, true);
	check("NLMS 显著降低回声残留 RMS（>50%）", outRms < inRms * 0.5, true);
	check("NLMS 统计到正向 ERLE(dB)", aec.erleDb > 3, true);

	// 播报期间学习回声包络，抬高动态插话门限但不封死正常人声
	aec.notifyPlaybackStart();
	for (let i = 0; i < 10; i += 1) aec.processFrame(null, 16000, 0.004, 0.03);
	check("播报期学习回声包络抬升动态插话门限", aec.bargeThreshold(0.004) > 0.03 && aec.bargeThreshold(0.004) <= 0.048, true);

	// 播报结束进入自适应尾音衰减闸
	aec.notifyPlaybackEnd();
	now += 300; // 硬保护期内（< 850ms）
	check("硬保护期内回声被抑制", aec.processFrame(null, 16000, 0.004, 0.025).suppress, true);
	now += 700; // 1000ms（进入自适应衰减窗），若仍有余响（0.02 > 0.01）继续抑制
	check("自适应衰减窗内余响未消继续抑制", aec.processFrame(null, 16000, 0.004, 0.02).suppress, true);
	// 连续 3 帧安静后自动放开
	aec.processFrame(null, 16000, 0.004, 0.003);
	aec.processFrame(null, 16000, 0.004, 0.003);
	const released = aec.processFrame(null, 16000, 0.004, 0.003);
	check("连续 3 帧安静后尾音闸自动解除", released.suppress === false && released.guardActive === false, true);

	// 近场大声抢话破闸
	aec.notifyPlaybackStart();
	aec.notifyPlaybackEnd();
	now += 200;
	const bt = aec.processFrame(null, 16000, 0.004, 0.12);
	check("近场大声抢话立即破闸放行", bt.suppress, false);
	check("破闸计数 +1", aec.inspect().breakthroughs, 1);
}

// ── 8. 日常通用对话规则库（含时间/日期/专家/状态/复述动态回复）──────────
console.log("── 8. 日常通用对话规则库 ──");
{
	const fixedNow = new Date(2026, 11, 14, 15, 30, 0); // 2026-12-14 15:30 星期一
	const ctx = {
		now: fixedNow,
		lastAnswer: "分析已经完成，发现了两个致病突变。",
		workers: [
			{ id: "general", label: "壹号" },
			{ id: "genetic", label: "小因 · 基因分析" },
			{ id: "pathology", label: "小理 · 病理分析" },
		],
		pendingDelegations: 2,
	};
	check("查时间 0ms 规则命中", classifySmallTalk("现在几点了", ctx)?.reply, "现在是15点30分。");
	check("查日期 0ms 规则命中", classifySmallTalk("今天几号", ctx)?.reply, "今天是2026年12月14日，星期一。");
	check("查星期 0ms 规则命中", classifySmallTalk("今天星期几", ctx)?.reply, "今天是星期一，12月14日。");
	check("查星期口语变体命中（今天是星期几啊？）", classifySmallTalk("今天是星期几啊？", ctx)?.reply, "今天是星期一，12月14日。");
	check("查明天日期命中", classifySmallTalk("明天几号", ctx)?.reply, "明天是12月15日，星期二。");
	check("查专家列表命中", classifySmallTalk("有哪些专家", ctx)?.reply.includes("小因"), true);
	check("查当前状态命中", classifySmallTalk("现在忙吗", ctx)?.reply.includes("2个专家任务"), true);
	check("复述上一句命中", classifySmallTalk("再说一遍", ctx)?.reply, "分析已经完成，发现了两个致病突变。");
	check("日常称赞命中", classifySmallTalk("真棒呀")?.id, "praise");
	check("日常稍等命中", classifySmallTalk("稍等一下")?.id, "wait_a_sec");
	check("日常确认理解命中", classifySmallTalk("明白了")?.id, "ack_casual");
	check("复杂语义不误触发规则库", classifySmallTalk("现在几点帮我查一下基因突变", ctx), null);
}

// ── 9. 防环境音误打断 + 专家路由防截断 + 工单确认不误杀 ────────────────────
console.log("── 9. 抗环境音打断、专家路由与工单确认闭环 ──");
{
	// 9a) AEC 回声包络不被播放前静音帧锁死
	let now = 80_000;
	const aec = new AcousticEchoCanceller({ now: () => now });
	aec.notifyPlaybackStart();
	// 模拟 SAPI5 启动前 5 帧安静底噪，再进入真实扬声器回声（0.035）
	for (let i = 0; i < 5; i += 1) aec.processFrame(null, 16000, 0.003, 0.002);
	for (let i = 0; i < 12; i += 1) aec.processFrame(null, 16000, 0.003, 0.035);
	check("AEC 回声包络不被静音前导帧锁死", aec.echoRmsEma > 0.025, true);
	check("AEC 动态打断门限高于扬声器回声且不封死正常插话", aec.bargeThreshold(0.003) >= 0.035 && aec.bargeThreshold(0.003) <= 0.048, true);

	// 9b) 英文环境噪声幻觉不打断，但改口意图词放行
	check("英文幻觉 Yeah. 不够格打断", isBargeWorthy("Yeah.", [], {}).worthy, false);
	check("英文幻觉 Okay. 不够格打断", isBargeWorthy("Okay.", [], {}).worthy, false);
	check("改口意图词「换一个」够格打断", isBargeWorthy("换一个", [], {}).worthy, true);
	check("改口意图词归类为 intent 而非纯叫停 cue", bargeCueKind("换一个"), "intent");
	check("纯叫停词「停一下」归类为 cue", bargeCueKind("停一下"), "cue");

	// 9c) 联合润色路由必须给足 maxTokens（>=1024）防止思考模型截断，且失败时按点名专家兜底
	const workers = [
		{ id: "general", label: "壹号 · 通用", description: "总控" },
		{ id: "pathology", label: "小理 · 病理分析", description: "病理切片分析" },
		{ id: "genetic", label: "小因 · 基因分析", description: "基因组学分析" },
	];
	let seenMaxTokens = 0;
	const tokenCheckCtx = {
		logger: { warn() {} },
		get: (name) => (name === "llm" ? {
			stream: async function* (req) {
				seenMaxTokens = req.maxTokens;
				yield { type: "text-delta", text: '{"worker":"pathology","task":"重新分析工作目录下的病理切片"}' };
			},
		} : undefined),
	};
	const routed = await polishAndRouteUtterance(
		tokenCheckCtx,
		{ polish: { style: "clean", fallback: true }, routing: { timeoutMs: 5000 } },
		"叫病理分析专家重新分析工作目录下的切片",
		workers,
		{ provider: "deepseek-account", model: "deepseek-flash" },
	);
	check("联合润色路由给足 maxTokens >= 1024", seenMaxTokens >= 1024, true);
	check("联合润色路由正确派给 pathology", routed.worker, "pathology");
	check("LLM 空输出/异常时按明确点名兜底 pathology", inferWorkerByMention("你叫病理切片专家病理分析专家", workers), "pathology");
	check("未点名专家时兜底 general", inferWorkerByMention("帮我随便聊两句", workers), "general");

	// 9d) 工单朗读刚结束的 2.8s 窗口内，用户说「确认」绝不能被当成「确认吗」的 2 字尾音回声吞掉
	const delegated = [];
	const bargeModes = [];
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: true, workers, reportPollMs: 60000 },
			confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60 },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-root", steer: true, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 50, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
		io: {
			route: async () => ({ worker: "pathology", task: "重新分析切片", via: "llm" }),
			delegate: async (workerId, task) => {
				delegated.push({ workerId, task });
				return { ok: true, jobId: "j-1", workerId };
			},
		},
	});
	ctrl.engine = {
		wanted: true,
		start() { this.wanted = true; },
		stop() { this.wanted = false; },
		reset() {},
		setWakeMode() {},
		setBargeMode(v) { bargeModes.push(v); },
	};
	ctrl.speaker.speak = async () => {
		ctrl.aec.notifyPlaybackStart();
		ctrl.aec.notifyPlaybackEnd({ interrupted: false });
		return { spoken: true, reason: "stub" };
	};
	ctrl.machine.send(EVENTS.START);
	ctrl.machine.send(EVENTS.WAKE);
	// 验证 THINKING 态也启用 bargeMode 防环境音误打断
	ctrl.machine.send(EVENTS.COMMAND);
	check("THINKING 态启用 bargeMode 抗环境音", bargeModes.at(-1), true);
	ctrl.machine.send(EVENTS.ERROR); // 回 ACTIVE
	// 发起专家指令 → 出工单 → 播报结束仍在 2.8s 窗口内 → 用户立刻答「确认」
	await ctrl.runCommand("让病理专家重新分析切片");
	check("已生成 pathology 待确认工单", ctrl.pendingWorkOrder?.workerId, "pathology");
	check("播报刚结束处于 2.8s postSpeech 窗内", ctrl.aec.inPostSpeechWindow(), true);
	await ctrl.handleFinal("确认");
	await new Promise((r) => setTimeout(r, 90));
	check("工单确认不被 2 字尾音回声吞掉并成功派单", delegated, [{ workerId: "pathology", task: "重新分析切片" }]);
	ctrl.dispose();
}

// ── 10. 防自停与防播报尾音回声混入用户插话（真实会话回放）────────────────
console.log("── 10. 防自停与打断后播报尾音回声剥离 ──");
{
	const now = Date.now();
	const poemSpoken = [{ text: "床前明月光，疑是地上霜，举头望明月，低头思故乡。", at: now }];
	const workSpoken = [{ text: "活儿是干不完的，可你自己垮了，更没人干。", at: now }];
	const reportSpoken = [{ text: "小报写文档，报告、总结、调研这些。", at: now }];
	const dateSpoken = [{ text: "你说得对，取个日期去占专家，确实浪费。", at: now }];
	const chatSpoken = [{ text: "那我起个头：今天都忙什么了？", at: now }];

	// 10a) 无标点尾音粘连剥离：纯残渣直接归空丢弃，真插话保留干净正文
	check("庭亭举头望明月 → 剥掉尾音后残渣归空丢弃", stripMixedEcho("庭亭举头望明月。", poemSpoken, { strictTail: true }), { stripped: true, text: "" });
	check("停一下举头望明月 → 剥掉尾音保留叫停词", stripMixedEcho("停一下举头望明月", poemSpoken, { strictTail: true, keepShort: (t) => bargeCueKind(t) !== "" }), { stripped: true, text: "停一下" });
	check("举头望明月帮我查基因突变 → 剥掉前缀尾音保留真指令", stripMixedEcho("举头望明月帮我查基因突变", poemSpoken, { strictTail: true }), { stripped: true, text: "帮我查基因突变" });
	check("我活儿是干不完的 → 剥掉尾音后单字残渣归空丢弃", stripMixedEcho("我活儿是干不完的。", workSpoken, { strictTail: true }), { stripped: true, text: "" });
	check("几个头今天都忙什么了 → 剥掉尾音后归空丢弃", stripMixedEcho("几个头今天都忙什么了？", chatSpoken, { strictTail: true }), { stripped: true, text: "" });

	// 10b) 同音错字回声与连续回声子串：播报期不自停，ACTIVE 期不入队
	check("同音回声「总结表研这些」不触发打断", isBargeWorthy("总结表研这些。", reportSpoken, {}).reason, "echo-ish");
	check("双字同音回声「取各日期去战」不触发打断", isBargeWorthy("取各日期去战。", dateSpoken, {}).reason, "echo-ish");
	check("同音回声「取各日期去战」被 detectEcho 拦截", detectEcho("取各日期去战。", dateSpoken).echo, true);
	check("连续回声「庭亭举头望明月」被 detectEcho 拦截", detectEcho("庭亭举头望明月。", poemSpoken).echo, true);
	// 负向对照：正常无关插话绝不被误杀
	check("正常插话「帮我查一下基因突变」不被误杀", isBargeWorthy("帮我查一下基因突变", poemSpoken, {}).worthy, true);
	check("正常插话「帮我查一下基因突变」不是回声", detectEcho("帮我查一下基因突变", poemSpoken).echo, false);

	// 10c) 控制器闭环：onChunk 刷新回声库 + 播报期同音回声不自停 + 纯叫停词触发 reset/muteFor 排空 SAPI5 尾音
	let cancels = 0;
	let resetCount = 0;
	const muteCalls = [];
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-echo-loop", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 500, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	ctrl.engine = {
		wanted: true,
		start() { this.wanted = true; },
		stop() { this.wanted = false; },
		reset() { resetCount += 1; },
		clearPreRoll() {},
		muteFor(ms) { muteCalls.push(ms); },
		setWakeMode() {},
		setBargeMode() {},
	};
	ctrl.speaker.cancel = () => { cancels += 1; };
	ctrl.machine.send(EVENTS.START);
	ctrl.machine.send(EVENTS.WAKE);
	ctrl.machine.send(EVENTS.AGENT_MESSAGE);
	ctrl.bargeArmUntil = 0;
	// 模拟长播报逐句 onChunk 触发
	ctrl.speaker.onChunk("小报写文档，报告、总结、调研这些。", 2);
	ctrl.speaker.onChunk("床前明月光，疑是地上霜，举头望明月，低头思故乡。", 3);
	await ctrl.handleFinal("总结表研这些。");
	await ctrl.handleFinal("庭亭举头望明月。");
	check("播报期同音与尾音回声不引发自停", cancels, 0);
	check("播报期仍在 SPEAKING", ctrl.machine.get(), STATES.SPEAKING);
	// 真叫停词混带尾音：应剥离尾音、停播报、并排空 SAPI5 尾音缓冲，绝不把「举头望明月」入队
	const resetBefore = resetCount;
	await ctrl.handleFinal("停一下举头望明月");
	check("混带尾音的「停一下」成功停播报", cancels, 1);
	check("切回 ACTIVE", ctrl.machine.get(), STATES.ACTIVE);
	check("纯叫停触发 reset 排空段缓冲", resetCount > resetBefore, true);
	check("纯叫停触发短时 muteFor 截断 SAPI5 取消尾音", muteCalls.some((ms) => ms >= 300), true);
	check("尾音「举头望明月」没有进入 TurnGate", ctrl.turnGate.pending, false);
	ctrl.dispose();
}

// ── 11. 防只听半句话就抢答（说话中顺延提交 + 半句宽限 + 合理静默补偿）────
console.log("── 11. 防只听半句话就抢答 ──");
{
	// 11a) TurnGate：用户仍在开口（shouldDefer=true）时绝不截断半句话
	let busy = true;
	const committed = [];
	const scheduled = [];
	const gate = new TurnGate({
		silenceMs: 500,
		deferMs: 250,
		shouldDefer: () => busy,
		onCommit: (payload) => committed.push(payload),
		setTimer: (cb, delay) => {
			scheduled.push({ cb, delay });
			return scheduled.length;
		},
		clearTimer: () => {},
	});
	gate.push("让病理分析专家");
	// 首次定时到点时用户正开口说下半句（busy=true）→ 必须顺延，不能提交半句
	scheduled.at(-1).cb();
	check("用户仍在说话时 TurnGate 顺延不提交半句", committed.length, 0);
	check("顺延定时器为 250ms", scheduled.at(-1).delay, 250);
	// 下半句到达后用户说完（busy=false）→ 拼成完整一句再提交
	gate.push("把工作目录下的切片重新分析一下");
	busy = false;
	scheduled.at(-1).cb();
	check("下半句并入后完整提交一整句", committed.map((c) => c.text), ["让病理分析专家把工作目录下的切片重新分析一下"]);

	// 11b) Controller：半句宽限判定 + 不再把 500ms 压成 80ms
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-half-sentence", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 500, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	ctrl.engine = { wanted: true, inSpeech: false, loudFrames: 0, pendingCount: 0, start() {}, stop() {}, reset() {}, setWakeMode() {}, setBargeMode() {} };
	ctrl.machine.send(EVENTS.START);
	ctrl.machine.send(EVENTS.WAKE);
	check("悬空短语「分析专家。」判定为可能未说完", ctrl.isLikelyIncompleteFragment("分析专家。"), true);
	check("连词结尾「帮我查一下然后」判定为可能未说完", ctrl.isLikelyIncompleteFragment("帮我查一下然后"), true);
	check("完整闲聊「你好」不加半句宽限", ctrl.isLikelyIncompleteFragment("你好"), false);
	check("工单确认「确认」不加半句宽限", ctrl.isLikelyIncompleteFragment("确认"), false);
	check("完整问句「今天天气怎么样？」不加半句宽限", ctrl.isLikelyIncompleteFragment("今天天气怎么样？"), false);

	// 传入真实 ASR 耗时（100ms）：完整句仍至少保留 >=325ms（不再被 700ms hangover 压成 80ms）
	const beforePush = Date.now();
	ctrl.pushFragment("帮我重新分析一下工作目录下的那张切片", { endedAt: beforePush - 100 });
	const remainComplete = (ctrl.turnGate.deadline ?? 0) - beforePush;
	check("完整句保留充足静音窗（>=300ms）", remainComplete >= 300, true);
	ctrl.turnGate.reset();

	// 悬空半句「分析专家。」自动获得额外宽限（>=850ms）
	const beforeIncomplete = Date.now();
	ctrl.pushFragment("分析专家。", { endedAt: beforeIncomplete - 100 });
	const remainIncomplete = (ctrl.turnGate.deadline ?? 0) - beforeIncomplete;
	check("悬空半句「分析专家。」获得额外停顿宽限（>=850ms）", remainIncomplete >= 850, true);
	ctrl.dispose();
}

// ── 12. 拼音级同音回声拦截（防「会话里干」→「绘画里干」播报中途自停）────────
console.log("── 12. 拼音级同音回声拦截 ──");
{
	const now = Date.now();
	const spoken = [
		{ text: "再把这件事作为一条任务发到那位专家的会话里，它收到后就在自己的会话里干。", at: now },
		{ text: "正在查询基因分析的任务状态。", at: now },
	];
	// Turn 501 → 502 真机原句回放
	check("多字同音回声「绘画里干。」被 detectEcho 拦截", detectEcho("绘画里干。", spoken).echo, true);
	check("多字同音回声「绘画里干。」被 isBargeWorthy 判 echo-ish", isBargeWorthy("绘画里干。", spoken, {}).reason, "echo-ish");
	check("多字同音回声「人物装态」被 isBargeWorthy 判 echo-ish", isBargeWorthy("人物装态", spoken, {}).reason, "echo-ish");
	check("多字同音回声「机因分西」被 detectEcho 拦截", detectEcho("机因分西", spoken).echo, true);
	check("同音前缀混录「绘画里干帮我查切片」剥离前缀保留真指令", stripMixedEcho("绘画里干帮我查切片", spoken, { strictTail: true }), { stripped: true, text: "帮我查切片" });
	// 负向对照：完全无关的 4 字真插话绝不被拼音引擎误杀
	check("无关 4 字真插话「换个话题」放行", isBargeWorthy("换个话题", spoken, {}).worthy, true);
	check("无关长句「帮我打开下载目录」不是回声", detectEcho("帮我打开下载目录", spoken).echo, false);

	// 控制器播报态验证：「绘画里干。」绝不能引发自停或进 TurnGate
	let cancels = 0;
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-pinyin-barge", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 500, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	ctrl.engine = { wanted: true, start() {}, stop() {}, reset() {}, setWakeMode() {}, setBargeMode() {} };
	ctrl.speaker.cancel = () => { cancels += 1; };
	ctrl.machine.send(EVENTS.START);
	ctrl.machine.send(EVENTS.WAKE);
	ctrl.machine.send(EVENTS.AGENT_MESSAGE);
	ctrl.bargeArmUntil = 0;
	ctrl.speaker.onChunk("它收到后就在自己的会话里干。", 1);
	await ctrl.handleFinal("绘画里干。");
	check("播报中「绘画里干。」不触发自停", cancels, 0);
	check("播报中「绘画里干。」后仍保持 SPEAKING", ctrl.machine.get(), STATES.SPEAKING);
	check("「绘画里干。」未进入 TurnGate", ctrl.turnGate.pending, false);
	ctrl.dispose();
}

// ── 13. 底层信号级回音相减（时间轴对齐 + 双通 NLMS + 双讲保人声 + 截断）────
console.log("── 13. 底层信号级回音相减 ──");
{
	const SR = 16000;
	const N = SR * 2; // 2 秒 16kHz 音频
	// 生成类似语谱包络的宽带伪语音参考信号（多频谐波 + 音节包络 + 伪随机纹理）
	let seed = 1337;
	const rand = () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return (seed / 0x7fffffff) * 2 - 1;
	};
	const ref = new Float32Array(N);
	for (let i = 0; i < N; i += 1) {
		const t = i / SR;
		const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.2 * t) * Math.cos(2 * Math.PI * 1.1 * t);
		ref[i] = env * (0.14 * Math.sin(2 * Math.PI * 240 * t) + 0.08 * Math.sin(2 * Math.PI * 680 * t) + 0.16 * rand());
	}

	// (A) 纯回声场景：扬声器经 85ms (1360 样本) 延迟 + 多径房间混响进入麦克风
	const delaySamp = 1360; // 85ms @ 16kHz
	const micPureEcho = new Float32Array(N);
	for (let i = 0; i < N; i += 1) {
		let v = rand() * 0.0015;
		if (i >= delaySamp) v += ref[i - delaySamp] * 0.58;
		if (i >= delaySamp + 38) v += ref[i - delaySamp - 38] * 0.22;
		if (i >= delaySamp + 96) v -= ref[i - delaySamp - 96] * 0.11;
		micPureEcho[i] = v;
	}

	const aec = new AcousticEchoCanceller();
	const t0 = 100_000;
	aec.scheduleReference(ref, SR, { startedAtMs: t0, playbackRate: 1 });
	const pureRes = aec.subtractEchoFromSegment(micPureEcho, SR, t0, 0.003);
	check("纯回声段成功执行信号级相减", pureRes.applied, true);
	check("延迟估计精准命中 85ms（误差 <= 4ms）", Math.abs(pureRes.delayMs - 85) <= 4, true);
	check("纯回声段 ERLE 抑制 >= 12 dB", pureRes.erleDb >= 12, true);
	check("纯回声段相减后直接判 droppedAsEcho 丢弃", pureRes.droppedAsEcho, true);

	// (B) 双讲插话场景：前半段纯回声，后半段用户大声插话（mic = user + echo）
	const userVoice = new Float32Array(N);
	const micDoubleTalk = new Float32Array(N);
	for (let i = 0; i < N; i += 1) {
		let u = 0;
		if (i >= SR * 1.0 && i < SR * 1.85) {
			const t = i / SR;
			const uEnv = 0.7 + 0.3 * Math.sin(2 * Math.PI * 5.1 * t);
			u = uEnv * (0.28 * Math.sin(2 * Math.PI * 330 * t + 0.4) + 0.16 * Math.sin(2 * Math.PI * 910 * t) + 0.10 * rand());
		}
		userVoice[i] = u;
		micDoubleTalk[i] = micPureEcho[i] + u;
	}
	const dtRes = aec.subtractEchoFromSegment(micDoubleTalk, SR, t0, 0.003);
	check("双讲插话段成功执行信号级相减", dtRes.applied, true);
	check("双讲插话段绝不被当成纯回声丢弃", dtRes.droppedAsEcho, false);
	// 验证前半段回声被大幅扣除，同时后半段用户人声波形高度保真
	let firstHalfOrig = 0;
	let firstHalfClean = 0;
	for (let i = delaySamp; i < SR; i += 1) {
		firstHalfOrig += micDoubleTalk[i] * micDoubleTalk[i];
		firstHalfClean += dtRes.samples[i] * dtRes.samples[i];
	}
	check("双讲前半段纯回声能量降低 > 85%", firstHalfClean < firstHalfOrig * 0.15, true);
	let dotU = 0;
	let normU = 1e-9;
	let normC = 1e-9;
	for (let i = SR; i < Math.floor(SR * 1.85); i += 1) {
		dotU += userVoice[i] * dtRes.samples[i];
		normU += userVoice[i] * userVoice[i];
		normC += dtRes.samples[i] * dtRes.samples[i];
	}
	const voiceCorr = dotU / Math.sqrt(normU * normC);
	check("双讲后半段用户人声波形高度保真（相关性 > 0.80）", voiceCorr > 0.80, true);

	// (C) 打断截断：truncateReference 清掉未播放的未来参考样本
	aec.truncateReference(t0 + 500);
	const afterCut = aec.extractTimeline(t0 + 600, 1600);
	let afterCutMax = 0;
	for (let i = 0; i < afterCut.length; i += 1) {
		if (Math.abs(afterCut[i]) > afterCutMax) afterCutMax = Math.abs(afterCut[i]);
	}
	check("打断后未来参考波形被截断清零", afterCutMax, 0);
	check("SAPI5 语速映射合理", [mapRateToSapi(1), mapRateToSapi(1.5), mapRateToSapi(0.5)], [0, 4, -4]);
}

// ── 14. 专家桌宠防提前下线（长任务活跃续期 + busyAgents 实时兜底）──────────
console.log("── 14. 专家桌宠防提前下线 ──");
{
	const handlers = new Map();
	const mockCtx = {
		on(ev, cb) {
			const set = handlers.get(ev) ?? new Set();
			set.add(cb);
			handlers.set(ev, set);
			return () => set.delete(cb);
		},
		emit(ev, ...args) {
			for (const cb of handlers.get(ev) ?? []) cb(...args);
		},
		get: () => undefined,
		logger: { info() {}, warn() {} },
	};

	let resolveIdle = null;
	const pathologyAgent = {
		id: "session-voice-worker-pathology",
		status: "idle",
		followup() {
			this.status = "running";
			mockCtx.emit("agent/assistant-stream", { agent: this, frame: { type: "start" } });
		},
		whenIdle() {
			return new Promise((r) => {
				resolveIdle = r;
			});
		},
	};
	const hub = createDelegationHub(mockCtx, { routing: { jobTimeoutMs: 90 } }, {
		workers: [{ id: "pathology", label: "小理 · 病理分析", sessionId: "session-voice-worker-pathology", agent: pathologyAgent }],
	});

	hub.submit("pathology", "重新分析切片文件");
	// 持续在 90ms 超时窗内发送工具/流式心跳（总耗时 160ms > jobTimeoutMs=90ms）
	await new Promise((r) => setTimeout(r, 40));
	mockCtx.emit("session/event", { id: "session-voice-worker-pathology" }, { type: "tool/call", data: { name: "bash" } });
	await new Promise((r) => setTimeout(r, 40));
	mockCtx.emit("agent/assistant-stream", { agent: pathologyAgent, frame: { type: "chunk", chunk: { type: "text-delta", text: "切片分析已完成。" } } });
	await new Promise((r) => setTimeout(r, 40));

	// 此时已超过 120ms (> jobTimeoutMs=90ms)，因为专家仍在活跃工作，绝不能提前下线
	const midState = hub.state();
	const midAct = projectActivities([{ id: "pathology", label: "小理 · 病理分析" }], midState.activeJobs.concat(midState.busyAgents), Date.now());
	check("活跃长任务超过单窗时长仍保持在途", midState.activeJobs.length, 1);
	check("活跃长任务桌宠持续处于忙碌态", midAct.workers[0].busy, true);

	// 正常收尾
	mockCtx.emit("agent/assistant-stream", { agent: pathologyAgent, frame: { type: "end", outcome: { kind: "committed" } } });
	pathologyAgent.status = "idle";
	resolveIdle?.();
	await new Promise((r) => setTimeout(r, 140));
	const finalReport = hub.queue.after(0).reports[0];
	check("活跃长任务最终正常完成（不被误判超时）", finalReport?.ok, true);

	// 即使没有委托在途任务，只要底层专家 agent 正在跑（例如用户在专家会话里直接发消息），桌宠也要显示忙碌
	pathologyAgent.status = "running";
	const directState = hub.state();
	const directAct = projectActivities([{ id: "pathology", label: "小理 · 病理分析" }], directState.activeJobs.concat(directState.busyAgents), Date.now());
	check("非委托运行中的专家由 busyAgents 兜底显示忙碌", directAct.workers[0].busy, true);
	pathologyAgent.status = "idle";
	const idleState = hub.state();
	const idleAct = projectActivities([{ id: "pathology", label: "小理 · 病理分析" }], idleState.activeJobs.concat(idleState.busyAgents), Date.now());
	check("专家真正空闲后桌宠下线", idleAct.workers[0].busy, false);
	hub.dispose();
}

// ── 15. 语音确认快响应 + 确认后语音回执 + SQLite 任务列表/进度查询 ──────────
console.log("── 15. 语音确认快响应与 SQLite 任务查询 ──");
{
	// (A) 语音确认：不关断麦克风、自动切短句灵敏档、说「确认」立刻提交、派单后出声反馈
	const spoken = [];
	const delegated = [];
	let stopCalls = 0;
	let wakeModes = [];
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: {
				enabled: true,
				workers: [
					{ id: "general", label: "壹号", sessionId: "" },
					{ id: "pathology", label: "小理 · 病理分析", sessionId: "s-path" },
				],
			},
			confirm: { enabled: true, timeoutMs: 20000, template: "", maxTaskChars: 60 },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-confirm-fast", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 5000, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
		io: {
			route: async () => ({ worker: "pathology", task: "分析脑肿瘤切片", via: "llm" }),
			delegate: async (id, task) => {
				delegated.push([id, task]);
				return { ok: true, short: 7, openedSession: false };
			},
			taskRef: async (text) => {
				const q = parseTaskListQuery(text);
				if (q.kind === "list") {
					return {
						ok: true,
						kind: "list",
						found: true,
						total: 2,
						speech: renderProgressSpeech(
							{
								total: 2,
								items: [
									{ short: 7, workerId: "pathology", label: "小理 · 病理分析", task: "分析脑肿瘤切片", status: TASK_STATUS.RUNNING },
									{ short: 6, workerId: "genetic", label: "小因 · 基因分析", task: "整理基因突变数据", status: TASK_STATUS.USER_CONFIRMED },
								],
							},
							{ maxDetail: 5, includeTaskSnippet: true },
						),
					};
				}
				return { ok: true, kind: "none" };
			},
		},
	});
	ctrl.engine = {
		wanted: true,
		mutedUntil: 0,
		softMuted: false,
		start() { this.wanted = true; },
		stop() { stopCalls += 1; this.wanted = false; },
		reset() {},
		muteFor(ms) { this.mutedUntil = ms > 0 ? Date.now() + ms : 0; },
		setSoftMuted(v) { this.softMuted = v === true; if (!this.softMuted) this.mutedUntil = 0; },
		setWakeMode(v) { wakeModes.push(v); },
		setBargeMode() {},
	};
	ctrl.speaker = {
		speak: async (text) => {
			spoken.push(String(text));
			return { spoken: true, reason: "local-wav" };
		},
		cancel() {},
	};
	ctrl.machine.state = STATES.ACTIVE;

	await ctrl.runCommand("让病理专家分析脑肿瘤切片");
	check("旁白播报热静音不关断麦克风流", stopCalls, 0);
	check("等待确认期间自动切到灵敏短句 VAD 档", wakeModes.at(-1), true);
	// silenceMs 设成 5000ms，验证说「确认」时立刻提交而不傻等 5 秒
	ctrl.pushFragment("确认");
	await settle();
	check("等待确认期说「确认」立刻触发派单（零额外等待）", delegated.length, 1);
	check("确认完成后恢复常规 VAD 档", wakeModes.at(-1), false);
	check("确认派单后给用户播报任务号语音回执", spoken.at(-1)?.includes("任务7") && spoken.at(-1)?.includes("病理分析"), true);

	// (B) SQLite 任务列表与任务进度查询
	check("查询 sqlite 任务列表和进度命中 list", parseTaskListQuery("查询sqlite中的任务列表和任务进度").kind, "list");
	check("查询 sqlite 自动含已完成历史任务", parseTaskListQuery("查询sqlite中的任务列表和任务进度").includeConfirmed, true);
	check("有哪些任务命中 list", parseTaskListQuery("有哪些任务").kind, "list");
	check("有任务吗命中 list 且不被闲聊规则库吞掉", parseTaskListQuery("有任务吗").kind === "list" && classifySmallTalk("有任务吗") === null, true);
	check("新建派单指令不被误拦截为列表查询", parseTaskListQuery("帮我把切片分析任务派给病理专家").kind, "none");
	check("带具体编号的查询让路给单任务 parseTaskRef", parseTaskListQuery("任务6怎么样了").kind, "none");

	const beforeListSpoken = spoken.length;
	await ctrl.handleTurnCommit({ text: "查询sqlite中的任务列表和任务进度", reason: "silence" });
	check("控制器直查 SQLite 任务列表并语音播报", spoken.length > beforeListSpoken, true);
	check("播报内容含具体任务号与已确认状态", spoken.at(-1)?.includes("任务7") && spoken.at(-1)?.includes("已确认完成"), true);
	ctrl.dispose();
}

// ── 16. 规则库/任务列表长播报支持实时语音与单击打断 ────────────────────────
console.log("── 16. 规则库/任务列表长播报可打断 ──");
{
	let bargeModes = [];
	let cancels = 0;
	let finishSpeak = null;
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-aside-barge", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 500, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	ctrl.engine = {
		wanted: true,
		mutedUntil: 0,
		start() { this.wanted = true; },
		stop() { this.wanted = false; },
		reset() {},
		clearPreRoll() {},
		muteFor(ms) { this.mutedUntil = Date.now() + ms; },
		setWakeMode() {},
		setBargeMode(v) { bargeModes.push(v); },
	};
	ctrl.speaker = {
		speak: () => new Promise((resolve) => { finishSpeak = resolve; }),
		cancel() {
			cancels += 1;
			finishSpeak?.({ spoken: true, reason: "cancelled" });
			finishSpeak = null;
		},
	};
	ctrl.machine.state = STATES.ACTIVE;

	// ① 启动一条规则库长内容播报：麦不断、不静音、进 bargeMode
	const longRuleSpeech = "直接说出需求就行，专业分析我会派给对应专家，播报时说停一下可以随时打断，完成后我会向您逐条汇报结果。";
	const p1 = ctrl.speakAside(longRuleSpeech, { interruptible: true });
	ctrl.bargeArmUntil = 0;
	check("规则长播报启用 bargeMode", bargeModes.at(-1), true);
	check("规则长播报保持开麦未静音", ctrl.engine.mutedUntil, 0);

	// 回声片段绝不自打断
	await ctrl.handleFinal("专业分析我会派给对应专家");
	check("规则长播报中回声不触发自打断", cancels, 0);

	// 说「停一下」立即打断
	await ctrl.handleFinal("停一下");
	await p1;
	check("规则长播报说「停一下」立刻停播", cancels, 1);
	check("打断后退出 bargeMode", bargeModes.at(-1), false);
	check("纯叫停词不进 TurnGate", ctrl.turnGate.pending, false);

	// ② 规则长播报中说新指令：立刻停播并保留话头
	const p2 = ctrl.speakAside(longRuleSpeech, { interruptible: true });
	ctrl.bargeArmUntil = 0;
	await ctrl.handleFinal("帮我查一下任务三");
	await p2;
	check("规则长播报说新指令立刻停播", cancels, 2);
	check("新指令话头已进入 TurnGate", ctrl.turnGate.text.includes("任务三"), true);
	ctrl.turnGate.reset();

	// ③ 单击语音球（submitTurn）也能立刻打断规则长播报
	const p3 = ctrl.speakAside(longRuleSpeech, { interruptible: true });
	check("单击语音球立刻打断规则长播报", ctrl.submitTurn(), true);
	await p3;
	check("单击后 speaker.cancel 已调用", cancels, 3);
	ctrl.dispose();
}

// ── 17. 防死锁回归：Speaker.cancel 必须立刻解挂 WebAudio Promise，防止 AEC/麦克风卡死 ──
console.log("── 17. Speaker.cancel 防悬挂与状态恢复 ──");
{
	const origAudioCtx = globalThis.AudioContext;
	let stoppedCount = 0;
	let endedEvents = [];
	globalThis.AudioContext = class FakeAudioContext {
		constructor() {
			this.state = "running";
			this.destination = {};
		}
		async resume() { this.state = "running"; }
		async decodeAudioData() {
			return {
				sampleRate: 16000,
				duration: 2.0,
				numberOfChannels: 1,
				getChannelData: () => new Float32Array(32000),
			};
		}
		createBufferSource() {
			return {
				buffer: null,
				playbackRate: { value: 1 },
				onended: null,
				connect() {},
				disconnect() {},
				start() {},
				stop() {
					stoppedCount += 1;
					// 模拟真实情况：cancel() 在 stop() 前已把 onended 置空，不能靠 onended 回调
					if (typeof this.onended === "function") this.onended();
				},
			};
		}
	};
	try {
		const aec = new AcousticEchoCanceller();
		const speaker = new Speaker({
			getConfig: () => ({ tts: { engine: "browser", rate: 1, voice: "", localReady: false, httpReady: false }, language: "zh-CN" }),
			onPlaybackStart: () => aec.notifyPlaybackStart(),
			onPlaybackEnd: (info) => {
				endedEvents.push(info);
				aec.notifyPlaybackEnd(info);
			},
			onAudioReference: (samples, sr, meta) => aec.feedReference(samples, sr, meta),
			onAudioReferenceStop: (ts) => aec.truncateReference(ts),
		});
		const fakeBlob = { arrayBuffer: async () => new ArrayBuffer(16) };
		aec.notifyPlaybackStart();
		const playPromise = speaker.playAudioBlob(fakeBlob, 1, speaker.generation);
		await new Promise((r) => setTimeout(r, 20));
		speaker.cancel();
		// 关键断言：cancel() 后 playAudioBlob 必须在 50ms 内立刻 resolve，绝不悬挂！
		const resolvedFast = await Promise.race([
			playPromise.then(() => true),
			new Promise((r) => setTimeout(() => r(false), 120)),
		]);
		aec.notifyPlaybackEnd({ interrupted: true });
		check("Speaker.cancel 立刻 resolve 正在播放的 WebAudio Promise（不悬挂死锁）", resolvedFast, true);
		check("底层 AudioBufferSourceNode 已停止", stoppedCount, 1);
		check("打断后 aec.playbackActive 正确归零（不锁死 AEC）", aec.playbackActive, false);
		check("HttpAsrEngine.muteFor 设有 3000ms 硬上限防锁麦", (() => {
			const eng = new HttpAsrEngine({ language: "zh-CN" });
			eng.muteFor(60000);
			return eng.mutedUntil - Date.now() <= 3100;
		})(), true);
	} finally {
		globalThis.AudioContext = origAudioCtx;
	}
}

// ── 18. 端到端回归：唤醒后 ACTIVE 态 onPartial 不崩溃 + reset 后 pendingCount 绝不泄漏 ──
console.log("── 18. 唤醒后 ACTIVE 识别闭环与 pendingCount 防泄漏 ──");
{
	const texts = ["壹号", "现在几点了", "你是谁"];
	let recIndex = 0;
	const spoken = [];
	const segments = [];
	const errors = [];
	const ctrl = new VoiceController({
		ctx: { get: () => undefined, on: () => () => {}, effect: () => () => {} },
		config: {
			asr: { engine: "webspeech", httpReady: false, maxSegmentMs: 15000 },
			tts: { engine: "browser", rate: 1, voice: "" },
			language: "zh-CN",
			wake: { word: "壹号", aliases: [], ackEnabled: false, inlineCommand: true },
			sleep: { chime: false, idleTimeoutMs: 60000 },
			polish: { enabled: false },
			routing: { enabled: false, workers: [] },
			confirm: { enabled: false },
			answers: { questionTimeoutMs: 60000 },
			agent: { sessionId: "s-e2e-partial", steer: false, rootPreset: "none" },
			session: { mode: "persistent" },
			turn: { silenceMs: 40, echoGuard: true, barge: true, steerWhileThinking: true, bargeMinChars: 4 },
			tasks: { announce: false, confirmWindowMs: 600000 },
			smallTalk: { enabled: true },
		},
	});
	ctrl.speaker = {
		speak: async (text) => {
			spoken.push(String(text));
			return { spoken: true, reason: "local-wav" };
		},
		cancel() {},
		unlock() {},
	};
	// 用真实的 HttpAsrEngine 接上 controller 的 onPartial / onFinal / onError
	const realEngine = new HttpAsrEngine({
		language: "zh-CN",
		aec: ctrl.aec,
		recognize: async () => texts[recIndex++] ?? "",
		onPartial: (t) => ctrl.handlePartial(t),
		onFinal: (t, m) => ctrl.handleFinal(t, m),
		onSegment: (info) => segments.push(info),
		onError: (err) => errors.push(err),
	});
	realEngine.wanted = true;
	ctrl.engine = realEngine;
	ctrl.machine.state = STATES.STANDBY;
	realEngine.setWakeMode(true);

	const dummyBlob = new Blob([new Uint8Array(1200)], { type: "audio/wav" });
	const goodStats = { max: 0.12, min: 0.01, speechFrames: 4, preEncodedBlob: dummyBlob, durationMs: 600, endedAt: Date.now() };

	// ① 待机喊「壹号」唤醒到 ACTIVE
	await realEngine.onSegmentReady({ ...goodStats, epoch: realEngine.epoch });
	check("待机喊壹号成功唤醒到 ACTIVE", ctrl.machine.get(), STATES.ACTIVE);

	// ② ACTIVE 态第一句话：必须完整走完 onPartial -> recognize -> onFinal -> TurnGate -> smallTalk，绝不抛 ReferenceError
	await realEngine.onSegmentReady({ ...goodStats, epoch: realEngine.epoch });
	await new Promise((r) => setTimeout(r, 120));
	check("ACTIVE 态第一句话无任何报错", errors.length, 0);
	check("ACTIVE 态第一句话已正常播报规则库回复", spoken.length >= 1, true);
	check("识别完成后 pendingCount 精确归零", realEngine.pendingCount, 0);
	check("识别完成后 busy 为 false", realEngine.busy, false);

	// ③ 连续多次在途 reset()（切 epoch）后 pendingCount 绝不泄漏，不会触发 queue-full 锁死
	let releaseFirst = null;
	const slowEngine = new HttpAsrEngine({
		language: "zh-CN",
		recognize: async () => new Promise((r) => {
			if (!releaseFirst) {
				releaseFirst = () => r("旧片段");
			} else {
				r("新片段");
			}
		}),
		onSegment: (info) => segments.push(info),
	});
	const p1 = slowEngine.onSegmentReady({ ...goodStats, epoch: slowEngine.epoch });
	const p2 = slowEngine.onSegmentReady({ ...goodStats, epoch: slowEngine.epoch });
	const p3 = slowEngine.onSegmentReady({ ...goodStats, epoch: slowEngine.epoch });
	const p4 = slowEngine.onSegmentReady({ ...goodStats, epoch: slowEngine.epoch });
	await new Promise((r) => setTimeout(r, 10));
	slowEngine.reset(); // 切代：p2/p3/p4 进入 run() 时全部命中 segmentEpoch !== this.epoch 早退
	releaseFirst?.();
	await Promise.all([p1, p2, p3, p4]);
	check("多次 reset 切代后 pendingCount 必须归零（绝不泄漏）", slowEngine.pendingCount, 0);
	check("多次 reset 切代后 busy 为 false", slowEngine.busy, false);

	let afterResetRecognized = "";
	slowEngine.options.onFinal = (t) => { afterResetRecognized = t; };
	await slowEngine.onSegmentReady({ ...goodStats, epoch: slowEngine.epoch });
	check("reset 之后新片段不被 queue-full 丢弃，正常识别", afterResetRecognized, "新片段");

	// ④ 全状态调用 handlePartial 均不抛错
	let partialThrew = false;
	try {
		for (const st of [STATES.STANDBY, STATES.ACTIVE, STATES.THINKING, STATES.SPEAKING, STATES.SLEEPING]) {
			ctrl.machine.state = st;
			ctrl.handlePartial("（识别中…）");
		}
		ctrl.machine.state = STATES.ACTIVE;
		ctrl.asideSpeaking = true;
		ctrl.asideInterruptible = true;
		ctrl.patch({ partial: "正在播报规则长文本" });
		ctrl.handlePartial("（识别中…）");
	} catch {
		partialThrew = true;
	}
	check("全状态调用 handlePartial 均不抛错", partialThrew, false);
	check("可打断旁白期间 onPartial 不覆盖当前播报字幕", ctrl.snapshot.partial, "正在播报规则长文本");
	ctrl.dispose();
}

// ── 19. 审计加固回归：路由防护、头像缓存、TTS 中断、动态唤醒词与 AEC 快路径 ──
console.log("── 19. 审计加固回归（路由/缓存/TTS/动态唤醒词/AEC） ──");
{
	// (A) 路由 malformed URI 返回 400 invalid-uri + /asr/warm 16KB 体积限流
	let apiHandler = null;
	const fakeCtx = {
		get: (name) => name === "webServer" ? { register: (entry) => { apiHandler = entry.handler; return () => {}; } } : undefined,
		logger: () => ({ info() {}, warn() {}, error() {} }),
	};
	installApiRoutes(
		fakeCtx,
		normalizeConfig({}),
		() => ({ capabilities: {} }),
		null,
		null,
		{ remove: async () => ({ ok: true }) },
		null,
		{ status: () => ({ enabled: false }), warm: async () => ({ ok: true }) },
		{ getTask: () => null },
		null,
	);
	const invokeRoute = async (method, subPath, bodyBuf = null) => {
		const req = new EventEmitter();
		req.method = method;
		req.url = `${API_PREFIX}${subPath}`;
		req.headers = {};
		req.destroy = () => {};
		let statusCode = 0;
		let rawBody = "";
		const res = {
			writeHead(code) { statusCode = code; },
			end(data = "") { rawBody = Buffer.isBuffer(data) ? data.toString("utf8") : String(data); },
		};
		const done = apiHandler(req, res);
		queueMicrotask(() => {
			if (bodyBuf !== null) req.emit("data", bodyBuf);
			req.emit("end");
		});
		await done;
		return { statusCode, json: rawBody ? JSON.parse(rawBody) : null };
	};
	const badExpert = await invokeRoute("DELETE", "/experts/%E0%A4%A");
	check("非法百分号编码 /experts/:id 返回 400", badExpert.statusCode, 400);
	check("非法百分号编码错误码为 invalid-uri", badExpert.json?.error, "invalid-uri");
	const badTask = await invokeRoute("POST", "/tasks/%E0%A4%A/reply", Buffer.from("{}"));
	check("非法百分号编码 /tasks/:id/reply 返回 400", badTask.statusCode, 400);
	const hugeWarm = await invokeRoute("POST", "/asr/warm", Buffer.alloc(20 * 1024, 0x61));
	check("/asr/warm 超过 16KB 返回 413", hugeWarm.statusCode, 413);

	// (B) 头像内存缓存：同一白名单头像连续读取返回一致字节流
	let avatarHandler = null;
	const avatarCtx = {
		get: (name) => name === "webServer" ? { register: (entry) => { avatarHandler = entry.handler; return () => {}; } } : undefined,
		logger: () => ({ info() {}, warn() {}, error() {} }),
	};
	installAvatarRoutes(avatarCtx, API_PREFIX);
	const fetchAvatar = async (name) => {
		let code = 0;
		let body = null;
		await avatarHandler(
			{ method: "GET", url: `${API_PREFIX}/avatars/${name}.png` },
			{ writeHead(c) { code = c; }, end(b) { body = b; } },
		);
		return { code, body };
	};
	const av1 = await fetchAvatar("general");
	const av2 = await fetchAvatar("general");
	check("头像路由首读 200", av1.code, 200);
	check("头像路由缓存复读 200 且字节一致", av2.code === 200 && Buffer.isBuffer(av2.body) && av1.body.equals(av2.body), true);

	// (C) TTS cancel() 立即中止在途 /tts/local 请求且不回退浏览器朗读
	const origFetch = globalThis.fetch;
	const origAudio = globalThis.Audio;
	const origUrl = globalThis.URL;
	const origAudioCtx = globalThis.AudioContext;
	let fetchAborted = false;
	let synthSpoken = 0;
	const origSpeechSynth = globalThis.speechSynthesis;
	try {
		globalThis.AudioContext = class FakeAudioContextForLocalTts {
			constructor() { this.state = "running"; this.destination = {}; }
			async resume() {}
		};
		globalThis.speechSynthesis = {
			speak() { synthSpoken += 1; },
			cancel() {},
			getVoices: () => [],
		};
		globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				fetchAborted = true;
				reject(new DOMException("aborted", "AbortError"));
			});
		});
		const speaker = new Speaker({
			getConfig: () => ({ tts: { engine: "local", rate: 1, voice: "", localReady: true, httpReady: false }, language: "zh-CN" }),
		});
		const sp = speaker.speak("这是一段等待本地合成的话。");
		await new Promise((r) => setTimeout(r, 15));
		speaker.cancel();
		const res = await Promise.race([
			sp,
			new Promise((r) => setTimeout(() => r("timeout"), 150)),
		]);
		check("Speaker.cancel 立即中止在途 /tts/local fetch", fetchAborted, true);
		check("Speaker.cancel 后 speak 立刻结束不悬挂", res !== "timeout", true);
		check("Speaker.cancel 后不回退触发浏览器 speechSynthesis", synthSpoken, 0);

		// (D) HTMLAudioElement 兜底播放：cancel() 立即 resolve 且清理 activeFinish
		globalThis.AudioContext = undefined;
		globalThis.URL = { createObjectURL: () => "blob:test-audio", revokeObjectURL() {} };
		globalThis.Audio = class FakeHtmlAudio {
			constructor() {
				this.playbackRate = 1;
				this.duration = NaN;
				this.onended = null;
				this.onerror = null;
				this.onloadedmetadata = null;
			}
			play() { return Promise.resolve(); }
			pause() {}
		};
		const fallbackSpeaker = new Speaker({
			getConfig: () => ({ tts: { engine: "local", rate: 1, voice: "", localReady: true, httpReady: false }, language: "zh-CN" }),
		});
		const playP = fallbackSpeaker.playAudioBlob(new Blob([new Uint8Array(32)], { type: "audio/wav" }), 1, fallbackSpeaker.generation);
		await new Promise((r) => setTimeout(r, 15));
		fallbackSpeaker.cancel();
		const htmlResolved = await Promise.race([
			playP.then(() => true),
			new Promise((r) => setTimeout(() => r(false), 150)),
		]);
		check("HTMLAudioElement 兜底被 cancel 时立即 resolve", htmlResolved, true);
		check("HTMLAudioElement 兜底结束后 activeFinish 已清空", fallbackSpeaker.activeFinish, null);
	} finally {
		globalThis.fetch = origFetch;
		globalThis.Audio = origAudio;
		globalThis.URL = origUrl;
		globalThis.AudioContext = origAudioCtx;
		globalThis.speechSynthesis = origSpeechSynth;
	}

	// (E) 规则库动态助手名：自定义 wakeWord 时自动替换名称与称呼匹配
	check("规则库默认身份回复含壹号", classifySmallTalk("你是谁")?.reply, "我是壹号，你的语音助手。");
	check("规则库动态身份回复跟随 wakeWord", classifySmallTalk("你是谁", { wakeWord: "阿尔法" })?.reply, "我是阿尔法，你的语音助手。");
	check("规则库动态问候匹配自定义 wakeWord", classifySmallTalk("你好阿尔法", { wakeWord: "阿尔法" })?.reply, "你好，阿尔法在线，请说。");
	check("规则库动态致谢匹配自定义 wakeWord", classifySmallTalk("谢谢阿尔法", { wakeWord: "阿尔法" })?.reply, "不用客气。");

	// (F) AEC 长录音快路径：8 秒录音仅前 1 秒与参考音频重叠，跳过无回声尾段卷积且无损保留用户人声
	{
		const aec = new AcousticEchoCanceller();
		const sr = 16000;
		const t0 = Date.now() - 8500;
		const refLen = sr; // 1s reference
		const ref = new Float32Array(refLen);
		for (let i = 0; i < refLen; i += 1) {
			ref[i] = 0.25 * Math.sin((2 * Math.PI * 310 * i) / sr) + 0.15 * Math.cos((2 * Math.PI * 730 * i) / sr);
		}
		aec.feedReference(ref, sr, { startedAtMs: t0 });
		const recLen = sr * 8; // 8s recording
		const rec = new Float32Array(recLen);
		const delay = Math.round(0.04 * sr); // 40ms acoustic path delay
		let origHeadSq = 0;
		for (let i = 0; i < refLen && i + delay < recLen; i += 1) {
			const e = ref[i] * 0.6;
			rec[i + delay] += e;
			origHeadSq += e * e;
		}
		const origHeadRms = Math.sqrt(origHeadSq / refLen);
		// 2s..8s: pure user speech (non-overlapping tail)
		let origTailSq = 0;
		for (let i = sr * 2; i < recLen; i += 1) {
			const s = 0.22 * Math.sin((2 * Math.PI * 440 * i) / sr);
			rec[i] = s;
			origTailSq += s * s;
		}
		const origTailRms = Math.sqrt(origTailSq / (recLen - sr * 2));
		const startPerf = Date.now();
		const sub = aec.subtractEchoFromSegment(rec, sr, t0, 0.005);
		const elapsedMs = Date.now() - startPerf;
		let outHeadSq = 0;
		for (let i = delay; i < delay + refLen; i += 1) outHeadSq += sub.samples[i] * sub.samples[i];
		const outHeadRms = Math.sqrt(outHeadSq / refLen);
		let outTailSq = 0;
		for (let i = sr * 2; i < sub.samples.length; i += 1) outTailSq += sub.samples[i] * sub.samples[i];
		const outTailRms = Math.sqrt(outTailSq / (sub.samples.length - sr * 2));
		check("AEC 长录音快路径执行完成且未误杀整段", sub.applied && !sub.droppedAsEcho, true);
		check("AEC 重叠头段回声被显著抵消", outHeadRms < origHeadRms * 0.5, true);
		check("AEC 长录音 8s 耗时可控 (< 300ms)", elapsedMs < 300, true);
		check("AEC 快路径无损保留非重叠尾段用户人声", outTailRms >= origTailRms * 0.95, true);
	}
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} ≠ ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("\n全部通过 ✓");
