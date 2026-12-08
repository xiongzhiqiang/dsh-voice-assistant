/**
 * 环境检测（V2.5）—— `env_ok` / `env_failed` 两个状态的**驱动源**。
 *
 * ## 为什么需要它
 *
 * 需求 4 的状态清单里，头两个是「环境检测通过」和「环境安装出错」。这两个
 * 状态不能凭空产生 —— 必须真的**跑过一条命令**才知道。所以专家定义里要能
 * 声明"我这个领域需要什么环境"，宿主在执行任务前先验一遍。
 *
 * 典型场景：基因分析专家依赖 `pysam`、蛋白设计专家依赖 `torch` + CUDA。
 * 用户说"帮我做突变注释"，如果环境根本没装，专家跑十秒后报一句
 * `ModuleNotFoundError` —— 而这句话用户听不出是"环境问题"还是"任务问题"。
 * 先检测就能在派单前说清楚："小因的环境没准备好，是缺少 pysam。"
 *
 * ## 专家定义怎么声明
 *
 * ```json
 * {
 *   "id": "genetic",
 *   "env": {
 *     "check": "python -c \"import pysam\"",
 *     "install": "pip install pysam",
 *     "timeoutMs": 15000
 *   }
 * }
 * ```
 *
 * - `check`：检测命令，**退出码 0 视为通过**；
 * - `install`：可选。检测失败时自动尝试一次安装，装完**重新检测**；
 * - `timeoutMs`：单条命令的上限，缺省 15000。
 *
 * **没写 `env` = 不需要检测**（视为通过，直接 `env_ok`）。这是刻意的默认：
 * 绝大多数专家的环境就是 DSH 本体的 Node 运行时，硬性要求每位专家都写一条
 * 检测命令只会让人随便填个 `echo ok` 交差，反而把这道闸变成噪音。
 *
 * ## 三层"不通过"的区分（`classifyProbe`）
 *
 * 只看 `code === 0` 是不够的，三种失败必须分开，因为它们给用户的下一步不同：
 *
 * | 情形 | 判据 | 用户该做什么 |
 * |---|---|---|
 * | 超时 | `timedOut === true` | 命令可能卡在等输入/网络 —— 得看日志 |
 * | 被信号杀 | `signal !== null` | 进程被强杀（OOM、权限） |
 * | 退出码非零 | `code !== 0` | 环境确实缺东西 —— 装依赖 |
 *
 * **超时的判据不能省**：`exec` 超时被杀时 `code` 通常是 `null`（不是 0），
 * 所以"只看 code"碰巧也能判失败 —— 但那样报给用户的原因是「退出码 null」，
 * 而真正原因是要么卡住要么太慢。两者的处置完全不同。判据里保留 `timedOut`
 * 并由 `reason` 区分，才能让文案说对话。
 *
 * ## 为什么带缓存
 *
 * 检测命令动辄几秒（`python -c "import torch"` 冷启动要 3~5 秒）。每次派单
 * 都验一遍会让用户说完话先干等几秒才听到工单确认。所以结果带 TTL 缓存
 * （缺省 5 分钟）：同一专家的连续任务只验第一次。
 *
 * TTL 判定走**可注入时钟** —— 否则"缓存过没过期"这条判据在真实时钟下
 * 要等五分钟才可观测，等于测不出来（本项目的老坑，见 task-store.js 注释）。
 */
import { exec as nodeExec } from "node:child_process";

/** 单条命令的超时缺省值（毫秒）。 */
export const ENV_TIMEOUT_DEFAULT_MS = 15000;
/** 超时的上下界：下界给冷启动留时间，上界不让用户干等太久。 */
export const ENV_TIMEOUT_MIN_MS = 1000;
export const ENV_TIMEOUT_MAX_MS = 120000;

/** 检测结果的缓存时长（毫秒）。 */
export const ENV_CACHE_TTL_MS = 5 * 60 * 1000;

/** 命令输出进日志/汇报的截断长度（防一条命令刷屏）。 */
const OUTPUT_MAX = 600;

/**
 * 归一化专家定义里的 `env` 段（纯函数）。
 *
 * 所有容错都在这里做，让下游只面对一个确定形状：`env` 段缺失/是字符串/
 * 是数组，一律等同于"没声明"，而不是抛错 —— 一位专家写错字段不该让整个
 * 专家层挂掉（与 `mergeWorkerSources` 对坏 JSON 的纪律一致）。
 *
 * @param raw - 专家定义里的 `env` 字段（任意值）。
 * @returns `{ declared, check, install, timeoutMs, installTimeoutMs }`。
 *   `declared === false` 表示不需要检测。
 */
export function normalizeEnvSpec(raw) {
	const empty = { declared: false, check: "", install: "", timeoutMs: ENV_TIMEOUT_DEFAULT_MS, installTimeoutMs: ENV_TIMEOUT_DEFAULT_MS };
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return empty;
	const check = typeof raw.check === "string" ? raw.check.trim() : "";
	// install 允许写单个字符串，也允许写数组（多步安装：先装系统包再装 pip 包）。
	let install = "";
	if (typeof raw.install === "string") {
		install = raw.install.trim();
	} else if (Array.isArray(raw.install)) {
		install = raw.install
			.filter((step) => typeof step === "string" && step.trim() !== "")
			.map((step) => step.trim())
			.join(" && ");
	}
	if (check === "") return empty;
	return {
		declared: true,
		check,
		install,
		timeoutMs: clampMs(raw.timeoutMs, ENV_TIMEOUT_DEFAULT_MS),
		installTimeoutMs: clampMs(raw.installTimeoutMs, clampMs(raw.timeoutMs, ENV_TIMEOUT_DEFAULT_MS)),
	};
}

/** 把超时值夹到合法区间（纯函数）。 */
function clampMs(value, fallback) {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.max(ENV_TIMEOUT_MIN_MS, Math.min(ENV_TIMEOUT_MAX_MS, Math.round(n)));
}

/**
 * 判定一条命令的执行结果（纯函数，可单测）。
 *
 * 输入**只**是执行器给的原生字段，不掺任何调用方判断 —— 这样替身喂什么
 * 就能测什么。
 *
 * @param result - `{ code, signal, timedOut, stdout, stderr }`。
 *   `code` 为退出码（可能 `null`）；`signal` 为终止信号（可能 `null`）。
 * @returns `{ ok, reason, detail }`。`reason` 取值：
 *   `ok` / `timeout` / `signal` / `exit-code` / `no-result`。
 */
export function classifyProbe(result) {
	if (result === null || typeof result !== "object") return { ok: false, reason: "no-result", detail: "" };
	const code = result.code === null || result.code === undefined ? null : Number(result.code);
	const signal = result.signal === null || result.signal === undefined ? null : String(result.signal);
	const timedOut = result.timedOut === true;
	const stderr = trimOutput(result.stderr);
	const stdout = trimOutput(result.stdout);
	// 顺序刻意如此：超时优先于信号 —— `exec` 超时本来就会用信号杀进程，
	// 两者同时出现时"超时"才是对用户有意义的那个原因。
	if (timedOut) return { ok: false, reason: "timeout", detail: stderr !== "" ? stderr : stdout };
	if (signal !== null) return { ok: false, reason: "signal", detail: `被信号 ${signal} 终止` };
	if (code !== 0) return { ok: false, reason: "exit-code", detail: stderr !== "" ? stderr : stdout };
	return { ok: true, reason: "ok", detail: "" };
}

/** 截断命令输出（留尾部：报错通常在后半段）。 */
function trimOutput(value) {
	const text = String(value ?? "").trim();
	if (text === "") return "";
	if (text.length <= OUTPUT_MAX) return text;
	return `…${text.slice(text.length - OUTPUT_MAX + 1)}`;
}

/**
 * 把检测结论说成一句能念的话（纯函数）。
 *
 * 与 `TASK_STATUS_SPEECH` 同一口径：念给耳朵听的句子不出现命令原文、
 * 路径、退出码 —— 用户要的是"能不能干活"，不是 shell 诊断。
 * 但**必须说清是哪一类问题**，否则用户无法判断该等还是该装。
 *
 * @param params - `{ label, verdict, installed, triedInstall, maxChars }`。
 * @returns 播报句。
 */
export function renderEnvSpeech(params = {}) {
	const label = String(params.label ?? "专家");
	const verdict = params.verdict ?? { ok: true, reason: "ok" };
	const max = Number.isFinite(params.maxChars) ? Math.max(10, Number(params.maxChars)) : 80;
	if (verdict.ok === true) {
		return clip(`${label}的环境检测通过，我开始处理任务。`, max);
	}
	const triedInstall = params.triedInstall === true;
	if (verdict.reason === "timeout") {
		return clip(`${label}的环境检测超时了，命令可能卡住了，这次先不发任务。`, max);
	}
	if (verdict.reason === "signal") {
		return clip(`${label}的环境检测被系统中断了，这次先不发任务。`, max);
	}
	if (triedInstall) {
		return clip(`${label}的环境还是装不上，环境安装出错，这次先不发任务。`, max);
	}
	return clip(`${label}的环境没准备好，缺少依赖，这次先不发任务。`, max);
}

/** 截断到长度上限（保留尾部省略号）。 */
function clip(value, max) {
	const text = String(value ?? "");
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}

/**
 * 创建环境检测器。
 *
 * @param options - `{ exec, logger, ttlMs, clock }`。
 *   `exec` 可注入（`(cmd, opts) => Promise<{code,signal,timedOut,stdout,stderr}>`），
 *   默认走 `node:child_process.exec`；单测用替身，**不做真实进程调用**。
 *   `clock` 可注入，用于把缓存过期判据钉死。
 * @returns `{ probe, peek, clear, state }`。
 */
export function createEnvChecker(options = {}) {
	const logger = options.logger ?? null;
	const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(0, Number(options.ttlMs)) : ENV_CACHE_TTL_MS;
	// 可注入时钟：TTL 判据在真实时钟下要等五分钟才可能变红，等于测不出来。
	const clock = typeof options.clock === "function" ? options.clock : () => Date.now();
	const runExec = typeof options.exec === "function" ? options.exec : defaultExec;

	/** workerId -> `{ verdict, at, triedInstall, spec }`。 */
	const cache = new Map();
	let probes = 0;

	/**
	 * 跑一条命令。
	 *
	 * ## 为什么不自己拼 shell 字符串做转义
	 *
	 * 命令来自**用户自己的专家定义文件**（`~/.dsh/voice-assistant/experts/`），
	 * 与 DSH 专家 agent 本身能执行命令是同一信任级别 —— 这不是"用户输入未
	 * 经校验"的注入面，专家定义本来就等价于"让这个 agent 干什么"。
	 * 所以交给系统 shell 解析（用户会写管道、`&&`），而不是自己实现一个
	 * 半吊子的 argv 切分。
	 *
	 * @param cmd - 命令原文。
	 * @param timeoutMs - 超时。
	 * @returns 执行结果。
	 */
	async function execOne(cmd, timeoutMs) {
		try {
			return await runExec(cmd, { timeoutMs, cwd: options.cwd ?? process.cwd() });
		} catch (error) {
			// 替身抛错也当"环境不通过"，不能让检测器本身把派单链路带崩。
			return { code: null, signal: null, timedOut: false, stdout: "", stderr: String(error?.message ?? error) };
		}
	}

	/**
	 * 检测某专家的环境。
	 *
	 * 流程：缓存命中 → 直接返回；否则 `check` → 失败且有 `install` → 装 → 重测。
	 *
	 * @param workerId - 专家 id。
	 * @param spec - `normalizeEnvSpec()` 的结果。
	 * @returns `{ ok, declared, cached, triedInstall, verdict }`。
	 */
	async function probe(workerId, spec) {
		const id = String(workerId ?? "");
		const normalized = spec ?? normalizeEnvSpec(null);
		// 没声明就不检测 —— 这是"视为通过"，不是"检测失败"。两者对用户
		// 含义完全不同（后者会拦下派单）。
		if (normalized.declared !== true) {
			return { ok: true, declared: false, cached: false, triedInstall: false, verdict: { ok: true, reason: "ok", detail: "" } };
		}
		const hit = cache.get(id);
		if (hit !== undefined && clock() - hit.at < ttlMs && hit.check === normalized.check) {
			return { ok: hit.verdict.ok === true, declared: true, cached: true, triedInstall: hit.triedInstall, verdict: hit.verdict };
		}

		probes += 1;
		let verdict = classifyProbe(await execOne(normalized.check, normalized.timeoutMs));
		let triedInstall = false;
		if (verdict.ok !== true && normalized.install !== "") {
			triedInstall = true;
			// 安装输出可能很长，不进 verdict.detail（那是给文案用的）；只记结论。
			const installed = classifyProbe(await execOne(normalized.install, normalized.installTimeoutMs));
			logger?.info?.(
				`voice-assistant: 环境安装 ${id} —— ${installed.ok ? "成功" : installed.reason}`,
			);
			verdict = classifyProbe(await execOne(normalized.check, normalized.timeoutMs));
		}
		if (verdict.ok !== true) {
			logger?.warn?.(`voice-assistant: 环境检测未通过 ${id} —— ${verdict.reason}：${verdict.detail}`);
		}
		cache.set(id, { verdict, at: clock(), triedInstall, check: normalized.check });
		return { ok: verdict.ok === true, declared: true, cached: false, triedInstall, verdict };
	}

	/** 只看缓存（不触发检测）。 */
	function peek(workerId) {
		const hit = cache.get(String(workerId ?? ""));
		if (hit === undefined) return null;
		return { ok: hit.verdict.ok === true, at: hit.at, verdict: hit.verdict };
	}

	/** 清掉某专家（或全部）的缓存 —— 专家定义改了、或用户说"重试环境"时用。 */
	function clear(workerId) {
		if (workerId === undefined || workerId === null || workerId === "") {
			const n = cache.size;
			cache.clear();
			return n;
		}
		return cache.delete(String(workerId)) ? 1 : 0;
	}

	/** 自省（health 可见）。 */
	function state() {
		return {
			ttlMs,
			/** 真实执行过的检测次数（缓存命中不计数）—— 让"到底跑没跑"可观测。 */
			probes,
			entries: [...cache.entries()].map(([id, entry]) => ({
				id,
				ok: entry.verdict.ok === true,
				reason: entry.verdict.reason,
				at: entry.at,
				triedInstall: entry.triedInstall,
			})),
		};
	}

	return { probe, peek, clear, state };
}

/**
 * 默认执行器：走系统 shell。
 *
 * 把 `node:child_process` 的 `error` 形状翻译成 `classifyProbe` 认的字段。
 * `exec` 在非零退出时**也**走 error 分支，所以 `code`/`stdout`/`stderr` 要从
 * error 上取 —— 只读 resolve 参数会得到"命令没输出"的错觉。
 *
 * @param cmd - 命令原文。
 * @param options - `{ timeoutMs, cwd }`。
 * @returns `{ code, signal, timedOut, stdout, stderr }`。
 */
function defaultExec(cmd, options = {}) {
	const timeout = Number(options.timeoutMs) || ENV_TIMEOUT_DEFAULT_MS;
	return new Promise((resolve) => {
		nodeExec(
			cmd,
			{
				timeout,
				cwd: options.cwd,
				windowsHide: true,
				maxBuffer: 1024 * 1024,
				// 不接管 stdin：检测命令若意外等输入，超时会兜住，而不是永久挂住。
				// （`exec` 默认就给管道 stdin，这里显式表示"我们不发东西进去"。）
				shell: true,
			},
			(error, stdout, stderr) => {
				if (error === null || error === undefined) {
					resolve({ code: 0, signal: null, timedOut: false, stdout, stderr });
					return;
				}
				resolve({
					code: typeof error.code === "number" ? error.code : null,
					signal: error.signal ?? null,
					// `exec` 超时用 `killed` + `signal='SIGTERM'` 表示；这里以
					// `timedOut` 单独标记，让判定顺序能把它排在信号之前。
					timedOut: error.killed === true && error.signal !== null,
					stdout,
					stderr,
				});
			},
		);
	});
}
