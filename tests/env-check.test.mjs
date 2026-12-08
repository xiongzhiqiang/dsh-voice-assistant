/**
 * 环境检测回归（V2.5，需求 4 的 `env_ok` / `env_failed` 驱动源）。
 *
 * ## 这组测试要能抓住什么
 *
 * 环境检测有三种失败（超时 / 被信号杀 / 退出码非零），它们给用户的下一步
 * **完全不同**（看日志 / 查 OOM 或权限 / 装依赖）。所以判据必须区分三者，
 * 而不是笼统地「没通过」。
 *
 * 另两条判据同样容易做成假绿：
 *
 * - **缓存 TTL**：真实时钟下要等五分钟才可能变红 → 用注入时钟钉死；
 * - **「没声明 = 视为通过」**：与「检测失败」都返回 `ok:false` 的写法会碰巧
 *   让调用方拦住派单 —— 必须断言 `declared` 字段本身。
 *
 * 所有用例都用**替身执行器**，不跑真实进程：真跑 `python -c "import pysam"`
 * 会让测试依赖本机装了什么，那测的是环境而不是代码。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
	ENV_CACHE_TTL_MS,
	ENV_TIMEOUT_DEFAULT_MS,
	classifyProbe,
	createEnvChecker,
	normalizeEnvSpec,
	renderEnvSpeech,
} from "../lib/env-check.js";

/**
 * 造一个替身执行器。
 *
 * ## 为什么按命令内容路由而不是「第 N 次调用返回第 N 个结果」
 *
 * 检测流程会依次跑 `check`（可能失败）→ `install` → `check`（重测），
 * 两个 check 的**期望结果不同**。按调用序号喂结果会让用例读起来像在数数，
 * 且改流程时全得重算。按命令内容分派就与流程解耦了。
 *
 * @param table - 键是命令，值是结果对象或返回结果的函数。
 * @returns 执行器与调用记录。
 */
function fakeExec(table) {
	const calls = [];
	const exec = async (cmd, options) => {
		calls.push({ cmd, timeoutMs: options?.timeoutMs });
		const entry = table[cmd];
		if (entry === undefined) return { code: 1, signal: null, timedOut: false, stdout: "", stderr: "command not found" };
		return typeof entry === "function" ? entry() : entry;
	};
	return { exec, calls };
}

/** 常用结果构造。 */
const OK = { code: 0, signal: null, timedOut: false, stdout: "ok", stderr: "" };
const FAIL = { code: 1, signal: null, timedOut: false, stdout: "", stderr: "ModuleNotFoundError: No module named 'pysam'" };
const HANG = { code: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
const KILLED = { code: null, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" };

// ─────────────────────────── normalizeEnvSpec（纯函数） ───────────────────────────

test("环境声明：没写 env 段就等于不需要检测（declared 为假，而不是报错）", () => {
	for (const raw of [undefined, null, "", 42, [], "echo ok"]) {
		const spec = normalizeEnvSpec(raw);
		assert.equal(spec.declared, false, `${JSON.stringify(raw)} 应当等同未声明`);
		assert.equal(spec.check, "");
	}
});

test("环境声明：写了 check 才算声明；install 缺失合法", () => {
	const spec = normalizeEnvSpec({ check: "  python -c 'import pysam'  ", timeoutMs: 8000 });
	assert.equal(spec.declared, true);
	assert.equal(spec.check, "python -c 'import pysam'", "命令要去掉首尾空白");
	assert.equal(spec.install, "", "没写 install 就是没写，不该编一个出来");
	assert.equal(spec.timeoutMs, 8000);
});

test("环境声明：install 支持数组（多步安装按顺序串起来）", () => {
	const spec = normalizeEnvSpec({ check: "python -c 'import pysam'", install: ["apt-get install -y zlib1g-dev", "  ", "pip install pysam"] });
	assert.equal(spec.declared, true);
	assert.equal(spec.install, "apt-get install -y zlib1g-dev && pip install pysam", "空步骤要被剔掉");
});

test("环境声明：超时值被夹到合法区间（防写成 1 毫秒或 1 天）", () => {
	assert.equal(normalizeEnvSpec({ check: "x", timeoutMs: 1 }).timeoutMs, 1000, "下界 1 秒");
	assert.equal(normalizeEnvSpec({ check: "x", timeoutMs: 99_999_999 }).timeoutMs, 120000, "上界 120 秒");
	assert.equal(normalizeEnvSpec({ check: "x", timeoutMs: -5 }).timeoutMs, ENV_TIMEOUT_DEFAULT_MS, "非法值用缺省");
	assert.equal(normalizeEnvSpec({ check: "x" }).timeoutMs, ENV_TIMEOUT_DEFAULT_MS);
});

// ─────────────────────────── classifyProbe（纯函数，三层失败） ───────────────────────────

test("判据：退出码 0 才通过，且 detail 不夹带输出（成功不需要理由）", () => {
	const verdict = classifyProbe(OK);
	assert.equal(verdict.ok, true);
	assert.equal(verdict.reason, "ok");
	assert.equal(verdict.detail, "");
});

test("判据：退出码非零判 exit-code，并把 stderr 带上（用户要知道缺什么）", () => {
	const verdict = classifyProbe(FAIL);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.reason, "exit-code", "这类失败是装依赖能解决的");
	assert.ok(verdict.detail.includes("pysam"), "stderr 要带出来，否则用户不知道缺什么");
});

test("判据：超时判 timeout，且优先于信号判定（两者同时出现时超时才是真原因）", () => {
	const verdict = classifyProbe(HANG);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.reason, "timeout", "exec 超时也用信号杀进程，顺序错了会把原因说成被信号终止");
});

test("判据：被信号杀且未超时判 signal（与退出码非零分开，处置不同）", () => {
	const verdict = classifyProbe(KILLED);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.reason, "signal");
	assert.ok(verdict.detail.includes("SIGKILL"));
});

test("判据：拿不到结果对象也算不通过（不能崩，也不能悄悄放行）", () => {
	for (const bad of [null, undefined, 42, "boom"]) {
		const verdict = classifyProbe(bad);
		assert.equal(verdict.ok, false, `${String(bad)} 必须判不通过`);
		assert.equal(verdict.reason, "no-result");
	}
});

test("判据：code 为 null 且没超时没信号时仍算不通过（这不是退出码 0）", () => {
	// 这是最容易写成假绿的一格：若用宽松相等或 !code 判据，
	// 会把进程根本没正常退出当成通过。
	const verdict = classifyProbe({ code: null, signal: null, timedOut: false, stdout: "", stderr: "" });
	assert.equal(verdict.ok, false, "code 为 null 绝不能被当成 0");
});

// ─────────────────────────── 检测流程（替身执行器） ───────────────────────────

test("检测：没声明 env 的专家直接视为通过，且一次命令都不跑", async () => {
	const { exec, calls } = fakeExec({});
	const checker = createEnvChecker({ exec });
	const result = await checker.probe("coder", normalizeEnvSpec(undefined));
	assert.equal(result.ok, true);
	assert.equal(result.declared, false, "declared 必须为假 —— 与检测失败区分开");
	assert.equal(calls.length, 0, "没声明就不该跑任何命令");
});

test("检测：check 通过则 ok，且只跑一次命令", async () => {
	const { exec, calls } = fakeExec({ "probe-ok": OK });
	const checker = createEnvChecker({ exec });
	const spec = normalizeEnvSpec({ check: "probe-ok" });
	const result = await checker.probe("coder", spec);
	assert.equal(result.ok, true);
	assert.equal(result.triedInstall, false, "通过就不该碰 install");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].cmd, "probe-ok");
});

test("检测：check 失败但有 install 时装完重新检测，以重测结果为准", async () => {
	let checkCount = 0;
	const { exec, calls } = fakeExec({
		"probe-check": () => {
			checkCount += 1;
			return checkCount === 1 ? FAIL : OK;
		},
		"probe-install": OK,
	});
	const checker = createEnvChecker({ exec });
	const spec = normalizeEnvSpec({ check: "probe-check", install: "probe-install" });
	const result = await checker.probe("genetic", spec);
	assert.equal(result.ok, true, "装完重测通过就该算通过");
	assert.equal(result.triedInstall, true);
	assert.deepEqual(calls.map((c) => c.cmd), ["probe-check", "probe-install", "probe-check"], "顺序必须是检测、安装、重测");
});

test("检测：install 自己失败也要重测（不假设装失败就一定没好）", async () => {
	let first = true;
	const { exec } = fakeExec({
		"probe-check": () => {
			const r = first ? FAIL : OK;
			first = false;
			return r;
		},
		"probe-install": FAIL,
	});
	const checker = createEnvChecker({ exec });
	const result = await checker.probe("genetic", normalizeEnvSpec({ check: "probe-check", install: "probe-install" }));
	assert.equal(result.ok, true, "重测才是权威");
});

test("检测：check 与 install 都失败则不通过，且 triedInstall 为真（文案要说装不上）", async () => {
	const { exec } = fakeExec({ "probe-check": FAIL, "probe-install": FAIL });
	const checker = createEnvChecker({ exec });
	const result = await checker.probe("genetic", normalizeEnvSpec({ check: "probe-check", install: "probe-install" }));
	assert.equal(result.ok, false);
	assert.equal(result.triedInstall, true);
	assert.equal(result.verdict.reason, "exit-code");
});

test("检测：没写 install 时失败不尝试安装（不能替用户装东西）", async () => {
	const { exec, calls } = fakeExec({ "probe-check": FAIL });
	const checker = createEnvChecker({ exec });
	const result = await checker.probe("genetic", normalizeEnvSpec({ check: "probe-check" }));
	assert.equal(result.ok, false);
	assert.equal(result.triedInstall, false);
	assert.equal(calls.length, 1, "只该跑检测那条");
});

test("检测：替身抛错被兜成不通过，不让检测器把派单链路带崩", async () => {
	const checker = createEnvChecker({
		exec: async () => {
			throw new Error("spawn EPERM");
		},
	});
	const result = await checker.probe("coder", normalizeEnvSpec({ check: "probe" }));
	assert.equal(result.ok, false, "抛错不能变成通过");
	assert.equal(result.verdict.reason, "exit-code", "当作命令失败处理");
});

// ─────────────────────────── 缓存（可注入时钟） ───────────────────────────

test("缓存：同一专家的第二次检测走缓存，命令只跑第一次", async () => {
	const { exec, calls } = fakeExec({ "probe-ok": OK });
	const checker = createEnvChecker({ exec });
	const spec = normalizeEnvSpec({ check: "probe-ok" });
	await checker.probe("coder", spec);
	const second = await checker.probe("coder", spec);
	assert.equal(second.cached, true, "第二次必须标成缓存命中");
	assert.equal(calls.length, 1, "缓存命中就不该再跑命令");
});

test("缓存：TTL 到期后必须重新检测（用注入时钟把判据钉死）", async () => {
	// 真实时钟下这条要等五分钟才可能变红 —— 与 task-store 的单调时钟同一坑。
	let now = 1_700_000_000_000;
	const { exec, calls } = fakeExec({ "probe-ok": OK });
	const checker = createEnvChecker({ exec, clock: () => now });
	const spec = normalizeEnvSpec({ check: "probe-ok" });
	await checker.probe("coder", spec);
	now += ENV_CACHE_TTL_MS - 1;
	const inside = await checker.probe("coder", spec);
	assert.equal(inside.cached, true, "差 1 毫秒仍在有效期内");
	assert.equal(calls.length, 1);
	now += 2;
	const after = await checker.probe("coder", spec);
	assert.equal(after.cached, false, "越过 TTL 必须重新检测");
	assert.equal(calls.length, 2, "重新检测要真的再跑一次命令");
});

test("缓存：检测命令改了就得重跑（不能让旧结论盖住新命令）", async () => {
	const { exec, calls } = fakeExec({ "probe-a": OK, "probe-b": OK });
	const checker = createEnvChecker({ exec });
	await checker.probe("coder", normalizeEnvSpec({ check: "probe-a" }));
	await checker.probe("coder", normalizeEnvSpec({ check: "probe-b" }));
	assert.equal(calls.length, 2, "命令变了就不能用旧缓存 —— 否则用户改了检测命令却看不到效果");
	assert.deepEqual(calls.map((c) => c.cmd), ["probe-a", "probe-b"]);
});

test("缓存：clear 支持单个与全部，且清过之后真的重跑", async () => {
	const { exec, calls } = fakeExec({ "probe-ok": OK });
	const checker = createEnvChecker({ exec });
	const spec = normalizeEnvSpec({ check: "probe-ok" });
	await checker.probe("coder", spec);
	await checker.probe("genetic", spec);
	assert.equal(calls.length, 2);
	assert.equal(checker.clear("coder"), 1, "清单个返回 1");
	assert.equal(checker.clear("nobody"), 0, "清不存在的键返回 0");
	await checker.probe("coder", spec);
	assert.equal(calls.length, 3, "清过缓存后必须重跑");
	// 此刻库里是 genetic（从没清）+ coder（重测加回）两条 —— 断言实际条数，
	// 而不是"顺手写个 1"，否则这条断言测的是我脑子里的数不是代码行为。
	assert.equal(checker.clear(), 2, "清全部返回实际清掉的条数");
	assert.equal(checker.peek("coder"), null, "清全部之后不该还有残留");
	assert.equal(checker.peek("genetic"), null);
});

test("缓存：peek 只看不跑（探针读状态时不能有副作用）", async () => {
	const { exec, calls } = fakeExec({ "probe-ok": OK });
	const checker = createEnvChecker({ exec });
	assert.equal(checker.peek("coder"), null, "没测过就是 null");
	await checker.probe("coder", normalizeEnvSpec({ check: "probe-ok" }));
	const peeked = checker.peek("coder");
	assert.equal(peeked.ok, true);
	assert.equal(calls.length, 1, "peek 绝不能触发检测");
});

test("自省：probes 只数真实执行的检测，缓存命中不计数", async () => {
	const { exec } = fakeExec({ "probe-ok": OK });
	const checker = createEnvChecker({ exec });
	const spec = normalizeEnvSpec({ check: "probe-ok" });
	await checker.probe("coder", spec);
	await checker.probe("coder", spec);
	await checker.probe("coder", spec);
	const state = checker.state();
	assert.equal(state.probes, 1, "三次调用只跑了一次命令");
	assert.equal(state.entries.length, 1);
	assert.equal(state.entries[0].ok, true);
});

test("自省：未通过会留在 entries 里（health 要能看见谁的环境没好）", async () => {
	const { exec } = fakeExec({ "probe-fail": FAIL });
	const checker = createEnvChecker({ exec });
	await checker.probe("genetic", normalizeEnvSpec({ check: "probe-fail" }));
	const state = checker.state();
	assert.equal(state.entries.length, 1);
	assert.equal(state.entries[0].ok, false);
	assert.equal(state.entries[0].reason, "exit-code");
});

// ─────────────────────────── 播报文案 ───────────────────────────

test("文案：通过时说开始处理任务，不念命令原文", async () => {
	const speech = renderEnvSpeech({ label: "小因", verdict: { ok: true, reason: "ok" } });
	assert.ok(speech.includes("小因"));
	assert.ok(!speech.includes("python"), "不该念命令原文");
});

test("文案：三种失败说三种话（用户据此决定等还是装）", () => {
	const timeout = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "timeout" } });
	const signal = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "signal" } });
	const missing = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "exit-code" }, triedInstall: false });
	const installFailed = renderEnvSpeech({ label: "小因", verdict: { ok: false, reason: "exit-code" }, triedInstall: true });
	assert.notEqual(timeout, signal);
	assert.notEqual(signal, missing);
	assert.notEqual(missing, installFailed);
	assert.ok(timeout.includes("超时"), "超时要说是超时 —— 处置是看日志");
	assert.ok(installFailed.includes("安装出错"), "装过还是失败要照需求 4 的说法念");
});

test("文案：超长被截断（念不完的句子用户听不到重点）", () => {
	const speech = renderEnvSpeech({ label: "一位名字很长的专家", verdict: { ok: false, reason: "exit-code" }, maxChars: 20 });
	assert.ok(speech.length <= 20);
});

test("文案：拿不到 verdict 也不崩（默认按通过处理，不误拦派单）", () => {
	assert.ok(renderEnvSpeech({ label: "小因" }).length > 0);
	assert.ok(renderEnvSpeech().length > 0);
});
