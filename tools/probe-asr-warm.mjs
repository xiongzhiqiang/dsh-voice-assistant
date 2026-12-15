#!/usr/bin/env node
/**
 * V2.8 真机探针：`POST /asr/warm` 的**幂等与真实开销**。
 *
 * ## 为什么要在真机上单独验这一条
 *
 * 单测（`tests/local-asr.test.mjs`）只能证明"客户端把请求发出去了、流水记下来了"
 * —— 它是拿 fetch 替身跑的，**真正的子进程 fork 与模型加载根本没发生**。
 * 而预热这条链路的全部价值就在那次真实的 `fork`：它花多久、第二次还会不会
 * 重复加载、失败时回什么，只有打真宿主才看得见。
 *
 * ## 断言三件
 *
 *   1. 首次 `already:false` 且**带回 pid**（证明子进程真的起来了，不是只回了个 ok）；
 *   2. 第二次 `already:true` 且 **pid 不变**（幂等：预热不该把模型加载两遍；
 *      pid 变了说明实现退化成了"每次重新 fork"，那时首句又会顶在冷启动上）；
 *   3. 两次的 `ms` 都报出来 —— 可直接与冷启动基准
 *      （`tools/bench-sensevoice-precision.mjs` 实测 fp32 约 2.8s）对照。
 *
 * ## 为什么要先 probe 端口而不写死 URL
 *
 * 端口/pid/版本这类"环境事实"绝不写死在脚本里（铁律 26）—— 状态文件是唯一
 * 真相源，读它。
 *
 * 用法：`node tools/probe-asr-warm.mjs`
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = join(HERE, "_dsh-serve.json");

const failures = [];
const check = (name, condition, detail) => {
	const ok = Boolean(condition);
	if (!ok) failures.push({ name, detail });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` → ${detail}`}`);
};

const state = JSON.parse(readFileSync(STATE, "utf8"));
const base = `http://127.0.0.1:${state.port ?? 3080}/plugins/dsh-voice-assistant/api`;
const headers = { "content-type": "application/json", "x-dsh-token": state.token };

/** POST 一个 JSON，回解析后的 body（失败如实抛）。 */
async function post(path, body) {
	const response = await fetch(`${base}${path}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${path} → HTTP ${response.status}: ${text.slice(0, 200)}`);
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${path} → 非 JSON 响应: ${text.slice(0, 200)}`);
	}
}

// 先读 health：确认本实例版本，并看预热前有几个子进程在跑。
const healthResponse = await fetch(`${base}/health`, { headers });
const health = await healthResponse.json();
console.log(`== 实例版本 ${health.version}；当前 ASR 子进程 ${JSON.stringify(health.asrLocal?.workers ?? [])} ==\n`);
check("health 版本已到 V2.8.0（证明重启拿到了新宿主代码）", health.version === "2.8.0", health.version);

// ── ① 首次预热：真的 fork ──────────────────────────────────────────
const engine = "sensevoice";
const first = await post("/asr/warm", { engine });
console.log(`首次预热：${JSON.stringify(first)}`);
check("首次预热成功", first.ok === true, JSON.stringify(first));
check("首次预热标明是拉起（already=false）", first.already === false, JSON.stringify(first));
check("首次预热带回子进程 pid（不是只回了个 ok）", Number.isFinite(first.pid) && first.pid > 0, JSON.stringify(first));
check("首次预热报出耗时 ms", Number.isFinite(first.ms), JSON.stringify(first));
// 与基准对照：fp32 冷启动实测约 2.8s。给足上下界，只在**量级不对**时才红
// （比如 0.1s 说明压根没加载模型、30s 说明挂住了）——不写死精确值（铁律 26）。
check(
	"首次预热耗时在冷启动量级（0.3s–30s，基准约 2.8s）",
	first.ms >= 300 && first.ms <= 30000,
	`ms=${first.ms}`,
);

// ── ② 第二次预热：幂等 ─────────────────────────────────────────────
const second = await post("/asr/warm", { engine });
console.log(`二次预热：${JSON.stringify(second)}`);
check("二次预热成功", second.ok === true, JSON.stringify(second));
check("二次预热标明已在跑（already=true）", second.already === true, JSON.stringify(second));
check("二次预热 pid 与首次一致（没有重复 fork）", second.pid === first.pid, `${second.pid} vs ${first.pid}`);
// 幂等要**快**：已在跑时不该再去加载模型。给 1s 的宽松上界（网络往返 + 宿主读内存）。
check("二次预热远快于首次（幂等，未重复加载模型）", second.ms < Math.max(1000, first.ms / 2), `ms=${second.ms}（首次 ${first.ms}）`);

// ── ③ 空 body 也照跑（客户端可能按配置推断）──────────────────────
const inferred = await post("/asr/warm", {});
console.log(`空 body 预热：${JSON.stringify(inferred)}`);
check("不指定引擎时也回 ok", inferred.ok === true, JSON.stringify(inferred));
check("不指定引擎时宿主按配置推断出 sensevoice", inferred.engine === "sensevoice", String(inferred.engine));

// ── ④ 预热之后 health 应该看得到那个长驻子进程 ───────────────────
const after = await (await fetch(`${base}/health`, { headers })).json();
const workers = after.asrLocal?.workers ?? [];
console.log(`\n预热后子进程：${JSON.stringify(workers)}`);
check("预热后 health 看得到长驻子进程", workers.some((row) => row.engine === engine), JSON.stringify(workers));
check("长驻子进程 pid 与预热报的一致", workers.find((row) => row.engine === engine)?.pid === first.pid, JSON.stringify(workers));

console.log("");
if (failures.length > 0) {
	console.error(`${failures.length} 项失败`);
	process.exitCode = 1;
} else {
	console.log("全部通过 ✓ —— 预热真的拉起了长驻子进程，且二次幂等不重复加载");
}
