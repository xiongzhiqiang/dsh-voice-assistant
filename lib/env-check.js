/**
 * 环境准备（V2.5）—— `env_checking` / `env_ok` / `env_failed` 三个状态的**驱动源**。
 *
 * ## 归属变了（需求变更，用户 2026-12 裁定）
 *
 * 本模块的第一版是**宿主侧派单闸**：`/delegate` 里先跑专家声明的检测命令，
 * 不过就拦下派单、报一句"环境没准备好"。用户随后裁定：
 *
 * > 环境检测/安装是专家在干活之前做的准备工作，**由专家来填写和更新这个状态**。
 *
 * 这是一个**归属**的改动，不只是换个地方跑代码。两者的区别是实质的：
 *
 * | | 宿主闸（旧） | 专家自检（新） |
 * |---|---|---|
 * | 什么时候检测 | 派单前，用户说完话还等着 | 专家接手之后，**它自己**判断什么时候该准备 |
 * | 谁来判定 | 宿主代跑一条命令 | 专家（它比宿主更清楚自己缺什么） |
 * | 失败时 | 派单被拦下，用户啥也听不到 | 状态落 `env_failed`，用户问进度能听到 |
 * | 装不上怎么办 | 宿主重试一次就放弃 | 专家可以换源、换版本、装系统包 —— 它有工具与领域知识 |
 *
 * 核心洞察：**"我这个领域需要什么环境"是专家的知识，不是宿主的**。宿主只知道
 * 用户写在 JSON 里的那一条命令，而专家知道"缺 pysam 时该 conda 还是 pip、
 * 该不该配镜像、版本要求是什么"。让宿主代跑等于把这份知识丢掉。
 *
 * 所以本模块现在的职责是**两件事**：
 * 1. `runEnvPreparation()` —— 一个**可执行**的准备流程（检查 → 装 → 复检），
 *    由专家通过命令行调用（见下）。判据仍是纯函数（`classifyProbe`），
 *    保证"什么算通过"在任何地方都只有一处定义。
 * 2. `composeEnvBriefing()` —— 把"该准备什么 + 怎么回报"组装成一段**任务书**，
 *    随任务正文交给专家。
 *
 * ## 专家怎么回报（为什么是命令行，不是 HTTP）
 *
 * 宿主**知道**自己的库文件路径与 Node 可执行文件路径（都是进程内的确定事实），
 * 但**不知道**自己的 HTTP 端口一定可达 —— 后台专家跑在沙箱里，对
 * `127.0.0.1` 的访问不保证放行，而端口也可能随部署形态变化。
 *
 * 所以回报通道用**直连同一个 SQLite 文件**的命令行：
 *
 * ```
 * node --no-warnings <plugin>/lib/task-status-cli.mjs --db <tasks.db> \
 *     set --task t-9f2k-3-a --status env_ok --note "torch 已就绪"
 * ```
 *
 * 确定性来自三个"不依赖"：不依赖端口、不依赖网络、不依赖专家的工作目录。
 * 且它走的是**同一套判据与同一个写入口**（`lib/task-status.js` 的迁移表 +
 * `lib/task-store.js` 的 `setStatus`），所以专家上报的状态和宿主自己写的
 * 状态**不可能是两种格式**。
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
 * **没写 `env` = 不需要准备**（视为通过，直接落 `env_ok`）。这是刻意的默认：
 * 绝大多数专家的环境就是 DSH 本体的 Node 运行时，硬性要求每位专家都写一条
 * 检测命令只会让人随便填个 `echo ok` 交差，反而把这道闸变成噪音。
 *
 * ## 三层"不通过"的区分（`classifyProbe`）
 *
 * 只看 `code === 0` 是不够的，三种失败必须分开，因为它们给专家的下一步不同：
 *
 * | 情形 | 判据 | 该做什么 |
 * |---|---|---|
 * | 超时 | `timedOut === true` | 命令可能卡在等输入/网络 —— 得看日志 |
 * | 被信号杀 | `signal !== null` | 进程被强杀（OOM、权限） |
 * | 退出码非零 | `code !== 0` | 环境确实缺东西 —— 装依赖 |
 *
 * **超时的判据不能省**：`exec` 超时被杀时 `code` 通常是 `null`（不是 0），
 * 所以"只看 code"碰巧也能判失败 —— 但那样报出的原因是「退出码 null」，
 * 而真正原因是要么卡住要么太慢。两者的处置完全不同。判据里保留 `timedOut`
 * 并由 `reason` 区分，才能让文案说对话。
 *
 * ## 为什么不再有缓存（旧版的 TTL 缓存被删掉）
 *
 * 旧版带 TTL 缓存，理由是"派单前检测会让用户干等几秒"。那正是宿主闸的思路。
 * 现在检测由专家按需触发（它可能只准备一次，也可能中途再验），缓存要么
 * **永不命中**（进程每次退出）、要么让专家拿到**过期结论**（它刚装完东西，
 * 缓存还说"没装"）。两种情况都比"每次都真跑"更坏，所以整个删掉
 * —— 少一个会撒谎的组件。
 */
import { exec as nodeExec } from "node:child_process";
import { TASK_STATUS, renderShortCode } from "./task-status.js";

/** 单条命令的超时缺省值（毫秒）。 */
export const ENV_TIMEOUT_DEFAULT_MS = 15000;
/** 超时的上下界：下界给冷启动留时间，上界不让准备阶段无限拖下去。 */
export const ENV_TIMEOUT_MIN_MS = 1000;
export const ENV_TIMEOUT_MAX_MS = 120000;

/** 命令输出进日志/回报的截断长度（防一条命令刷屏）。 */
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
 *   `declared === false` 表示不需要准备。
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
 * 就能测什么。专家侧的 CLI 与单测走的是同一个判据。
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
 * 与 `TASK_STATUS_SPEECH` 同一口径：念给耳朵听的句子不出现命令原文、路径、
 * 退出码 —— 用户要的是"能不能干活"，不是 shell 诊断。但**必须说清是哪一类
 * 问题**，否则用户无法判断该等还是该装。
 *
 * @param params - `{ label, verdict, triedInstall, maxChars }`。
 * @returns 播报句。
 */
export function renderEnvSpeech(params = {}) {
	const label = String(params.label ?? "专家");
	const verdict = params.verdict ?? { ok: true, reason: "ok" };
	const max = Number.isFinite(params.maxChars) ? Math.max(10, Number(params.maxChars)) : 80;
	if (verdict.ok === true) {
		return clip(`${label}的环境准备好了，它开始处理任务。`, max);
	}
	const triedInstall = params.triedInstall === true;
	if (verdict.reason === "timeout") {
		return clip(`${label}的环境检测超时了，命令可能卡住了。`, max);
	}
	if (verdict.reason === "signal") {
		return clip(`${label}的环境检测被系统中断了。`, max);
	}
	if (triedInstall) {
		return clip(`${label}的环境还是装不上，环境安装出错。`, max);
	}
	return clip(`${label}的环境没准备好，缺少依赖。`, max);
}

/** 截断到长度上限（保留尾部省略号）。 */
function clip(value, max) {
	const text = String(value ?? "");
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}

/**
 * 跑一遍环境准备流程：检查 → （失败且有 install 时）装 → 复检。
 *
 * ## 为什么把它抽成一个纯执行函数（而不是留在某个"检测器"对象里）
 *
 * 它现在被**命令行**调用（专家的工具），而不是被 HTTP 路由调用。做成无状态
 * 的一次函数，就意味着整个流程没有隐藏状态：给定 spec 与 exec，结果完全确定，
 * 单测用替身喂输入即可穷举（不需要构造对象、不需要清理缓存）。
 *
 * ## 顺序为什么是「装完必须复检」
 *
 * `install` 命令**成功**不等于环境就好了：它可能装到了别的 Python、装完还
 * 需要配 PATH、或者装的版本不对。所以判定一律以**复检的 check** 为准
 * —— 不看 install 的退出码。反过来说，install **失败**也不能直接判死：
 * 它可能只是"包已存在"之类的无害报错，而复检照样通过（`tests/env-check`
 * 有这条对照）。
 *
 * @param spec - `normalizeEnvSpec()` 的结果。
 * @param options - `{ exec, cwd, logger }`。
 *   `exec` 可注入（`(cmd, opts) => Promise<{code,signal,timedOut,stdout,stderr}>`），
 *   默认走 `node:child_process.exec`；单测用替身，**不做真实进程调用**。
 * @returns `{ ok, declared, triedInstall, verdict }`。
 */
export async function runEnvPreparation(spec, options = {}) {
	const normalized = spec ?? normalizeEnvSpec(null);
	// 没声明就不准备 —— 这是"视为通过"，不是"准备失败"。两者含义完全不同
	//（后者会让任务带着失败态进台账）。
	if (normalized.declared !== true) {
		return { ok: true, declared: false, triedInstall: false, verdict: { ok: true, reason: "ok", detail: "" } };
	}
	const runExec = typeof options.exec === "function" ? options.exec : defaultExec;
	const logger = options.logger ?? null;

	/** 跑一条命令；替身抛错也当"不通过"，不能让准备流程把任务链路带崩。 */
	const runOne = async (cmd, timeoutMs) => {
		try {
			return await runExec(cmd, { timeoutMs, cwd: options.cwd ?? process.cwd() });
		} catch (error) {
			return { code: null, signal: null, timedOut: false, stdout: "", stderr: String(error?.message ?? error) };
		}
	};

	let verdict = classifyProbe(await runOne(normalized.check, normalized.timeoutMs));
	let triedInstall = false;
	if (verdict.ok !== true && normalized.install !== "") {
		triedInstall = true;
		// 安装输出可能很长，不进 verdict.detail（那是给文案用的）；只记结论。
		const installed = classifyProbe(await runOne(normalized.install, normalized.installTimeoutMs));
		logger?.info?.(`voice-assistant: 环境安装 —— ${installed.ok ? "成功" : installed.reason}`);
		// 复检是唯一判据（见函数注释）。
		verdict = classifyProbe(await runOne(normalized.check, normalized.timeoutMs));
	}
	if (verdict.ok !== true) {
		logger?.warn?.(`voice-assistant: 环境准备未通过 —— ${verdict.reason}：${verdict.detail}`);
	}
	return { ok: verdict.ok === true, declared: true, triedInstall, verdict };
}

/**
 * 默认执行器：走系统 shell。
 *
 * 把 `node:child_process` 的 `error` 形状翻译成 `classifyProbe` 认的字段。
 * `exec` 在非零退出时**也**走 error 分支，所以 `code`/`stdout`/`stderr` 要从
 * error 上取 —— 只读 resolve 参数会得到"命令没输出"的错觉。
 *
 * 命令来自**用户自己的专家定义文件**（`~/.dsh/voice-assistant/experts/`），
 * 与 DSH 专家 agent 本身能执行命令是同一信任级别 —— 这不是"用户输入未经
 * 校验"的注入面，专家定义本来就等价于"让这个 agent 干什么"。所以交给系统
 * shell 解析（用户会写管道、`&&`），而不是自己实现一个半吊子的 argv 切分。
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

/**
 * 拼出专家回报状态要用的命令行（**唯一**一处拼法）。
 *
 * ## 为什么要有这个 helper 而不是在各处拼字符串
 *
 * 这条命令会出现在**两处**：任务书（专家照着敲）与排障日志/health（人看）。
 * 两处各拼一遍，只要一处漏了 `--no-warnings` 或路径带了空格没加引号，
 * 就会出现"专家敲了但报错"而这种错**只有真机才暴露**（路径含空格是本项目
 * 的已知现实）。集中一处，改一处就对两处生效。
 *
 * ## 为什么带 `--no-warnings`
 *
 * `node:sqlite` 每次都会往 stderr 打一条 ExperimentalWarning。专家看到
 * 一条"ExperimentalWarning"很容易误以为**自己的操作失败**，进而陷入无谓
 * 的排查（真机试过）。压掉它，让 CLI 的 stderr **只**承载真正的错误。
 *
 * @param options - `{ nodePath, cliPath, dbFile, expertsDir }`。
 * @returns 可粘贴执行的命令前缀（不含具体动作）。
 */
export function envReporterCommand(options = {}) {
	const node = String(options.nodePath ?? "").trim() || "node";
	const cli = String(options.cliPath ?? "").trim();
	const db = String(options.dbFile ?? "").trim();
	const expertsDir = String(options.expertsDir ?? "").trim();
	if (cli === "") return "";
	const parts = [quoteIfNeeded(node), "--no-warnings", quoteIfNeeded(cli)];
	if (db !== "") parts.push("--db", quoteIfNeeded(db));
	// 专家目录：`prepare` 要用它去读**这位专家自己声明的**检测/安装命令。
	//
	// 为什么由宿主告知而不是让 CLI 自己猜：用户可以把 `routing.expertDirs`
	// 配成任意目录（`effectiveConfig` 里那一层就是干这个的）。CLI 自己按
	// `~/.dsh/voice-assistant/experts` 去猜，在自定义目录的部署上会**读不到
	// 声明**，然后表现为"专家说它没声明环境"——静默失效。宿主手里有真值，
	// 就由宿主传下去（与 `dbFile` 同一条纪律）。
	if (expertsDir !== "") parts.push("--experts-dir", quoteIfNeeded(expertsDir));
	return parts.join(" ");
}

/** 路径含空格/特殊字符时加引号（Windows 与 POSIX 都认双引号）。 */
function quoteIfNeeded(value) {
	const text = String(value ?? "");
	if (text === "") return '""';
	if (/[\s"'&|<>()^]/.test(text)) return `"${text.replace(/"/g, '\\"')}"`;
	return text;
}

/**
 * 组装交给专家的**环境准备任务书**（需求变更的核心交付物之一）。
 *
 * ## 为什么必须写成一段"任务书"而不是一条命令
 *
 * 专家是个 LLM agent，它需要知道的不只是"跑什么"，还有：**什么时候跑**
 * （干活之前）、**失败了该怎么办**（停下、别硬跑、报上去）、**怎么让用户
 * 看得见**（调那个 CLI）。只给它一条命令，它很可能"边跑任务边顺便装一下"，
 * 于是环境失败被埋进任务失败的噪音里 —— 用户听到的是"任务出错了"，
 * 而真正原因是"环境没装上"，两者的处置完全不同。
 *
 * ## 为什么明确写"报完再动手"
 *
 * 这是需求 4 那个状态序列的现实约束：`env_checking → env_ok → running`
 * 要能被**用户看见**，就必须在动手之前先报 `env_ok`。若专家装完就直接开干、
 * 最后才报，用户在中间那几分钟问进度只会听到"正在检测环境"——而它其实
 * 早就在跑任务了。状态报得越早，进度就越准。
 *
 * ## 没有声明 env 时返回空串
 *
 * 调用方据此**跳过注入**（与"不往提示词里塞空段"那条纪律一致）。
 *
 * @param params - `{ taskId, short, label, spec, cliCommand }`。
 * @returns 任务书文本；不需要准备时返回空串。
 */
export function composeEnvBriefing(params = {}) {
	const spec = params.spec ?? normalizeEnvSpec(null);
	if (spec.declared !== true) return "";
	const taskId = String(params.taskId ?? "").trim();
	if (taskId === "") return "";
	const label = String(params.label ?? "").trim() || "你";
	const code = renderShortCode(params.short);
	const cli = String(params.cliCommand ?? "").trim();

	const lines = [
		"【环境准备（在动手干活之前先做完这一步）】",
		`这件事在任务台账里的编号是 ${code !== "" ? `${code}（id: ${taskId}）` : `id: ${taskId}`}。`,
		"你所在领域的环境是你自己的事 —— 请先确认它可用，再开始处理任务。",
	];
	if (spec.check !== "") lines.push(`检测命令：${spec.check}`);
	if (spec.install !== "") lines.push(`需要时用它安装：${spec.install}`);
	lines.push("");
	// 汇报命令单独成段：专家最容易漏的就是这一步，而漏了它用户在界面上
	// **看不到任何进展**（状态永远停在「环境检测中」）。
	lines.push("**做完上面这一步之后，必须回报状态**（否则用户看不到进度）：");
	if (cli !== "") {
		// ## 为什么让专家敲 `prepare` 而不是手敲 `set --status env_ok`
		//
		// 手敲 `set` 要求专家**自己**先检测、再安装、再复检、最后决定报哪个
		// 状态。这里每一步都可能漏：漏复检（装到别的 Python 也算成功）、
		// 漏安装直接报失败、或者装完看到退出码 0 就报 `env_ok`。而这些漏法
		// 全都是**静默**的 —— 状态报上去了、界面看着正常，环境其实没好。
		//
		// `prepare` 把整条流程与那条判据（复检是唯一判据）交给宿主侧代码执行，
		// 并且**检测结论直接决定写哪个状态**：专家无法谎报或漏判。
		// 它只需要敲一句，剩下的由同一份判据保证。
		lines.push("最省事的做法是敲这一句 —— 它会替你跑完检测、按需安装、**复检**，");
		lines.push("并按真实结论写好状态（环境好不好由检测说了算，不由你判断）：");
		lines.push("```");
		lines.push(`${cli} prepare --task ${quoteIfNeeded(taskId)}`);
		lines.push("```");
		lines.push("退出码 0 = 环境就绪，可以开始干活；非零 = 未就绪（状态已如实落库，用户能看到）。");
		lines.push("只想看看环境如何、先不动台账，加 `--check-only`。");
		lines.push("");
		lines.push("（也可以手工跑上面的检测/安装命令，然后用 `set` 自己报状态；但请注意：");
		lines.push("判定一律以**复检结果**为准，`install` 的退出码不作数。）");
		lines.push("环境准备好、正式开始处理任务时，把状态更新为 `running`：");
		lines.push("```");
		lines.push(`${cli} set --task ${quoteIfNeeded(taskId)} --status running`);
		lines.push("```");
	} else {
		// 拿不到命令时**如实说明**，而不是编一条可能不对的命令给专家敲。
		lines.push(`请通过任务状态接口把本任务（id: ${taskId}）的状态更新为 \`env_ok\`（失败则 \`env_failed\`）。`);
	}
	lines.push("");
	lines.push(`状态就用上面这几个词，不要自己换说法 —— 「${label}」这类称呼是给用户听的，台账里要的是标准值。`);
	return lines.join("\n");
}

/**
 * 给宿主用的**环境声明自省**（health 可见）。
 *
 * 旧版这里报的是缓存条目与探测次数；那些概念随缓存一起删掉了。现在真正
 * 有价值的排障信息是：**哪些专家声明了 env、各自要准备什么**。用户看到
 * "某专家的环境老是装不上"时，第一件事就是确认它的声明写了什么。
 *
 * @param workers - `normalized.routing.workers`（`[{id,label,env}]`）。
 * @returns `{ mode, experts }`。
 */
export function describeEnvDeclarations(workers) {
	const list = Array.isArray(workers) ? workers : [];
	const experts = [];
	for (const worker of list) {
		const spec = normalizeEnvSpec(worker?.env);
		if (spec.declared !== true) continue;
		experts.push({
			id: String(worker?.id ?? ""),
			label: String(worker?.label ?? worker?.id ?? ""),
			check: spec.check,
			install: spec.install,
			timeoutMs: spec.timeoutMs,
		});
	}
	// `mode: "expert"` 是刻意的显式标记：排障时要能一眼看出"环境检测归专家"
	// 这件事，而不是从"没有 envCheck 字段"去推断（那要靠猜）。
	return { mode: "expert", experts };
}

/** 状态值 → 是否能被专家上报（防专家报一个不存在的状态）。 */
export function isReportableEnvStatus(status) {
	return status === TASK_STATUS.ENV_OK || status === TASK_STATUS.ENV_FAILED || status === TASK_STATUS.RUNNING;
}
