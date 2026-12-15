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

import { asrStatus, tasks as fetchTasks } from "./runtime.js";
import { bargeMinChars, BARGE_CUES, BARGE_INTENTS } from "./barge-policy.js";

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
export function setController(controller) {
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
			 * 下限）听「小凤」，短片段被静默丢掉。探针必须能主动触发这条路径。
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
export function getController() {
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
export function clearController() {
	current = null;
	if (typeof globalThis !== "undefined" && "__xfvDebug" in globalThis) {
		delete globalThis.__xfvDebug;
	}
}
