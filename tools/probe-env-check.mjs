#!/usr/bin/env node
/**
 * 环境检测的真机自证（V2.5，`#140` 收尾）。
 *
 * ## 为什么单测不够
 *
 * `tests/env-check.test.mjs` 全程用**替身执行器** —— 它证明的是判据逻辑对，
 * 但证明不了「真跑一条系统命令时字段译对了」。本项目最贵的一条教训就是
 * 这一类：断言再全也证明不了真实链路通（`probe:wake-chain` 曾靠幻觉文本
 * 变绿）。所以这里必须真起进程、真读退出码。
 *
 * ## 验什么
 *
 * 1. **通过路径**：真跑一条必然成功的命令 → `ok:true`；
 * 2. **失败路径**：真跑一条必然失败的命令 → `ok:false` 且 `reason` 是
 *    `exit-code`，且 `detail` 里带得出 stderr（用户要知道缺什么）；
 * 3. **超时路径**：真跑一条必然卡住的命令 → `reason` 必须是 `timeout`
 *    而不是 `signal` —— 这一条只有真起进程才验得了，
 *    `child_process` 的超时到底填成什么形状是**实现细节**；
 * 4. **缓存**：连问两次，`probes` 只能加一；
 * 5. **未声明**：一次命令都不跑。
 */
import { createEnvChecker, normalizeEnvSpec } from "../lib/env-check.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

const checker = createEnvChecker({ ttlMs: 60_000 });

// ── 1. 通过路径：真跑一条必然成功的命令 ──────────────────────────────
{
	const spec = normalizeEnvSpec({ check: 'node -e "process.exit(0)"', timeoutMs: 15_000 });
	const result = await checker.probe("probe-ok", spec);
	check("通过路径：真命令退出码 0 → ok", result.ok, true);
	check("通过路径：declared 为真", result.declared, true);
	check("通过路径：reason 是 ok", result.verdict.reason, "ok");
}

// ── 2. 失败路径：真跑一条必然失败的命令，且要带出 stderr ──────────────
{
	// 用 node 自己打印一句特征串再非零退出 —— 跨平台、不依赖 shell 差异。
	const spec = normalizeEnvSpec({
		check: 'node -e "console.error(\'ENVPROBE_MISSING_PKG\'); process.exit(3)"',
		timeoutMs: 15_000,
	});
	const result = await checker.probe("probe-fail", spec);
	check("失败路径：非零退出 → 不通过", result.ok, false);
	check("失败路径：reason 是 exit-code（装依赖能解决）", result.verdict.reason, "exit-code");
	check("失败路径：stderr 带进 detail（用户要知道缺什么）", result.verdict.detail.includes("ENVPROBE_MISSING_PKG"), true);
}

// ── 3. 超时路径：真卡住的命令必须判成 timeout，而不是 signal ──────────
{
	// 睡 10 秒，但给 1.5 秒超时 —— 必然走超时分支。
	// 用 node 的 setTimeout 而不是 sleep：跨平台。
	const spec = normalizeEnvSpec({
		check: 'node -e "setTimeout(() => {}, 10000)"',
		timeoutMs: 1500,
	});
	const started = Date.now();
	const result = await checker.probe("probe-hang", spec);
	const elapsed = Date.now() - started;
	check("超时路径：不通过", result.ok, false);
	check("超时路径：reason 必须是 timeout（处置是看日志，不是装依赖）", result.verdict.reason, "timeout");
	// 这条判据防"超时根本没生效、命令跑满 10 秒才被别的原因杀掉"。
	check("超时路径：确实在超时值附近就返回了（没跑满 10 秒）", elapsed < 6000, true);
}

// ── 4. 缓存：连问两次只跑一次 ────────────────────────────────────────
{
	const spec = normalizeEnvSpec({ check: 'node -e "process.exit(0)"', timeoutMs: 15_000 });
	const before = checker.state().probes;
	await checker.probe("probe-cache", spec);
	const mid = checker.state().probes;
	const second = await checker.probe("probe-cache", spec);
	const after = checker.state().probes;
	check("缓存：第一次真的跑了（probes 加 1）", mid - before, 1);
	check("缓存：第二次没跑（probes 不变）", after - mid, 0);
	check("缓存：第二次标成命中", second.cached, true);
}

// ── 5. 未声明：一次命令都不跑 ────────────────────────────────────────
{
	const before = checker.state().probes;
	const result = await checker.probe("probe-none", normalizeEnvSpec(null));
	check("未声明：视为通过", result.ok, true);
	check("未声明：declared 为假（与检测失败区分）", result.declared, false);
	check("未声明：probes 不变（一条命令都没跑）", checker.state().probes - before, 0);
}

// ── 6. 自省形状：health 要能读到 ─────────────────────────────────────
{
	const state = checker.state();
	check("自省：带 ttlMs", typeof state.ttlMs, "number");
	check("自省：entries 是数组且含失败项", Array.isArray(state.entries) && state.entries.some((e) => e.ok === false), true);
}

console.log("");
if (failures.length > 0) {
	console.error(`${failures.length} 项失败`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} 期望 ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("环境检测真机自证全部通过（真起进程，非替身）");
