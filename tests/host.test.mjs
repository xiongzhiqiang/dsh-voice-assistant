/** 宿主半纯函数的快速自检（不依赖 DSH 运行时）。 */
import { normalizeConfig, clientConfig } from "../lib/config.js";
import { quickClean, looksLikeRewrite, STYLE_PROMPTS } from "../lib/polish.js";
import { ensureSessionNotArchived, ensureSessionNonBlank, attachSessionToWorkspace } from "../lib/identity.js";
import { normalizeWorkers, workerTargets, DEFAULT_WORKERS } from "../lib/workers.js";
import { parseRouteOutput } from "../lib/router.js";
import { mountAgentPreset, composeAgentScope } from "../lib/agent.js";
import { createReportQueue, deterministicSummary, formatReportSpeech, parseReportAfter, condenseArtifacts, countArtifacts, hasPaths, redactPaths } from "../lib/report.js";
import { createDelegationHub } from "../lib/delegation.js";
import { createTaskStore } from "../lib/task-store.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)}`}`);
};

// ── 配置归一化 ────────────────────────────────────────────────────────
const empty = normalizeConfig(undefined);
check("默认唤醒词", empty.wake.word, "壹号");
check("默认休眠", empty.sleep.idleTimeoutMs, 60000);
check("默认 ASR 引擎", empty.asr.engine, "auto");
check("别名剔除唤醒词本身", normalizeConfig({ wake: { word: "壹号", aliases: ["壹号", "一号"] } }).wake.aliases, ["一号"]);

const messy = normalizeConfig({
	wake: { word: "  壹号  ", aliases: "一号" },
	language: "",
	sleep: { idleTimeoutMs: "500", keepWakeWord: "true" },
	asr: { engine: "HTTP", http: { baseURL: "http://x/v1/", apiKey: "k" } },
	tts: { engine: "BROWSER", rate: 9 },
	polish: { style: "nope", timeoutMs: 999999 },
	session: { mode: "weird" },
	ui: { accent: "red", position: "top" },
});
check("唤醒词去空白", messy.wake.word, "壹号");
check("空语言兜底", messy.language, "zh-CN");
check("休眠下界夹取", messy.sleep.idleTimeoutMs, 5000);
// V2.4.2 起默认 true；「字符串 true」仍不算布尔，落回**新默认值** true。
// 再补一条显式 false，确认「用户能关掉」没被默认值吃掉。
check("字符串 true 不算布尔（落回默认 true）", messy.sleep.keepWakeWord, true);
check("显式 false 能关掉常听", normalizeConfig({ sleep: { keepWakeWord: false } }).sleep.keepWakeWord, false);
check("默认常听唤醒词", empty.sleep.keepWakeWord, true);
check("引擎大小写归一", messy.asr.engine, "http");
check("语速上界夹取", messy.tts.rate, 2);
check("风格非法兜底", messy.polish.style, "clean");
check("润色超时上界（V2.6 由 30000 收到 15000）", messy.polish.timeoutMs, 15000);
// V2.6 需求「缩减润色时间」的落点：默认值本身也收了（8000 → 5000）。
// ⚠️ 这是**天花板不是耗时** —— 真机实测往返 0.3–0.9s，调小只在模型挂住时生效。
check("润色超时默认 5 秒（V2.6，实测往返 0.3–0.9s）", normalizeConfig({}).polish.timeoutMs, 5000);
check("会话模式兜底（默认常驻）", messy.session.mode, "persistent");
check("强调色非法兜底", messy.ui.accent, "#2f6bff");
check("位置非法兜底", messy.ui.position, "bottom-right");

// ── 密钥不外泄 ────────────────────────────────────────────────────────
const withKeys = normalizeConfig({
	asr: { engine: "http", http: { baseURL: "http://a/v1", apiKey: "SECRET-ASR" } },
	tts: { engine: "http", http: { baseURL: "http://b/v1", apiKey: "SECRET-TTS" } },
});
const serialized = JSON.stringify(clientConfig(withKeys, { polishAvailable: true }));
check("下发配置不含 ASR 密钥", serialized.includes("SECRET-ASR"), false);
check("下发配置不含 TTS 密钥", serialized.includes("SECRET-TTS"), false);
check("下发配置标出 ASR 可用", clientConfig(withKeys).asr.httpReady, true);
check("非 persistent 模式统一下发为 persistent", clientConfig(withKeys).session.mode, "persistent");
check("requestedMode 回显用户原始请求", clientConfig(withKeys).session.requestedMode, "persistent");
check("默认人格非空", normalizeConfig({}).agent.persona.length > 0, true);
check("agent 默认 session 标识稳定", normalizeConfig({}).agent.sessionId, "session-voice-assistant-root-v2");

// ── 语音应答的归一化（**只做提问，不做工具审批**）────────────────────
//
// 范围是用户定的：工具审批（`approval/request`）放行的是有副作用的操作，
// 语音误听会造成真实损害，一律交回界面；提问只是"要一个信息"，可以语音答。
//
// 所以这里**断言 `approvalTimeoutMs` 不存在**：留着它等于告诉用户"开了就有
// 审批播报"，而实际上没有任何代码路径读它（它曾是死配置，已删）。
const answersDefault = normalizeConfig({}).answers;
check("提问窗口默认 60 秒", answersDefault.questionTimeoutMs, 60000);
check("提问窗口下界夹取（低于 5s 听不完问题）", normalizeConfig({ answers: { questionTimeoutMs: 100 } }).answers.questionTimeoutMs, 5000);
check("提问窗口上界夹取（高于 5min agent 干等）", normalizeConfig({ answers: { questionTimeoutMs: 9_999_999 } }).answers.questionTimeoutMs, 300000);
check("念问题前响提示音默认开", answersDefault.chime, true);
check("重复念问题默认开", answersDefault.repeatOnce, true);
check("不再下发审批窗口（本插件不做工具审批）", "approvalTimeoutMs" in answersDefault, false);
check(
	"客户端配置里的 answers 也只含提问字段",
	Object.keys(clientConfig(normalizeConfig({})).answers).sort(),
	["chime", "questionTimeoutMs", "repeatOnce"],
);

// ── 轮次判据的归一化 ──────────────────────────────────────────────────
//
// 这几个值决定"什么时候算用户说完了一轮"，是整个需求的核心旋钮。
// 归一化必须守住三条：默认 500ms（V2.6 双工）、越界夹取、以及
// **硬上限不得小于静音阈值**（否则静音判据永远轮不到，语义就反了
// —— 用户会在说话中途被反复提交）。
const turnDefault = normalizeConfig({}).turn;
check("完成判据默认 500ms（V2.6 双工）", turnDefault.silenceMs, 500);
check("回声抑制默认开", turnDefault.echoGuard, true);
check("思考中开麦默认开（V2.6 全双工）", turnDefault.steerWhileThinking, true);
check("播报期开麦默认开（V2.6 文本级打断）", turnDefault.barge, true);
check("单轮硬上限默认 5 分钟", turnDefault.maxTurnMs, 300000);

const turnTight = normalizeConfig({ turn: { silenceMs: "30000", maxTurnMs: 40000 } }).turn;
check("静音阈值可用字符串配置", turnTight.silenceMs, 30000);
check("硬上限大于静音阈值时原样保留", turnTight.maxTurnMs, 40000);

const turnClampLow = normalizeConfig({ turn: { silenceMs: 10 } }).turn;
check("静音阈值下界夹取（V2.6 下界已降到 0.5 秒）", turnClampLow.silenceMs, 500);
const turnClampHigh = normalizeConfig({ turn: { silenceMs: 99999999 } }).turn;
check("静音阈值上界夹取（太长等于永不提交）", turnClampHigh.silenceMs, 600000);

// 关键的语义保护：硬上限小于静音阈值时，必须被抬到 silenceMs + 5s。
const turnInverted = normalizeConfig({ turn: { silenceMs: 60000, maxTurnMs: 1000 } }).turn;
check("硬上限低于静音阈值时被抬高", turnInverted.maxTurnMs, 65000);
check("抬高的硬上限确实大于静音阈值", turnInverted.maxTurnMs > turnInverted.silenceMs, true);

const turnNonBool = normalizeConfig({ turn: { echoGuard: "false", steerWhileThinking: "false" } }).turn;
check("字符串 false 不算假（只认真布尔）", turnNonBool.echoGuard, true);
// V2.6 起 `steerWhileThinking` 默认**真**，所以字符串 "false" 也必须落到默认 `true`
// —— 这才是"只认真布尔"的真正判据（若实现改成"字符串也认"，这里会红）。
check("字符串 false 不算假：开麦仍取默认真", turnNonBool.steerWhileThinking, true);
const turnNonBoolBarge = normalizeConfig({ turn: { barge: "false" } }).turn;
check("字符串 false 不算假：barge 仍取默认真", turnNonBoolBarge.barge, true);

const turnOff = normalizeConfig({ turn: { echoGuard: false, steerWhileThinking: false, barge: false } }).turn;
check("回声抑制可显式关闭", turnOff.echoGuard, false);
check("思考中开麦可显式关闭（退回旧半双工）", turnOff.steerWhileThinking, false);
check("播报期开麦可显式关闭（退回旧的播报即关麦）", turnOff.barge, false);

// 下发到浏览器的白名单必须带上轮次配置，否则客户端只能用内置默认。
const clientTurn = clientConfig(normalizeConfig({ turn: { silenceMs: 20000 } })).turn;
check("下发配置包含轮次判据", clientTurn.silenceMs, 20000);
check("下发配置包含回声开关", clientTurn.echoGuard, true);
// 铁律 3：白名单漏挂一行 → `enabled !== false` 在 undefined 时**也成立**，
// 功能"看着正常"但开关静默失效。这两个开关必须真的下到客户端。
check("下发配置包含思考期开麦开关", clientTurn.steerWhileThinking, true);
check("下发配置包含播报期开麦开关", clientTurn.barge, true);
check("下发配置包含硬上限", clientTurn.maxTurnMs, 300000);

// ── V2.4.7 唤醒应答（喊到唤醒词后出声回一句）──────────────────────────
//
// 报障原文：「"hi，壹号"唤醒后，语音助手只在语音球面板上打字"我在，请说"，
// 没有播报语音。」根因是唤醒分支自 V1.0 起只 `notice()` + 提示音，
// **从不走 `speaker.speak()`** —— 属能力缺失。
//
// 这里钉**配置面**（归一化 + 下发 + 应急开关）；"客户端真的调了 speak"
// 由 `tests/client-core.test.mjs` 的唤醒应答回归钉住（两层各测各的）。
const wakeDefault = normalizeConfig({}).wake;
check("唤醒应答默认开", wakeDefault.ackEnabled, true);
check("唤醒应答文案有默认值", wakeDefault.ackText, "嗯，我在，您请说。");
// 只认真正的布尔：`"false"` 是常见的手写错误，不该被当成"要关掉"。
check("字符串 false 不算假（只认真布尔）", normalizeConfig({ wake: { ackEnabled: "false" } }).wake.ackEnabled, true);
check("可显式关闭（给不想被吵到的用户留退路）", normalizeConfig({ wake: { ackEnabled: false } }).wake.ackEnabled, false);
check("应答文案可自定义", normalizeConfig({ wake: { ackText: " 我在呢 " } }).wake.ackText, "我在呢");
check("应答文案留空白时回落默认（不能念空）", normalizeConfig({ wake: { ackText: "   " } }).wake.ackText, "嗯，我在，您请说。");
check("应答文案非字符串时回落默认", normalizeConfig({ wake: { ackText: 42 } }).wake.ackText, "嗯，我在，您请说。");

// 下发面：客户端要拿这两项才能决定"出声不出声、念哪句"。
const clientWake = clientConfig(normalizeConfig({ wake: { ackEnabled: false, ackText: "甲" } })).wake;
check("下发配置带上应答开关", clientWake.ackEnabled, false);
check("下发配置带上应答文案", clientWake.ackText, "甲");
check("下发配置仍带唤醒词与别名", [clientWake.word, clientWake.aliases.length], ["壹号", 5]);
// 「看到的」必须等于「听到的」：界面提示与朗读共用同一句文案，
// 两处各写一份必然漂移（改文案时漏一处，用户看到和听到的就不一样）。
check("应答文案长度够到回声防线下限（4 字）", wakeDefault.ackText.replace(/[^\p{Script=Han}a-z0-9]/giu, "").length >= 4, true);

// ── 需求①：可见性标注 + 全局记忆 ──────────────────────────────────────
//
// 需求原文是"把常驻会话隐藏"。DSH 里没有安全的隐藏机制（归档会让助手哑掉、
// subagent 标记会让会话连不上，见 lib/identity.js 的对照表），所以落点改成
// 两件不损坏功能的事：给常驻会话一个**可辨识的标注**，把**记忆**做成全局的。
// 下面钉的是这两件事的配置面与作用域行为。

// 标注：默认有值、可关（空串 = 不改名）。
check("常驻会话标注默认非空", normalizeConfig({}).session.label, "壹号 · 常驻助手");
// 「留空即关闭」必须真的能关掉 —— 早期用 text() 兜底会让空串被静默换成默认名，
// 于是配置里写的关闭开关形同虚设（注释承诺与实际行为不符）。
check("标注可显式关成空串（交回自动标题）", normalizeConfig({ session: { label: "" } }).session.label, "");
check("标注留空白也算关闭", normalizeConfig({ session: { label: "   " } }).session.label, "");
check("标注支持自定义", normalizeConfig({ session: { label: " 我的助手 " } }).session.label, "我的助手");
check("标注下发给客户端（面板要显示）", clientConfig(normalizeConfig({ session: { label: "甲" } })).session.label, "甲");

// 全局记忆：默认关闭（往全局提示注入文字有 token 代价，必须显式开）。
{
	const memoryDefault = normalizeConfig({}).memory;
	check("全局记忆默认关", memoryDefault.global, false);
	check("全局记忆正文默认空", memoryDefault.text, "");

	const memoryOff = normalizeConfig({ memory: { global: "true", text: "记得我是谁" } }).memory;
	check("字符串 true 不算真（只认真布尔）", memoryOff.global, false);

	const memoryOn = normalizeConfig({ memory: { global: true, text: "  记得我是谁  " } }).memory;
	check("全局记忆可显式打开", memoryOn.global, true);
	check("正文去空白", memoryOn.text, "记得我是谁");

	// 下发面：只给"有没有生效"的事实，**不给正文** ——
	// 浏览器里的配置全局是明文，记忆正文可能含用户私人上下文。
	const clientMemory = clientConfig(normalizeConfig({ memory: { global: true, text: "私密上下文-A" } }), { memoryActive: true }).memory;
	check("下发配置标记记忆已生效", clientMemory.active, true);
	check("下发配置保留开关状态", clientMemory.global, true);
	check("下发配置不含记忆正文（防泄漏到浏览器）", JSON.stringify(clientMemory).includes("私密上下文-A"), false);
	check("能力位标出 memoryActive", clientConfig(normalizeConfig({}), { memoryActive: true }).capabilities.memoryActive, true);
	check("未生效时能力位为假", clientConfig(normalizeConfig({}), {}).capabilities.memoryActive, false);
}

// ── 归档自愈：常驻会话绝不能躺在归档集合里 ────────────────────────────
//
// ## 为什么这条回归必须存在
//
// `workspaceRegistry.archivedSessionIds` 是**持久化**状态（`workspace.json`）。
// 本 profile 注册了 `ArchivedSessionGate`，它对每一轮 `agent/pre-step` 直接
// 返回 `{kind:"reject"}`；`dsh-agent-loop` 于是把这一轮记成
// `turn/end reason={"kind":"blocked"}` 并**不发起任何模型请求**。
//
// 而 `prompt()` 的原始返回是 `{"ok":true,"value":{"accepted":true}}` ——
// **提交是成功的**。所以现象是"提交成功、状态回弹、界面无报错、永远没回答"，
// 从客户端完全看不出问题。本项目实测复现过一次（清掉那条 id 后同一句指令
// 立刻从 `blocked` 变成 `completed` + `assistant/message`）。
//
// 这里钉的是"读一次、发现就摘掉"这个收敛行为本身，以及它的各种降级路径。

{
	/** 造一个能读能写的 workspaceRegistry 桩。 */
	const makeRegistry = (archived, options = {}) => {
		const state = { ids: archived.slice(), unarchiveCalls: 0 };
		const registry = {
			get archivedSessionIds() {
				return state.ids.slice();
			},
			unarchiveSession(id) {
				state.unarchiveCalls += 1;
				if (options.throwOnUnarchive === true) throw new Error("write-failed-模拟");
				state.ids = state.ids.filter((item) => item !== id);
				return Promise.resolve();
			},
		};
		if (options.noMethod === true) delete registry.unarchiveSession;
		return { registry, state };
	};

	// ① 正常路径：在归档集合里 → 摘掉，且只调一次 unarchiveSession。
	{
		const { registry, state } = makeRegistry(["session-other", "session-voice-assistant-root"]);
		const outcome = await ensureSessionNotArchived({ get: () => registry }, "session-voice-assistant-root", { attempts: 1 });
		check("自愈：识别出已归档", outcome.archived, false);
		check("自愈：报告已解除", outcome.lifted, true);
		check("自愈：原因码正确", outcome.reason, "unarchived");
		check("自愈：确实摘掉了", registry.archivedSessionIds.includes("session-voice-assistant-root"), false);
		check("自愈：不动别人的归档", registry.archivedSessionIds.includes("session-other"), true);
		check("自愈：只写一次", state.unarchiveCalls, 1);
	}

	// ② 幂等：不在集合里 → 不写。
	{
		const { registry, state } = makeRegistry(["session-other"]);
		const outcome = await ensureSessionNotArchived({ get: () => registry }, "session-voice-assistant-root", { attempts: 1 });
		check("自愈：未归档时不报告", outcome.archived, false);
		check("自愈：未归档时不写", state.unarchiveCalls, 0);
		check("自愈：未归档原因码", outcome.reason, "not-archived");
	}

	// ③ 服务缺席：有界重试后安静放弃，不抛异常。
	{
		const outcome = await ensureSessionNotArchived({ get: () => undefined }, "session-x", { attempts: 2, intervalMs: 1 });
		check("自愈：服务缺席时不抛异常", outcome.checked, false);
		check("自愈：服务缺席原因码", outcome.reason, "registry-unavailable");
	}

	// ④ 服务在、但没有 unarchive 方法 → 如实报告"仍被归档、摘不掉"。
	{
		const { registry } = makeRegistry(["session-x"], { noMethod: true });
		const outcome = await ensureSessionNotArchived({ get: () => registry }, "session-x", { attempts: 1 });
		check("自愈：缺方法时如实报告仍在归档", outcome.archived, true);
		check("自愈：缺方法时未解除", outcome.lifted, false);
		check("自愈：缺方法原因码", outcome.reason, "no-unarchive-method");
	}

	// ⑤ 写入抛异常 → 捕获、如实报告，不把启动带崩。
	{
		const { registry } = makeRegistry(["session-x"], { throwOnUnarchive: true });
		const outcome = await ensureSessionNotArchived({ get: () => registry }, "session-x", { attempts: 1 });
		check("自愈：写入失败时不抛异常", outcome.lifted, false);
		check("自愈：写入失败时如实报告仍在归档", outcome.archived, true);
		check("自愈：失败原因码带前缀", outcome.reason.startsWith("unarchive-failed:"), true);
	}

	// ⑥ 空 id：直接放弃（不误伤、不空写）。
	{
		const { registry, state } = makeRegistry(["session-x"]);
		const outcome = await ensureSessionNotArchived({ get: () => registry }, "   ", { attempts: 1 });
		check("自愈：空 id 不动作", outcome.checked, false);
		check("自愈：空 id 原因码", outcome.reason, "no-session-id");
		check("自愈：空 id 不写", state.unarchiveCalls, 0);
	}

	// ⑦ 时序：服务晚一点才上线 → 重试能等到（与 agentDefaultModel 同类坑）。
	{
		const { registry } = makeRegistry(["session-x"]);
		let seen = 0;
		const ctx = { get: () => (seen++ < 2 ? undefined : registry) };
		const outcome = await ensureSessionNotArchived(ctx, "session-x", { attempts: 5, intervalMs: 1 });
		check("自愈：能等晚到的服务", outcome.lifted, true);
	}

	// ⑧ 侧边栏可见性：ensureSessionNonBlank 写入平衡 1-based turn 空轮且幂等
	{
		const appended = [];
		const fakeAgent = {
			session: {
				snapshotEvents: () => appended.slice(),
				append: (type, data) => appended.push({ type, data }),
			},
		};
		const r1 = ensureSessionNonBlank(fakeAgent);
		check("非空白标记：首次写入 turn/start + turn/end", r1.marked === true && appended.length === 2 && appended[0].type === "turn/start" && appended[0].data.turn === 1 && appended[1].type === "turn/end" && appended[1].data.turn === 1, true);
		const r2 = ensureSessionNonBlank(fakeAgent);
		check("非空白标记：已有 turn/start 时幂等跳过", r2.marked === false && r2.alreadyNonBlank === true && appended.length === 2, true);
	}

	// ⑨ 工作区挂载：attachSessionToWorkspace 优先匹配 cwd 工作区且幂等
	{
		const attachedTo = [];
		const ws1 = { id: "ws-1", path: "D:\\work\\other", sessionIds: [], attachSession: async (sid) => { attachedTo.push(["ws-1", sid]); ws1.sessionIds.unshift(sid); } };
		const ws2 = { id: "ws-2", path: "D:\\work\\main", sessionIds: [], attachSession: async (sid) => { attachedTo.push(["ws-2", sid]); ws2.sessionIds.unshift(sid); } };
		const wsCtx = { get: (k) => k === "workspaceRegistry" ? { list: () => [ws1, ws2] } : undefined };
		const a1 = await attachSessionToWorkspace(wsCtx, "session-voice-worker-pathology-s1", "d:/work/main/", { attempts: 1 });
		check("工作区挂载：按归一化 cwd 匹配目标工作区", a1.attached === true && a1.workspaceId === "ws-2" && a1.alreadyAttached === false, true);
		const a2 = await attachSessionToWorkspace(wsCtx, "session-voice-worker-pathology-s1", "d:/work/main", { attempts: 1 });
		check("工作区挂载：已挂载时幂等跳过不重复写", a2.attached === true && a2.alreadyAttached === true && attachedTo.length === 1, true);
	}
}

// ── 规则清理 ──────────────────────────────────────────────────────────
check("去句首口癖", quickClean("嗯，帮我看下这个报错"), "帮我看下这个报错。");
check("去复读", quickClean("打开文件夹，打开文件夹"), "打开文件夹。");
check("补句号", quickClean("你好"), "你好。");
check("已有问号不动", quickClean("这个怎么改？"), "这个怎么改？");
check("不动句中代词", quickClean("这个东西很好用"), "这个东西很好用。");
check("空输入", quickClean("   "), "");
check("非字符串输入", quickClean(null), "");

// ── 润色跑偏检测 ──────────────────────────────────────────────────────
//
// 实测真机故障：口语转写里全是祈使句，模型很容易把"待校对文本"当成"对我
// 说的话"去执行 —— "用一句话介绍你自己"变成模型的自我介绍、
// "介绍一下深度求索"变成公司介绍。用户说完话，agent 收到的是模型
// 自己的回答而不是用户的指令，语义完全错位且极难定位。
// looksLikeRewrite 是兜底闸门：宁可退回规则清理（近似原话），
// 也不能把模型的回答当指令送进 agent。
check("正常校对不算跑偏", looksLikeRewrite("嗯 那个 帮我 看下 这个 报错", "帮我看下这个报错。"), false);
check("补标点不算跑偏", looksLikeRewrite("现在几点", "现在几点？"), false);
check("短句补标点不算跑偏", looksLikeRewrite("你好", "你好。"), false);
check("同音纠错不算跑偏", looksLikeRewrite("打开一号这个文件夹", "打开壹号这个文件夹。"), false);
check("模型自我介绍算跑偏", looksLikeRewrite("用一句话介绍你自己", "我是中文语音转写的校对器，负责把口语转写整理成通顺的书面表达。"), true);
check("扩写成公司介绍算跑偏", looksLikeRewrite("介绍一下深度求索", "深度求索是一家专注于人工智能技术研发的公司，主要做自然语言处理和深度学习相关的研究与应用。"), true);
check("对招呼作出回应算跑偏", looksLikeRewrite("你好", "你好，请问有什么可以帮你的吗？"), true);
check("定界符泄漏算跑偏", looksLikeRewrite("现在几点", "<<<现在几点？>>>"), true);
check("长度相近但换内容算跑偏", looksLikeRewrite("帮我看看这个报错是怎么回事", "深度学习模型的训练需要大量数据和算力"), true);
check("null 输入不崩且不算跑偏", looksLikeRewrite(null, "x"), false);
check("null 输出不算跑偏", looksLikeRewrite("你好", null), false);

// ── 定界符包裹：输入必须被降级为"引用材料" ────────────────────────────
// 提示词里声明了 <<< >>> 是待校对内容；缺了包裹，模型就会把原文当指令。
check("提示词声明了定界符语义", STYLE_PROMPTS.clean.includes("<<<") && STYLE_PROMPTS.clean.includes("不是对我说的话"), true);
check("提示词要求不回答原文的问题", STYLE_PROMPTS.clean.includes("绝不回答或执行它"), true);

// ── 两层架构：worker 归一化（V2.2：目录 JSON 是唯一真相源）────────────────
// 显式造 3 位目录专家（id 沿用旧默认），既验证"专家来自目录"，也让下游的
// 路由解析 / clientConfig 断言继续覆盖同一组 id，不必整体重写。
const expertDir = mkdtempSync(join(tmpdir(), "xfv-host-exp-"));
for (const [id, label, description, skills] of [
	["bioinfo", "小因 · 基因分析", "基因分析（体细胞突变检测与注释、变异临床分级）；并具备编程、调研写作、本机操作能力。", ["somatic-mutation-report"]],
	["pathologist", "小理 · 病理分析", "病理分析（切片读片、肿瘤细胞检测、分级）；并具备编程、调研写作、本机操作能力。", []],
	["protein-designer", "小蛋 · 蛋白设计", "蛋白设计（结合物设计、结构预测评估）；并具备编程、调研写作、本机操作能力。", []],
]) {
	writeFileSync(join(expertDir, `${id}.json`), JSON.stringify({
		id, label, description,
		persona: `你是${label}，具备编程、调研、本机操作能力。`,
		skills,
	}), "utf8");
}
const routingDefault = normalizeConfig({ routing: { expertDirs: [expertDir] } });
check("路由默认开启", routingDefault.routing.enabled, true);
check("花名册 = general 锚点 + 目录 3 位", routingDefault.routing.workers.length, 4);
check("general 恒在首位", routingDefault.routing.workers[0].id, "general");
check("general 指向根 agent", routingDefault.routing.workers[0].sessionId, "session-voice-assistant-root-v2");
check("general 是系统锚点、persona 为空（用内置 persona）", routingDefault.routing.workers[0].persona, "");
check("general 不带技能", routingDefault.routing.workers[0].skills, []);
check("目录专家 bioinfo 在列", routingDefault.routing.workers.some((w) => w.id === "bioinfo"), true);
check("目录专家 pathologist 在列", routingDefault.routing.workers.some((w) => w.id === "pathologist"), true);
check("目录专家 protein-designer 在列", routingDefault.routing.workers.some((w) => w.id === "protein-designer"), true);
check("目录专家有独立会话", routingDefault.routing.workers.find((w) => w.id === "pathologist").sessionId, "session-voice-worker-pathologist");
check("目录专家的人格原样保留", routingDefault.routing.workers.find((w) => w.id === "bioinfo").persona.includes("编程"), true);
check("目录专家声明的技能保留", routingDefault.routing.workers.find((w) => w.id === "bioinfo").skills, ["somatic-mutation-report"]);
check("每个 worker 都有 skills 字段（空数组也算）", routingDefault.routing.workers.every((w) => Array.isArray(w.skills)), true);
check("worker 都有描述（路由提示词要用）", routingDefault.routing.workers.every((w) => w.description !== ""), true);
check("代码里不再内置职能专家 coder", routingDefault.routing.workers.some((w) => w.id === "coder"), false);
check("代码里不再内置职能专家 researcher", routingDefault.routing.workers.some((w) => w.id === "researcher"), false);
check("代码里不再内置职能专家 operator", routingDefault.routing.workers.some((w) => w.id === "operator"), false);

const routingCustom = normalizeConfig({
	routing: {
		enabled: false,
		workers: [
			{ id: "pathologist", label: "病理专家改名" },
			{ id: "custom", label: "自定义专家", persona: "你是自定义专家。", description: "干自定义的事。" },
			{ id: "pathologist", label: "重复 id 应被忽略" },
			{ id: "", label: "空 id 应被忽略" },
		],
	},
});
check("路由可关闭", routingCustom.routing.enabled, false);
check("内联兜底 worker 的 label 生效", routingCustom.routing.workers.find((w) => w.id === "pathologist").label, "病理专家改名");
check("内联兜底不注入任何内置人格", routingCustom.routing.workers.find((w) => w.id === "pathologist").persona, "");
check("新 id 用兜底 sessionId", routingCustom.routing.workers.find((w) => w.id === "custom").sessionId, "session-voice-worker-custom");
check("漏配 general 会补上", routingCustom.routing.workers.some((w) => w.id === "general"), true);
check("重复 id 只留第一个", routingCustom.routing.workers.filter((w) => w.id === "pathologist").length, 1);

check("workerTargets 不泄漏 persona", workerTargets(routingDefault.routing.workers).every((t) => !("persona" in t)), true);
// 投喂三件套 = id（派单键）+ label（播报名）+ sessionId（投递目标）；description
// 是路由提示词与界面用的，多带一个字段不算泄漏（不含 persona 才是红线）。
check("workerTargets 带齐投喂三件套", workerTargets(routingDefault.routing.workers).find((t) => t.id === "pathologist"), {
	id: "pathologist",
	label: "小理 · 病理分析",
	sessionId: "session-voice-worker-pathologist",
	description: routingDefault.routing.workers.find((w) => w.id === "pathologist").description,
	skills: [],
});
// 需求①：专家"会做什么"必须下发到客户端 —— 用户要靠它判断该把话派给谁。
// 只下发 id/label 的话，界面上是一排看不懂的代号。
check("workerTargets 带描述（专家能力可见）", workerTargets(routingDefault.routing.workers).every((t) => typeof t.description === "string"), true);
check("基因分析专家的描述点明能力", /体细胞突变|变异/.test(workerTargets(routingDefault.routing.workers).find((t) => t.id === "bioinfo").description), true);

// clientConfig 白名单：路由段只下发投喂所需的字段。
const clientRouting = clientConfig(routingDefault, {}).routing;
check("客户端拿到路由开关", clientRouting.enabled, true);
check("客户端拿到 worker 清单", Array.isArray(clientRouting.workers) && clientRouting.workers.length, 4);
check("客户端 worker 无 persona", clientRouting.workers.every((w) => !("persona" in w)), true);
// 技能名要下发（面板要显示"这位专家掌握什么"），但**技能正文绝不外泄**。
check("客户端拿到各专家的技能名", clientRouting.workers.find((w) => w.id === "bioinfo").skills, ["somatic-mutation-report"]);
check("客户端配置不含技能正文", JSON.stringify(clientRouting).includes("AMP/ASCO/CAP"), false);
check("委托超时默认 5 分钟", routingDefault.routing.jobTimeoutMs, 300000);
// 需求③连带：路由降级会把临床/生医/科研指令落到壹号身上（它按设计不聊这类
// 话题），用户听到的是一句职责说明而不是真执行。冷启动首调实测约 6.0s，
// 所以默认超时必须**明显高于**它，留出余量。
// V2.6 由 10s 收到 8s（而不是需求里提的 6s）：8s 相对冷启动 6s 仍有 33% 余量，
// 6s 等于把"冷启动被当超时"这个已修过的缺陷原样搬回来。上限仍是 15s。
check("路由超时默认 8 秒（V2.6；冷启动实测约 6.0s，留 33% 余量）", routingDefault.routing.timeoutMs, 8000);
check("路由超时受上限夹取", normalizeConfig({ routing: { timeoutMs: 999999 } }).routing.timeoutMs, 15000);
check("路由超时受下限夹取", normalizeConfig({ routing: { timeoutMs: 1 } }).routing.timeoutMs, 2000);
check("委托超时下界夹取", normalizeConfig({ routing: { jobTimeoutMs: 100 } }).routing.jobTimeoutMs, 30000);
check("委托超时的上报间隔可配", normalizeConfig({ routing: { reportPollMs: 200 } }).routing.reportPollMs, 500);

// ── 两层架构：路由输出解析（三层防跑偏）────────────────────────────────
const known = routingDefault.routing.workers;
check("标准 JSON 直接解析", parseRouteOutput('{"worker":"pathologist","task":"写一份诊断"}', known, "原文"), { worker: "pathologist", task: "写一份诊断" });
check("剥掉代码块围栏", parseRouteOutput("```json\n{\"worker\":\"protein-designer\",\"task\":\"设计蛋白\"}\n```", known, "原文"), { worker: "protein-designer", task: "设计蛋白" });
check("前后带解释文字也能抠出 JSON", parseRouteOutput('好的，路由如下：{"worker":"bioinfo","task":"查突变"} 请查收', known, "原文"), { worker: "bioinfo", task: "查突变" });
check("未知 worker 落 general", parseRouteOutput('{"worker":"不存在的专家","task":"x"}', known, "原文"), { worker: "general", task: "x" });
check("task 空串回退原文", parseRouteOutput('{"worker":"pathologist","task":""}', known, "用户原话"), { worker: "pathologist", task: "用户原话" });
check("非 JSON 返回 null", parseRouteOutput("我认为应该交给编程专家处理。", known, "原文"), null);
check("空输出返回 null", parseRouteOutput("", known, "原文"), null);
check("null 输出返回 null", parseRouteOutput(null, known, "原文"), null);

// ── 需求③：不闲聊临床/生医/科研，被问起直说职责 ────────────────────────
//
// 这条需求有**两层**落点，缺一层就会破：persona 管"已经落到 general 的话
// 该怎么说"，路由清单管"压根别把这类话落到 general"。只改 persona 而
// 路由把临床问题判成"问答"送给壹号，它就只能自己硬聊 —— 正是要制止的行为。
{
	const { DEFAULT_PERSONA } = await import("../lib/agent.js");
	const general = DEFAULT_WORKERS.find((w) => w.id === "general");

	// ① persona 里有职责边界段。
	check("persona 含职责边界段", /职责边界/.test(DEFAULT_PERSONA), true);
	// 抓"不当聊天对象"这层意思 —— 被问起要直说职责，而不是拒绝执行。
	check("persona 点明不做这类话题的聊天对象", /临床、生物医学或科研话题的聊天对象/.test(DEFAULT_PERSONA), true);
	check("persona 要求直说职责", /直接说明你的职责/.test(DEFAULT_PERSONA), true);
	// 反面断言：绝不能让模型理解成"拒绝此类请求"。这类请求恰恰是本助手
	// 最该接的活（派给专家），写成拒绝就把核心功能砍了。
	check("persona 明确不要因为敏感就拒绝", /不要因为话题敏感就拒绝或敷衍/.test(DEFAULT_PERSONA), true);
	// 反向断言：绝不能让模型在没调工具时凭空承诺已派单；同时明确授予受控 delegate_task 权限。
	check("persona 不再用旧口头话术诱发假派单", /把任务派给/.test(DEFAULT_PERSONA), false);
	check("persona 改为可兑现的动作（请用户说明具体需求）", /请他说明具体要做什么/.test(DEFAULT_PERSONA), true);
	check("persona 仍保留输出形态约束", /输出形态约束/.test(DEFAULT_PERSONA), true);
	// V2.4.5：职责收窄。助手只理解/识别/分发/跟进/汇总，动手活归专家。
	check("persona 写明工作范围四件事", /工作范围/.test(DEFAULT_PERSONA) && /识别语义/.test(DEFAULT_PERSONA) && /汇总结果/.test(DEFAULT_PERSONA), true);
	check("persona 明令不操作文件/不生成报告/不调工具", /不操作文件或文件夹/.test(DEFAULT_PERSONA) && /不生成报告/.test(DEFAULT_PERSONA) && /不调用工具/.test(DEFAULT_PERSONA), true);
	check("persona 明确授予只读 query_tasks 权限并禁止听到任务就机械罗列", /query_tasks/.test(DEFAULT_PERSONA) && /不要一听到「任务」这个词就机械罗列所有任务/.test(DEFAULT_PERSONA), true);
	check("persona 明确授予专家新开活跃会话权限 open_expert_session", /open_expert_session/.test(DEFAULT_PERSONA) && /新开活跃会话/.test(DEFAULT_PERSONA), true);
	check("persona 明确授予专家任务投递权限 delegate_task 且禁止空口宣称已投递", /delegate_task/.test(DEFAULT_PERSONA) && /严禁在未调用 delegate_task/.test(DEFAULT_PERSONA), true);
	check("persona 不再宣称通用执行能力", /通用执行能力/.test(DEFAULT_PERSONA), false);
	check("persona 不再让助手直接调用工具", /需要执行操作时直接调用工具/.test(DEFAULT_PERSONA), false);
	check("general 描述不再把通用执行当卖点", /通用执行/.test(general.description), false);

	// ② 路由清单里的 general 描述也必须体现这层边界。
	check("general 描述写明临床/生医/科研不属聊天范围", /临床、生物医学、科研类/.test(general.description), true);
	check("general 描述引导有实质需求的归给专家", /归给对应专家/.test(general.description), true);
	// general 描述会喂给路由模型，别把"闲聊"这个诱因留在里面。
	check("general 描述不再把闲聊当卖点", /闲聊/.test(general.description), false);

	// ③ V2.2：专家 persona 完全由目录 JSON 提供，代码只做长度夹取、不再
	// 注入任何内置文案（旧的"念文件路径/概括口径"契约随内置专家一起删除）。
	const bioinfo = routingDefault.routing.workers.find((w) => w.id === "bioinfo");
	check("目录专家 persona 原样保留、不被代码改写", bioinfo.persona, "你是小因 · 基因分析，具备编程、调研、本机操作能力。");
	check("代码不再向专家 persona 注入播报口径", /念结论与文件路径/.test(bioinfo.persona), false);
}

// ── preset 挂载（坑十三：不带 preset 的 agent 没有文件/命令工具）──────
check("专家 preset 默认 standard", empty.agent.preset, "standard");
check("根 agent 的 rootPreset 默认 none（不挂工具）", empty.agent.rootPreset, "none");
check("rootPreset 可显式打开", normalizeConfig({ agent: { rootPreset: "standard" } }).agent.rootPreset, "standard");
check("rootPreset 与专家 preset 相互独立", normalizeConfig({ agent: { preset: "none", rootPreset: "standard" } }).agent, {
	...empty.agent,
	preset: "none",
	rootPreset: "standard",
});
check("preset 写 none 显式关闭", normalizeConfig({ agent: { preset: "none" } }).agent.preset, "none");
check("preset 非字符串回落默认", normalizeConfig({ agent: { preset: 42 } }).agent.preset, "standard");
{
	const calls = [];
	const fakePresets = {
		resolve: async (id) => ({ id: id ?? "standard" }),
		mount: async (agentCtx, id) => {
			calls.push({ agentCtx, id });
			return { id };
		},
	};
	const mounted = await mountAgentPreset({ get: () => fakePresets }, "standard");
	check("preset 挂载成功并记录 id", mounted, { mounted: true, id: "standard" });
	check("mount 收到解析后的 preset id", calls[0].id, "standard");
}
check("preset 写 none = 显式关闭", await mountAgentPreset({}, "none"), { mounted: false, reason: "off" });
check("preset 服务缺失可见降级", await mountAgentPreset({ get: () => undefined }, "standard"), {
	mounted: false,
	reason: "service-missing",
});
check("preset get 抛异常可见降级", (await mountAgentPreset({ get: () => { throw new Error("boom"); } }, "standard")).mounted, false);
check(
	"preset 服务缺方法可见降级",
	(await mountAgentPreset({ get: () => ({ resolve: async (id) => ({ id }) }) }, "standard")).reason,
	"service-incomplete",
);
{
	// composeAgentScope 现在是 async 且返回 preset 报告 —— ensurePersistentAgent
	// 的 setup 依赖 agent-loop await 它（回归点）。
	const out = await composeAgentScope(
		{ get: (name) => (name === "agentPresets" ? { resolve: async (id) => ({ id }), mount: async (_c, id) => ({ id }) } : undefined) },
		{ agent: { persona: "", preset: "standard" } },
	);
	check("composeAgentScope 返回 preset 挂载结果", out.preset, { mounted: true, id: "standard" });
}

// ── V1.3：派单 → 要点汇总 → 按完成先后汇报 ────────────────────────────
{
	const queue = createReportQueue({ limit: 5 });
	check("首帧 latest 只同步游标、不重放历史", queue.after("latest").reports.length, 0);
	const first = queue.push({ label: "阿码", summary: "写好了", ok: true, finishedAt: 1000 });
	const second = queue.push({ label: "阿研", summary: "调研完了", ok: true, finishedAt: 1001 });
	check("汇报按完成时间升序", queue.after(0).reports.map((row) => row.label), ["阿码", "阿研"]);
	check("游标落在最后一条完成时刻", queue.after(0).cursor, second.at);
	check("单调时刻保证第二条严格晚于第一条", second.at > first.at, true);
	check("无 after 参数解析为 null", parseReportAfter("/plugins/dsh-voice-assistant/api/reports"), null);
	check("latest 参数原样解析", parseReportAfter("/plugins/dsh-voice-assistant/api/reports?after=latest"), "latest");
	check("数字参数原样解析", parseReportAfter("/api/reports?after=1234"), "1234");

	check("规则摘要说清失败原因", deterministicSummary({ ok: false, reason: "模型没配置" }), "任务失败，原因是模型没配置。");
	check(
		"失败原因只洗路径、不概括成文件数（原因才是用户要的）",
		deterministicSummary({ ok: false, reason: "写 D:\\out\\a.py 被拒" }),
		"任务失败，原因是写 工作目录 被拒。",
	);

	// ── 需求①：汇报不逐字念文件名与目录名 ────────────────────────────
	//
	// 真机症状：专家一次产出三四个文件时，播报变成一长串
	// `D:\...\a.py、D:\...\b.py…`，语音场景下用户既记不住也听不出重点。
	// 新口径是「产生了 N 个文件，都放在工作目录下」。
	check("数出提及的文件数（去重）", countArtifacts("保存到 D:\\a.py、D:\\b.py 和 D:\\c.py。"), 3);
	check("同一文件提到两次只算一个", countArtifacts("改了 lib/report.js，lib/report.js 又有注释。"), 1);
	check("无后缀的目录名不计数（那是目录不是文件）", countArtifacts("已保存到 D:\\work\\out 目录"), 0);
	check("裸文件名也算产物（worker 常不写目录）", hasPaths("已生成 report.csv。"), true);
	check("普通中文句不含路径", hasPaths("没有产生文件，只是回答了一个问题。"), false);
	check("路径被替换成中性说法（不留断尾）", redactPaths("已保存到 D:\\work\\out\\hello.py。"), "已保存到 工作目录。");
	check(
		"括号里只有路径时整对括号一起删（不留念不出的空括号）",
		redactPaths("结果（D:\\out\\a.py）已就绪"),
		"结果已就绪",
	);
	check(
		"概括成「产生了 N 个文件，都放在工作目录下」",
		condenseArtifacts("报告已生成：/home/user/report/a.html，另外生成了 /home/user/report/b.csv。"),
		"报告已生成。产生了 2 个文件，都放在工作目录下。",
	);
	check(
		"结论里的冒号句式保留（不剥掉前半句）",
		condenseArtifacts("任务完成：把 src/client/core/controller.js 与 lib/report.js 都改了。"),
		"任务完成。产生了 2 个文件，都放在工作目录下。",
	);
	check("结论自己说了数量就不重复播报", condenseArtifacts("已保存到 D:\\a.py、D:\\b.py 和 D:\\c.py，共三个文件。"), "共三个文件。都放在工作目录下。");
	check("只写了目录名时退化为「结果都放在工作目录下」", condenseArtifacts("我当前的工作目录是 D:\\Users\\xqz19\\WorkBuddy\\DSH_dev。"), "结果都放在工作目录下。");
	check("没有产物痕迹时原样返回（不硬塞文件数）", condenseArtifacts("没有产生文件，只是回答了一个问题。"), "没有产生文件，只是回答了一个问题。");
	check("盘符不会被当成子句分隔符切开", condenseArtifacts("已完成。程序写好并保存到 D:\\work\\out\\hello.py。"), "已完成。产生了 1 个文件，都放在工作目录下。");
// 碎片修正：冒号句式会把引导词（"工作目录"）留在**前一条**子句里，路径被
// 丢掉后它就变成一个没有信息量的名词。念成「小因回报：工作目录。」比不播还差。
check("路径叙述碎片不残留（不留光秃秃的「工作目录」）", condenseArtifacts("工作目录：D:\\work\\out，已生成 report.csv。"), "产生了 1 个文件，都放在工作目录下。");
check("碎片判定逐条生效（多子句场景也拦得住）", condenseArtifacts("已生成报告。工作目录：D:\\work\\out。"), "已生成报告。结果都放在工作目录下。");
check("碎片判定不误伤真结论", condenseArtifacts("已生成报告，保存在输出目录。"), "已生成报告，保存在输出目录。");

	check(
		"规则摘要也不念路径（LLM 失败时的兜底同样受限）",
		deterministicSummary({ result: "已完成。程序写好并保存到 D:\\work\\out\\hello.py。", ok: true }),
		"已完成。产生了 1 个文件，都放在工作目录下。",
	);
	check(
		"播报文案是最后一道闸（模型不听话也不念盘符）",
		formatReportSpeech({ label: "阿码", summary: "文件在 D:\\a.py。", ok: true }),
		"阿码回报：产生了 1 个文件，都放在工作目录下。",
	);
	check(
		"播报文案概括多文件",
		formatReportSpeech({ label: "阿码", summary: "写好了 D:\\a.py、D:\\b.py", ok: true }),
		"阿码回报：产生了 2 个文件，都放在工作目录下。",
	);
	check("失败文案不重复任务失败四字", formatReportSpeech({ label: "阿码", ok: false, reason: "工具不可用" }), "阿码：任务失败，原因是工具不可用。");

	/** 造一个最小事件总线（只要 on/emit/get/logger）。 */
	const makeCtx = () => {
		const handlers = new Map();
		return {
			on(name, callback) {
				const set = handlers.get(name) ?? new Set();
				set.add(callback);
				handlers.set(name, set);
				return () => set.delete(callback);
			},
			emit(name, payload) {
				for (const callback of handlers.get(name) ?? []) callback(payload);
			},
			get: () => undefined,
			logger: { info() {}, warn() {} },
		};
	};

	/** 造一个可控的 worker agent：followup 记录任务，finish() 模拟一轮完成。 */
	const makeAgent = (ctx, id) => {
		const state = { calls: [], idles: [], idleResolvers: [] };
		const agent = {
			id: `fake-agent-${id}`,
			followup(payload) {
				state.calls.push(payload);
				// 完成信号在 followup 时就建好：真实 agent 也是"任务一投进去就开始计时"。
				// 若等到 whenIdle() 才建，测试里先 finish 后 whenIdle 会丢信号。
				state.idles.push(
					new Promise((resolve) => {
						state.idleResolvers.push(resolve);
					}),
				);
			},
			whenIdle() {
				const index = state.calls.length - 1;
				return state.idles[index] ?? Promise.resolve();
			},
			finish(index, text) {
				ctx.emit("agent/assistant-stream", { agent, frame: { type: "start" } });
				ctx.emit("agent/assistant-stream", { agent, frame: { type: "chunk", chunk: { type: "text-delta", text } } });
				ctx.emit("agent/assistant-stream", { agent, frame: { type: "end", outcome: { kind: "committed" } } });
				state.idleResolvers[index]?.();
			},
		};
		return { agent, state };
	};

	const waitFor = async (predicate, timeout = 3000) => {
		const deadline = Date.now() + timeout;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return false;
	};

	// 同一 worker 连续两次派单：必须串行，否则后一任务会覆盖 liveText，
	// 前一任务播报成后一任务的结论（界面上完全看不出串台）。
	{
		const ctx = makeCtx();
		const { agent, state } = makeAgent(ctx, "coder");
		const hub = createDelegationHub(ctx, normalizeConfig({}), {
			workers: [{ id: "coder", label: "阿码", agent }],
		});
		const r1 = hub.submit("coder", "写第一个脚本");
		check("委托当场返回成功", r1.ok, true);
		check("任务立刻投进 worker", await waitFor(() => state.calls.length === 1), true);
		const message = state.calls[0];
		check("投给 worker 的是带 id 的消息", typeof message?.id === "string" && message.id !== "", true);
		check("消息角色为 user", message?.role, "user");
		check("消息来源可追溯", message?.source?.kind, "voice-router");
		hub.submit("coder", "写第二个脚本");
		await new Promise((resolve) => setTimeout(resolve, 60));
		check("同一 worker 的第二条不会插队", state.calls.length, 1);
		agent.finish(0, "第一件完成，文件在 D:\\one.py");
		check("第一条完成后才投第二条", await waitFor(() => state.calls.length === 2), true);
		agent.finish(1, "第二件完成，文件在 D:\\two.py");
		check("两条汇报都入队", await waitFor(() => hub.queue.size === 2), true);
		check(
			"同一 worker 连续任务结果不串台",
			hub.queue.after(0).reports.map((row) => row.result),
			["第一件完成，文件在 D:\\one.py", "第二件完成，文件在 D:\\two.py"],
		);
		hub.dispose();
	}

	// 不同 worker 并行，但汇报按完成时间先后排队（用户明确要求 2）。
	{
		const ctx = makeCtx();
		const coder = makeAgent(ctx, "coder-2");
		const researcher = makeAgent(ctx, "researcher");
		const hub = createDelegationHub(ctx, normalizeConfig({}), {
			workers: [
				{ id: "coder", label: "阿码", agent: coder.agent },
				{ id: "researcher", label: "阿研", agent: researcher.agent },
			],
		});
		hub.submit("researcher", "调研一份资料");
		hub.submit("coder", "改一个 bug");
		check("不同 worker 并行投递", await waitFor(() => coder.state.calls.length === 1 && researcher.state.calls.length === 1), true);
		coder.agent.finish(0, "编程先完成，bug 已修好");
		await new Promise((resolve) => setTimeout(resolve, 15));
		researcher.agent.finish(0, "调研后完成，报告已写好");
		check("两条汇报都入队", await waitFor(() => hub.queue.size === 2), true);
		check(
			"汇报顺序 = 完成时间先后，不是派单先后",
			hub.queue.after(0).reports.map((row) => row.label),
			["阿码", "阿研"],
		);
		hub.dispose();
	}

	// 卡住的任务必须有界收尾：worker 请求人工确认时 whenIdle() 永不 resolve，
	// 没有超时就永远占住队列，用户听不到任何"失败"。
	{
		const ctx = makeCtx();
		const agent = {
			id: "fake-agent-stuck",
			followup() {
				// 起了轮，但永远不结束（等价于 approval/asked 挂着等人工点）。
				ctx.emit("agent/assistant-stream", { agent, frame: { type: "start" } });
			},
			whenIdle: () => new Promise(() => {}),
		};
		const hub = createDelegationHub(ctx, { routing: { jobTimeoutMs: 60 } }, {
			workers: [{ id: "stuck", label: "阿卡", agent }],
		});
		hub.submit("stuck", "请求提权写文件");
		check("超时后仍给出汇报", await waitFor(() => hub.queue.size === 1, 3000), true);
		const report = hub.queue.after(0).reports[0];
		check("超时汇报标为失败", report?.ok, false);
		check("超时原因如实说出", String(report?.reason).includes("未完成"), true);
		check("超时后不再占用在途任务", hub.state().activeJobs.length, 0);
		hub.dispose();
	}

	// ── V2.5：派单落库 + 状态全程推进（需求 1/2/4）────────────────────
	//
	// 这一组要抓的是**静默失效**：记录写不进去、状态卡在中间态，界面上
	// 完全看不出来（用户只会发现"问进度助手说不知道"）。所以每条断言都
	// 直接问"库里现在是什么"，而不是只看 submit 的返回值。
	{
		// ① 不给 tasks 时行为**完全不变**：jobId 仍是旧的进程内序号形状。
		//    这条是兼容性护栏 —— 既有探针与冒烟脚本都在读 jobId。
		{
			const ctx = makeCtx();
			const { agent } = makeAgent(ctx, "no-store");
			const hub = createDelegationHub(ctx, normalizeConfig({}), {
				workers: [{ id: "coder", label: "阿码", agent }],
			});
			const result = hub.submit("coder", "写个脚本");
			check("没给任务库时仍可派单（兼容 V2.4）", result.ok, true);
			check("没给任务库时 jobId 保持旧形状", /^job-\d+-coder$/.test(String(result.jobId)), true);
			hub.dispose();
		}

		// ② 给了 tasks 就落库：派单当场是 `env_ok`，投进专家后转 `running`，
		//    专家完成后转 `run_done`，并且结果真的进了库字段。
		{
			const ctx = makeCtx();
			const coder = makeAgent(ctx, "stored");
			const dir = mkdtempSync(join(tmpdir(), "xfv-deleg-"));
			const store = createTaskStore({ file: join(dir, "tasks.db") });
			const hub = createDelegationHub(ctx, normalizeConfig({}), {
				workers: [{ id: "coder", label: "阿码", agent: coder.agent }],
				tasks: store,
			});
			const result = hub.submit("coder", "写个 hello 脚本");
			check("派单成功", result.ok, true);
			// 关键：jobId 换成库生成的**全局唯一** id（旧的是进程内序号，
			// 重启后重号 —— 一旦落库就是主键冲突或张冠李戴）。
			check("jobId 用库生成的全局唯一 id", /^t-/.test(String(result.jobId)), true);
			const created = store.getTask(result.jobId);
			check("派单当场落库（不是等任务结束才记）", created !== null, true);
			check("初始状态落 env_ok（环境检测已通过）", created?.status, "env_ok");
			check("落库带上专家展示名", created?.label, "阿码");
			check("落库带上任务原文", created?.task, "写个 hello 脚本");

			check("任务确实投进了专家", await waitFor(() => coder.state.calls.length > 0), true);
			check(
				"投递后推进到 running",
				await waitFor(() => store.getTask(result.jobId)?.status === "running"),
				true,
			);
			// 专家回报结果 → run_done。
			coder.agent.finish(0, "写好了，文件在工作目录下");
			check(
				"专家完成后推进到 run_done",
				await waitFor(() => store.getTask(result.jobId)?.status === "run_done"),
				true,
			);
			const done = store.getTask(result.jobId);
			check("结果正文入库存档", String(done?.result).includes("在工作目录下"), true);
			// 流水必须留下**完整**的迁移轨迹（原子性/时序的对外证据）。
			check(
				"流水完整记录三段迁移",
				store.timeline(result.jobId).map((row) => row.to),
				["env_ok", "running", "run_done"],
			);
			check("run_done 不是终态（还要播报 + 用户确认）", store.isOpen(result.jobId), true);
			hub.dispose();
			store.close();
		}

		// ③ 需求变更：**声明了 env 的专家**落 `env_checking`（不是 `env_ok`），
		//    且任务书里带上"该准备什么 + 怎么回报"。
		//
		// ## 为什么这条必须有（而不是"顺手多测一条"）
		//
		// 环境检测归专家之后，`env_checking` 是**唯一**诚实的起点：宿主并不知道
		// 专家的环境好不好（它只知道用户写在 JSON 里的那条命令）。若这里仍落
		// `env_ok`，用户在环境真正装好之前就会看到"环境准备好了" —— 而这是
		// **静默的**：状态在动，只是动错了。同时，任务书若不注入，专家拿不到
		// 回报命令，状态会永远停在 `env_checking`（界面上"正在准备环境"不动）。
		{
			const ctx = makeCtx();
			const coder = makeAgent(ctx, "envstore");
			const dir = mkdtempSync(join(tmpdir(), "xfv-deleg-env-"));
			const store = createTaskStore({ file: join(dir, "tasks.db") });
			const config = normalizeConfig({
				routing: {
					workers: [
						{
							id: "coder",
							label: "阿码",
							env: { check: "python -c 'import pysam'", install: "pip install pysam", timeoutMs: 9000 },
						},
					],
					// 真实部署里 `index.js` 一定会补上专家目录（没配就补默认目录），
					// 这里照真实形态配一个 —— 顺带验"配了就会传给 CLI"。
					expertDirs: [join(dir, "experts")],
				},
			});
			const hub = createDelegationHub(ctx, config, {
				workers: [{ id: "coder", label: "阿码", agent: coder.agent }],
				tasks: store,
				nodePath: process.execPath,
				cliPath: join(dir, "lib", "task-status-cli.mjs"),
			});
			const result = hub.submit("coder", "跑一遍比对");
			const created = store.getTask(result.jobId);
			check("声明了 env 的专家：派单当场落 env_checking（不是乐观的 env_ok）", created?.status, "env_checking");
			check("派单返回值带上短码（播报要给用户念的）", Number(result.short ?? 0) > 0, true);

			check("任务确实投进了专家", await waitFor(() => coder.state.calls.length > 0), true);
			// 正文在 identified message 的 `content[0].text`（裸对象会让 worker
			// resume 报 "lacks an identified message"，所以这里顺着真实形状取）。
			const sent = String(coder.state.calls[0]?.content?.[0]?.text ?? "");
			check("任务书注入到专家正文里", sent.includes("环境准备"), true);
			check("任务书给出检测命令", sent.includes("import pysam"), true);
			check("任务书给出回报命令（缺了它状态永远停在「环境检测中」）", sent.includes("prepare --task"), true);
			check("任务书带上专家目录（否则 CLI 在自定义部署下读不到声明）", sent.includes("--experts-dir"), true);

			// 收尾：专家干完 → `run_done`。
			//
			// 注意这里**不制造**"漏报 running"的补路场景：宿主在投递时会自己
			// 推进 `running`（那是"已投递给专家"，与专家报的不冲突），所以
			// 收尾时是从 `running` 直达 `run_done`，补路用不上。真正的补路
			// 判据（`settleStatus` + `pathBetween`）由 `tests/task-store.test.mjs`
			// 的四场景用例守着 —— 那里能把状态摆到任意位置再触发收尾。
			coder.agent.finish(0, "比对做完了");
			check(
				"专家完成后推进到 run_done",
				await waitFor(() => store.getTask(result.jobId)?.status === "run_done"),
				true,
			);
			const done = store.getTask(result.jobId);
			check("结果正文入库存档", String(done?.result).includes("比对做完了"), true);
			check(
				"流水完整记录环境态 → 运行态 → 完成态（含专家全程没报过状态的情形）",
				store.timeline(result.jobId).map((row) => row.to),
				["env_checking", "running", "run_done"],
			);
			hub.dispose();
			store.close();
		}

		// ③b 专家失败 → `run_failed`（需求 4 的「运行出错」），原因入库存档。
		{
			const ctx = makeCtx();
			const coder = makeAgent(ctx, "failstore");
			const dir = mkdtempSync(join(tmpdir(), "xfv-deleg-"));
			const store = createTaskStore({ file: join(dir, "tasks.db") });
			const hub = createDelegationHub(ctx, normalizeConfig({}), {
				workers: [{ id: "coder", label: "阿码", agent: coder.agent }],
				tasks: store,
			});
			const result = hub.submit("coder", "干一件会失败的事");
			await waitFor(() => store.getTask(result.jobId)?.status === "running");
			// 只起轮、不产文字 → 委托层判为"没有产生文字结果"。
			coder.agent.finish(0, "");
			check(
				"专家没产出时推进到 run_failed",
				await waitFor(() => store.getTask(result.jobId)?.status === "run_failed"),
				true,
			);
			check("失败原因入库存档", String(store.getTask(result.jobId)?.reason ?? "").length > 0, true);
			check("失败态仍可重跑（不是终态）", store.isOpen(result.jobId), true);
			hub.dispose();
			store.close();
		}

		// ④ **落库失败绝不能拦派单**：记录是追踪能力，任务本身才是用户要的。
		//    把"一次磁盘写失败"升级成"任务发不出去"是本末倒置。
		{
			const ctx = makeCtx();
			const coder = makeAgent(ctx, "badstore");
			const broken = {
				createTask() { throw new Error("磁盘满了"); },
				setStatus() { throw new Error("磁盘满了"); },
			};
			const hub = createDelegationHub(ctx, normalizeConfig({}), {
				workers: [{ id: "coder", label: "阿码", agent: coder.agent }],
				tasks: broken,
			});
			const result = hub.submit("coder", "照样要派出去");
			check("任务库抛错也照样派单", result.ok, true);
			check("落库失败时 jobId 退回可用形状（不出现 undefined）", /^job-\d+-coder$/.test(String(result.jobId)), true);
			check("任务真的投进了专家", await waitFor(() => coder.state.calls.length > 0), true);
			coder.agent.finish(0, "干完了");
			check("落库全挂也不影响汇报", await waitFor(() => hub.queue.size === 1), true);
			hub.dispose();
		}

		// ⑤ 库**拒绝**写入（返回 ok:false 而不是抛错）时也要留可见结论，
		//    且不能让 jobId 变成空串 —— 那样的任务在后续 setStatus 里全查不到。
		{
			const ctx = makeCtx();
			const coder = makeAgent(ctx, "rejectstore");
			const rejecting = {
				createTask: () => ({ ok: false, reason: "insert-failed", task: null }),
				setStatus: () => ({ ok: false, reason: "not-found" }),
			};
			const hub = createDelegationHub(ctx, normalizeConfig({}), {
				workers: [{ id: "coder", label: "阿码", agent: coder.agent }],
				tasks: rejecting,
			});
			const result = hub.submit("coder", "库不认这个任务");
			check("库拒写时仍派单", result.ok, true);
			check("库拒写时 jobId 仍非空", String(result.jobId).length > 0, true);
			// 必须等任务真的投出去 —— `finish()` 是按序号找 idle resolver 的，
			// 投递之前调用它等于对空号发信号（本轮会静默不做任何事）。
			check("库拒写时任务照旧投递", await waitFor(() => coder.state.calls.length > 0), true);
			coder.agent.finish(0, "还是干完了");
			check("库拒写时汇报照旧", await waitFor(() => hub.queue.size === 1), true);
			hub.dispose();
		}
	}
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败`);
	for (const failure of failures) console.error(`  - ${failure.name}: ${JSON.stringify(failure.actual)} / 期望 ${JSON.stringify(failure.expected)}`);
	process.exitCode = 1;
} else {
	console.log("\n全部通过");
}
