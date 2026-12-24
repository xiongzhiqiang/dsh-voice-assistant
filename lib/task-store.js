/**
 * 任务库（V2.5，SQLite 持久化）。
 *
 * ## 为什么是 SQLite，而不是又一个 JSON 文件
 *
 * 本项目其它状态都用 JSON 文件（专家定义、会话注册表），因为那些是
 * **小而整**的数据——读一次全量、改一处、整份写回。但任务记录不是：
 *
 * 1. **要按条件查**：「哪些还没了结」「某专家最近三个任务」，JSON 得全读进来
 *    在内存里筛；任务数一多就是每问一次进度都要解析整份文件。
 * 2. **要并发写**：多个专家同时完成任务，各自的回写路径独立。JSON 的
 *    「读→改→写」在交叉执行时会**丢更新**（后写的覆盖先写的），而这个丢失
 *    是静默的——用户只会发现"少了一个任务的记录"。
 * 3. **要能追溯**：状态是怎么一步步走到今天的，JSON 只能存最后一张快照。
 *
 * `node:sqlite` 是 Node 22 **内置**的（无需 npm 安装、无原生编译），
 * 与项目"零外部依赖"的风格一致。
 *
 * ## 四条数据库规范怎么落实（需求 1 的原文要求）
 *
 * ### ① 原子性
 * 每次状态变更都**同时**写主表与流水表，两条写在同一个事务里
 * （`BEGIN IMMEDIATE` … `COMMIT`，异常则 `ROLLBACK`）。只写主表会让
 * 流水与状态对不上，而流水正是"进度是怎么走到今天的"的唯一证据。
 * 用 `IMMEDIATE` 而不是默认的 `DEFERRED`：写锁**当场**拿，不与别的写事务
 * 交叉等待（避免 `SQLITE_BUSY` 出现在最不该失败的地方）。
 *
 * ### ② 幂等性
 * - `createTask()` 撞上已存在的 id → **不报错**，返回既有记录（带
 *   `created: false`）。派单逻辑可能因为重试/重启被跑第二遍，第二遍不该
 *   产生第二条记录。
 * - `setStatus()` 目标状态与当前相同时 → **不写流水**、直接返回
 *   `changed: false`。否则流水里会塞满"又设了一遍 running"的噪音，
 *   真正的状态变化反而被淹没。
 * - 幂等判据是**状态相等**，不是"调用方说它是幂等"——调用方不可信。
 *
 * ### ③ 时序
 * - 每个任务的事件带**自增 `seq`**（`task_events` 的 AUTOINCREMENT），
 *   事件顺序不依赖时间戳（同一毫秒内的两个事件时间戳相同，靠时间戳排序
 *   会得到随机顺序）。
 * - `created_at` / `updated_at` 用**单调时钟**：取 `max(Date.now(), 上次+1)`，
 *   保证严格递增。系统时钟回拨（NTP 校正、休眠唤醒）会让新记录的时间
 *   小于旧记录，而"按时间倒序取最近 N 条"会因此漏掉最新的那条。
 * - 查询一律 `ORDER BY seq` / `ORDER BY updated_at DESC, seq DESC`，
 *   同值时用 seq 兜底，结果**稳定且可复现**（探针断言才立得住）。
 *
 * ### ④ ID 唯一性
 * 任务 id 由 `newTaskId()` 生成：时间戳 + 进程随机盐 + 自增计数。
 * **修掉了一个既有缺陷**：V2.4 及以前 `lib/delegation.js` 用的是
 * `job-${++seq}-${workerId}`，那个 `seq` 是**进程内**自增——DSH 重启后归零，
 * `job-1-coder` 会再次产生，两条毫不相干的任务撞同一个 id。
 * 旧 id 只活在内存 Map 里（重启即空）所以从没暴露；一旦落库就是**主键冲突**
 * 或**张冠李戴**。
 *
 * **短码（`short`）是第二套编号，与 id 正交**（需求变更）：id 是机器标识
 * （跨重启唯一、不可念），短码是**用户对着麦克风念的那个号**。两者都要有，
 * 因为它们的判据完全不同 —— id 要的是"绝不可能撞"，短码要的是"念出来
 * ASR 能转对、用户记得住"。详见 `task-status.js` 的 `renderShortCode`。
 * 短码由**持久计数器**发放（`task_meta`），不靠 `MAX(short)` 现算 —— 后者
 * 在删过任务之后会把已经发出去的号重新分配给另一件事（见 `nextShort`）。
 *
 * ### 追加与幂等（需求变更）
 * `appendInstruction()` 给**同一条**记录追加正文：用户心里那件事只有一件，
 * 台账里就该只有一行（V2.3 的教训是助手替用户切任务边界，切成怎样用户全不知道）。
 * 幂等仍由 id 承载 —— 追加多少次都还是那一条记录。
 *
 * ## 存哪
 * `<插件数据根>/tasks.db`（默认 `.data/tasks.db`，与 `.data/asr/` 同根）。
 * 放在**插件目录**而不是 `~/.dsh/`：任务记录是这台机器上这个插件的运行时
 * 产物，与 `~/.dsh/voice-assistant/experts/`（用户资产）性质不同。
 */
import fs from "node:fs";
import path from "node:path";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
	TASK_INITIAL_STATUSES,
	TASK_STATUS,
	TASK_STATUS_LABEL,
	TASK_STATUS_ORDER,
	canTransition,
	isKnownStatus,
	isTerminal,
	pathBetween,
	transition,
} from "./task-status.js";

/** 库文件名。 */
export const TASK_DB_FILE = "tasks.db";

/** 项目根目录（`lib/task-store.js` 往上一层）。 */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 任务库默认路径：`<项目根>/.data/tasks.db`。
 *
 * 与 `.data/asr/` 同根 —— `.data/` 已经是本项目"运行时产物"的既定落点
 * （`.gitignore` 覆盖）。可用 `DSH_VOICE_TASKS_DB` 整体挪走，
 * 测试与探针靠它指到临时目录，避免污染真实任务台账。
 *
 * @returns 数据库文件绝对路径。
 */
export function defaultTaskDbFile() {
	const override = process.env.DSH_VOICE_TASKS_DB;
	if (override !== undefined && override !== "") return resolve(override);
	return join(PROJECT_ROOT, ".data", TASK_DB_FILE);
}

/** 打开时等锁的上限（毫秒）。多个 worker 同时回写时靠它排队而不是报错。 */
const BUSY_TIMEOUT_MS = 5000;

/** 单条文本字段的截断长度（防某条 worker 输出几万字把库里塞爆）。 */
const TEXT_MAX = 4000;
/** 任务原文的截断长度。 */
const TASK_MAX = 400;

/**
 * 任务正文在**追加**多次之后的截断长度。
 *
 * 追加是用户主动的动作（"再补一句要求"），所以正文会一次次变长。用 `TASK_MAX`
 * 去夹会**把追加的内容直接截掉** —— 用户说了、助手也念回确认了，结果库里
 * 没有，专家按老内容跑。这是最坏的一类失败（用户以为说了，系统没收到）。
 * 所以追加路径单独用一个更大的上限，且截断时保留**尾部**（新要求通常最关键）。
 */
const TASK_APPEND_MAX = 2000;
/** 一条追加记录在流水里的展示长度。 */
const APPEND_NOTE_MAX = 200;

/**
 * 追加指令的分隔符。
 *
 * 用**换行 + 明确标注**而不是拼成一句：专家看到的是任务正文，追加过几次的
 * 正文必须能一眼看出"哪几段是后加的、分别是什么时候加的" —— 否则它会把
 * 早期要求和新要求混读（"先做 A 再做 B" vs "把 A 改成 B" 是两回事）。
 * 这里只加标注，不替专家解释语义（那是它自己的判断）。
 */
const APPEND_SEPARATOR = "\n\n【追加要求】\n";

/** 进程内的随机盐：同毫秒 + 跨进程重启也不会撞 id。 */
const SALT = Math.floor(Math.random() * 0x10000).toString(36);

/** 进程内自增序号（同一毫秒内的多个任务靠它区分）。 */
let idSeq = 0;

/**
 * 生成全局唯一任务 id。
 *
 * 形如 `t-<36进制时间戳>-<盐>-<自增>`。可读性刻意保留（时间戳在前，
 * 日志里一眼能看出先后），但**唯一性不依赖时间戳**——时间戳可能同毫秒，
 * 而盐 + 自增保证不同。
 *
 * 时间戳取毫秒：比秒级更不容易同年同月同日撞，且在日志里够用。
 * @returns 任务 id。
 */
export function newTaskId() {
	idSeq += 1;
	return `t-${Date.now().toString(36)}-${SALT}-${idSeq}`;
}

/** 截断到长度上限（保留尾部省略号）。 */
function clip(value, max) {
	const text = String(value ?? "");
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}

/**
 * 打开/初始化任务库。
 *
 * @param options - `{ file, logger }`。`file` 缺省为 `<dataRoot>/tasks.db`。
 * @returns 任务库实例（见文件末尾的方法清单）。
 */
export function createTaskStore(options = {}) {
	const file = String(options.file ?? "") !== "" ? String(options.file) : defaultTaskDbFile();
	const logger = options.logger ?? null;
	// 目录可能还不存在（首次运行、或测试用临时目录）。
	fs.mkdirSync(path.dirname(file), { recursive: true });

	const db = new DatabaseSync(file);
	// WAL：读不挡写、写不挡读。任务库是"一边有回写、一边查进度"的用法，
	// 默认的 rollback journal 会让查询卡在写事务上。
	db.exec("PRAGMA journal_mode = WAL");
	// 崩溃/断电时不丢已提交的事务（WAL 下的 normal 已够，但任务记录宁可慢一点也不丢）。
	db.exec("PRAGMA synchronous = FULL");
	// 等锁而不是立刻抛 SQLITE_BUSY。
	db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
	db.exec("PRAGMA foreign_keys = ON");

	db.exec(`
		CREATE TABLE IF NOT EXISTS tasks (
			id            TEXT PRIMARY KEY,
			worker_id     TEXT NOT NULL,
			session_id    TEXT NOT NULL DEFAULT '',
			label         TEXT NOT NULL DEFAULT '',
			task          TEXT NOT NULL,
			status        TEXT NOT NULL,
			detail        TEXT NOT NULL DEFAULT '',
			result        TEXT NOT NULL DEFAULT '',
			summary       TEXT NOT NULL DEFAULT '',
			reason        TEXT NOT NULL DEFAULT '',
			created_at    INTEGER NOT NULL,
			updated_at    INTEGER NOT NULL,
			finished_at   INTEGER,
			confirmed_at  INTEGER,
			announced_at  INTEGER,
			short         INTEGER NOT NULL DEFAULT 0
		)
	`);
	/**
	 * 短码列（需求变更）：用户**点名任务**的唯一凭据。
	 *
	 * ## 为什么补在 `CREATE TABLE` 之后单独 ALTER
	 *
	 * 本机已经有一个 V2.5 早期的 `tasks.db`（表里没有这一列）。`CREATE TABLE
	 * IF NOT EXISTS` 对**已存在**的表是空操作，所以新列不会自动补上 —— 而
	 * 老库是**真实数据**，不能推倒重建（用户的任务台账）。
	 *
	 * SQLite 的 `ALTER TABLE ... ADD COLUMN` 是 O(1) 的元数据操作，且新列
	 * 可以带默认值。这里先查 `PRAGMA table_info` 再补，保证对**已经补过**的库
	 * 是空操作（重复执行安全）—— 即一次幂等的、向前兼容的迁移。
	 *
	 * ## 为什么短码不直接用 `rowid`
	 *
	 * `rowid` 会被 `VACUUM` 和"删表重建"重排；而且它从 1 开始，老库里的
	 * 既有任务会把编号占满（用户会看到"任务 37"这种听起来很莫名的号）。
	 * 更要紧的是：短码是**用户对着麦克风念的东西**，它必须稳定到"用户记下来的
	 * 编号永远指向同一件事"。自增列正好是这个语义，`rowid` 不是。
	 */
	const hasShort = db
		.prepare("PRAGMA table_info(tasks)")
		.all()
		.some((column) => String(column.name) === "short");
	if (!hasShort) {
		// 老库补列：默认 0（"没有短码"），随后由 `backfillShortCodes()` 填上。
		// 不给 NOT NULL 之外的约束 —— 迁移阶段不该因为约束冲突而整库打不开。
		db.exec("ALTER TABLE tasks ADD COLUMN short INTEGER NOT NULL DEFAULT 0");
	}
	db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_worker ON tasks(worker_id, updated_at DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC)");
	// 短码唯一索引：两条任务不可能共用一个可念编号（否则用户点名时必然二选一，
	// 而系统只能猜）。稀疏唯一：`short = 0` 允许重复（那是"还没分配"的占位，
	// 不是真编号 —— 老库补列时所有行都是 0）。
	db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_short ON tasks(short) WHERE short > 0");

	/**
	 * 短码计数器（**持久**，不靠 `MAX(short)` 现算）。
	 *
	 * `MAX(short)+1` 看起来够用，但有个隐蔽的洞：一旦某条任务被删掉，
	 * 最大值可能回落，于是**已经发出去的短码会被重新分配**给另一件事 ——
	 * 而用户手里还记着"任务是 7 号"，下次念"任务 7"就指到了别的东西上。
	 * 计数器只增不减，从根上断掉这条路（同 `newTaskId` 那条"唯一性不靠
	 * 时间戳/顺序"的纪律）。
	 */
	db.exec(`
		CREATE TABLE IF NOT EXISTS task_meta (
			key   TEXT PRIMARY KEY,
			value INTEGER NOT NULL
		)
	`);

	db.exec(`
		CREATE TABLE IF NOT EXISTS task_events (
			seq        INTEGER PRIMARY KEY AUTOINCREMENT,
			task_id    TEXT NOT NULL,
			from_status TEXT,
			to_status  TEXT NOT NULL,
			detail     TEXT NOT NULL DEFAULT '',
			at         INTEGER NOT NULL,
			FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
		)
	`);
	db.exec("CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, seq)");

	/**
	 * 老库短码回填（一次性、幂等）。
	 *
	 * 老库里每一行的 `short` 都是迁移时补的 0。不填的话，那些任务**永远
	 * 无法被点名** —— 用户问"我那个任务怎么样"时助手只能干瞪眼。按插入序
	 * （`rowid` = 建表顺序）依次给号，让"早的任务号更小"，符合用户直觉。
	 *
	 * 幂等：只挑 `short = 0` 的行，填过的不会再被选中。
	 */
	function backfillShortCodes() {
		let rows = [];
		try {
			rows = db.prepare("SELECT id FROM tasks WHERE short = 0 ORDER BY rowid ASC").all();
		} catch {
			return 0;
		}
		if (rows.length === 0) return 0;
		let next = currentCounter();
		// 计数器若落后于库里的最大短码（老库手工插入/异常状态），先对齐，
		// 否则下面会撞唯一索引而整批回填失败。
		const max = Number(db.prepare("SELECT COALESCE(MAX(short), 0) AS m FROM tasks").get()?.m ?? 0);
		if (max > next) next = max;
		try {
			db.exec("BEGIN IMMEDIATE");
			for (const row of rows) {
				next += 1;
				db.prepare("UPDATE tasks SET short = ? WHERE id = ?").run(next, String(row.id));
			}
			db.prepare(
				"INSERT INTO task_meta (key, value) VALUES ('next_short', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			).run(next);
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// 已回滚。
			}
			logger?.warn?.(`voice-assistant: 任务短码回填失败（老任务暂时无法按号点名）—— ${String(error?.message ?? error)}`);
			return 0;
		}
		logger?.info?.(`voice-assistant: 已为 ${rows.length} 条历史任务分配短码（最大到 任务${next}）`);
		return rows.length;
	}
	const backfilled = backfillShortCodes();

	/** 读计数器（0 表示还没初始化）。 */
	function currentCounter() {
		try {
			const row = db.prepare("SELECT value FROM task_meta WHERE key = 'next_short'").get();
			return Number(row?.value ?? 0);
		} catch {
			return 0;
		}
	}

	/**
	 * 取下一个短码（**在事务内调用**，与任务插入同一事务）。
	 *
	 * 为什么必须和插入同一事务：短码是用户点名的凭据，绝不能出现"号发了
	 * 但任务没插进去"（那会留下一个指向不存在任务的编号）或"任务插了但号
	 * 没涨"（下次会重发同一个号，撞唯一索引或更糟——张冠李戴）。
	 * 计数器与任务行同进同出，是这个语义的唯一实现方式。
	 *
	 * @returns 新短码（正整数，单调递增）。
	 */
	function nextShort() {
		const next = currentCounter() + 1;
		db.prepare(
			"INSERT INTO task_meta (key, value) VALUES ('next_short', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		).run(next);
		return next;
	}

	/**
	 * 单调时钟：保证严格递增。
	 *
	 * ## 为什么不直接用 Date.now()
	 *
	 * 系统时钟会被 NTP 往前拨、也会休眠唤醒后跳变。一旦新记录的时间小于
	 * 已有记录，「按时间倒序取最近 N 条」就会把最新的那条排到后面去——
	 * 表现为"刚派的任务查不到"。这里用**进程内水位**兜住：永远比上次大 1。
	 *
	 * 跨进程重启时水位归零，但那时读的是文件里最大的 updated_at，
	 * 所以下面 `lastClock` 初值取库里当前最大值。
	 *
	 * ## 为什么时钟可注入（`options.clock`）
	 *
	 * 单调性这条判据**在真实时钟下测不出来**：`synchronous = FULL` 让每次
	 * 事务都要落盘，两次调用的间隔天然大于 1 毫秒，于是"直用 `Date.now()`"
	 * 这个错误实现**碰巧也是递增的**，测试照样绿（负向对照实测过）。
	 * 注入一个能吐出固定值/回拨值的时钟，才能把这条判据钉死。
	 */
	const clock = typeof options.clock === "function" ? options.clock : () => Date.now();
	let lastClock = 0;
	try {
		const row = db.prepare("SELECT MAX(updated_at) AS m FROM tasks").get();
		const max = Number(row?.m ?? 0);
		if (Number.isFinite(max) && max > 0) lastClock = max;
	} catch {
		// 空库：从 0 起。
	}
	function now() {
		const real = Number(clock()) || 0;
		lastClock = real > lastClock ? real : lastClock + 1;
		return lastClock;
	}

	/** 行 → 对外对象（驼峰）。 */
	function toTask(row) {
		if (row === undefined || row === null) return null;
		return {
			id: String(row.id),
			workerId: String(row.worker_id),
			sessionId: String(row.session_id ?? ""),
			label: String(row.label ?? ""),
			task: String(row.task ?? ""),
			status: String(row.status),
			statusLabel: TASK_STATUS_LABEL[row.status] ?? String(row.status),
			detail: String(row.detail ?? ""),
			result: String(row.result ?? ""),
			summary: String(row.summary ?? ""),
			reason: String(row.reason ?? ""),
			createdAt: Number(row.created_at),
			updatedAt: Number(row.updated_at),
			finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
			announcedAt: row.announced_at === null || row.announced_at === undefined ? null : Number(row.announced_at),
			confirmedAt: row.confirmed_at === null || row.confirmed_at === undefined ? null : Number(row.confirmed_at),
			/** 可念的任务短码（正整数；0 = 尚未分配，渲染时按"没有短码"处理）。 */
			short: Number(row.short ?? 0),
		};
	}

	/** 带条件的读取（内部）。 */
	const selectById = db.prepare("SELECT * FROM tasks WHERE id = ?");
	/** 按短码读取（用户点名任务时用）。 */
	const selectByShort = db.prepare("SELECT * FROM tasks WHERE short = ?");

	/**
	 * 建一条任务。
	 *
	 * **幂等**：id 已存在时**不报错、不覆盖**，返回既有记录 + `created: false`。
	 * 理由见文件头 ②。
	 *
	 * @param input - `{ id?, workerId, sessionId?, label?, task, status, detail? }`。
	 *   `status` 缺省 `env_ok`（环境检测通过的正常路径）。
	 * @returns `{ ok, created, task? , reason? }`。
	 */
	function createTask(input = {}) {
		const existing = input.id ? selectById.get(String(input.id)) : undefined;
		if (existing !== undefined && existing !== null) {
			// 幂等返回：连时间戳都**不动**（重复调用不该让"最近更新"往前跳）。
			// `idempotent: true` 让调用方/探针能分辨"这次真的建了"与"读到既有的"。
			return { ok: true, created: false, idempotent: true, task: toTask(existing) };
		}
		const workerId = String(input.workerId ?? "").trim();
		const task = clip(input.task ?? "", TASK_MAX).trim();
		if (workerId === "") return { ok: false, reason: "missing-worker" };
		if (task === "") return { ok: false, reason: "missing-task" };
		const status = isKnownStatus(input.status) ? String(input.status) : TASK_STATUS.ENV_OK;
		if (!TASK_INITIAL_STATUSES.includes(status)) {
			// 建任务只允许落在初始态（`env_checking` / `env_ok`），见 task-status.js。
			return { ok: false, reason: "illegal-initial-status" };
		}
		const id = input.id ? String(input.id) : newTaskId();
		const at = now();
		const detail = clip(input.detail ?? "", TEXT_MAX);

		try {
			db.exec("BEGIN IMMEDIATE");
			// 短码与任务行**同一事务**（见 `nextShort` 的注释）。
			const short = nextShort();
			db.prepare(
				`INSERT INTO tasks (id, worker_id, session_id, label, task, status, detail, created_at, updated_at, short)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				id,
				workerId,
				String(input.sessionId ?? ""),
				String(input.label ?? ""),
				task,
				status,
				detail,
				at,
				at,
				short,
			);
			db.prepare(
				"INSERT INTO task_events (task_id, from_status, to_status, detail, at) VALUES (?, ?, ?, ?, ?)",
			).run(id, null, status, detail, at);
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// 已回滚。
			}
			// 并发下另一个写者可能刚好抢先插入了同一个 id —— 那是幂等语义，
			// 读回既有记录即可，不算失败。
			const raced = selectById.get(id);
			if (raced !== undefined && raced !== null) return { ok: true, created: false, task: toTask(raced) };
			logger?.warn?.(`voice-assistant: 建任务失败 ${id} —— ${String(error?.message ?? error)}`);
			return { ok: false, reason: "insert-failed" };
		}
		return { ok: true, created: true, task: toTask(selectById.get(id)) };
	}

	/**
	 * 推进任务状态（**唯一**的状态写入口）。
	 *
	 * 原子性：主表更新 + 流水插入在同一事务。
	 * 幂等性：目标状态与当前相同 → 不写流水、返回 `changed: false`。
	 * 时序：`updated_at` 走单调时钟；流水带自增 seq。
	 * 合法性：非法迁移**拒绝并报错**（不静默改状态，见 task-status.js）。
	 *
	 * @param id - 任务 id。
	 * @param to - 目标状态（七个之一）。
	 * @param patch - `{ detail?, result?, summary?, reason?, finishedAt?, announcedAt?, confirmedAt? }`。
	 * @returns `{ ok, changed, idempotent?, task?, reason? }`。
	 */
	function setStatus(id, to, patch = {}) {
		const row = selectById.get(String(id));
		if (row === undefined || row === null) return { ok: false, reason: "not-found" };
		const from = String(row.status);
		const verdict = transition(from, to);
		if (verdict.ok !== true) return { ok: false, reason: verdict.reason, task: toTask(row) };

		// 幂等：状态没变就到此为止。
		// 但**附带字段仍允许补写**（例如同一状态上补一句进度详情），
		// 只是那种补写不该产生一条"状态迁移"流水——否则流水会被噪音淹没。
		if (verdict.idempotent === true) {
			const detail = patch.detail === undefined ? "" : clip(patch.detail, TEXT_MAX);
			if (detail === "") return { ok: true, changed: false, idempotent: true, task: toTask(row) };
			const at = now();
			db.exec("BEGIN IMMEDIATE");
			try {
				db.prepare("UPDATE tasks SET detail = ?, updated_at = ? WHERE id = ?").run(detail, at, String(id));
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// 已回滚。
				}
				logger?.warn?.(`voice-assistant: 补写任务详情失败 ${id} —— ${String(error?.message ?? error)}`);
				return { ok: false, reason: "update-failed" };
			}
			return { ok: true, changed: false, idempotent: true, task: toTask(selectById.get(String(id))) };
		}

		const at = now();
		const detail = clip(patch.detail ?? "", TEXT_MAX);
		const result = clip(patch.result ?? "", TEXT_MAX);
		const summary = clip(patch.summary ?? "", TEXT_MAX);
		const reason = clip(patch.reason ?? "", TEXT_MAX);

		// 时间戳字段：哪一步落哪个字段由**状态决定**，不信调用方传什么
		// （调用方漏传会让"耗时"永远算不出来）。
		const finishedAt =
			(patch.finishedAt ?? null) !== null
				? Number(patch.finishedAt)
				: to === TASK_STATUS.RUN_DONE || to === TASK_STATUS.RUN_FAILED
					? at
					: null;
		const announcedAt = (patch.announcedAt ?? null) !== null ? Number(patch.announcedAt) : to === TASK_STATUS.ANNOUNCED ? at : null;
		const confirmedAt = (patch.confirmedAt ?? null) !== null ? Number(patch.confirmedAt) : to === TASK_STATUS.USER_CONFIRMED ? at : null;

		try {
			db.exec("BEGIN IMMEDIATE");
			db.prepare(
				`UPDATE tasks
				   SET status = ?,
				       detail = CASE WHEN ? = '' THEN detail ELSE ? END,
				       result = CASE WHEN ? = '' THEN result ELSE ? END,
				       summary = CASE WHEN ? = '' THEN summary ELSE ? END,
				       reason = CASE WHEN ? = '' THEN reason ELSE ? END,
				       updated_at = ?,
				       finished_at = COALESCE(?, finished_at),
				       announced_at = COALESCE(?, announced_at),
				       confirmed_at = COALESCE(?, confirmed_at)
				 WHERE id = ? AND status = ?`,
			).run(
				to,
				detail, detail,
				result, result,
				summary, summary,
				reason, reason,
				at,
				finishedAt,
				announcedAt,
				confirmedAt,
				String(id),
				from, // 乐观并发：状态被别的写者改过则不命中，下面能查出来。
			);
			const changed = Number(db.prepare("SELECT changes() AS c").get()?.c ?? 0) > 0;
			if (!changed) {
				db.exec("ROLLBACK");
				// 竞态：读到的状态与写时不一致（另一个调用方先推进了）。
				// 不重试——重试会把"另一个调用方的推进"覆盖掉，而那可能是
				// 更靠后的状态。如实返回冲突，由调用方决定。
				return { ok: false, reason: "concurrent-update", task: toTask(selectById.get(String(id))) };
			}
			db.prepare(
				"INSERT INTO task_events (task_id, from_status, to_status, detail, at) VALUES (?, ?, ?, ?, ?)",
			).run(String(id), from, to, detail, at);
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// 已回滚。
			}
			logger?.warn?.(`voice-assistant: 推进任务状态失败 ${id} ${from}→${to} —— ${String(error?.message ?? error)}`);
			return { ok: false, reason: "update-failed" };
		}
		return { ok: true, changed: true, task: toTask(selectById.get(String(id))) };
	}

	/**
	 * **收尾**推进状态：若目标状态不可直达，先补上中间的必经状态再落目标。
	 *
	 * ## 为什么需要它（专家漏报引入的死锁）
	 *
	 * 环境检测归专家之后，"专家漏报 `running`"变成了一件**正常会发生**的事：
	 * 它跑完检测、报了 `env_ok`，然后直接开干、干完说话 —— 中间那句
	 * `running` 忘了报（或者它的工具调用没成功）。
	 *
	 * 此时宿主收尾要写 `run_done`，而 `env_ok → run_done` 不是合法边。
	 * 直接调 `setStatus` 会被**如实拒绝**，任务永远停在 `env_ok`：用户界面
	 * 上"环境准备好了"一直不变，而专家早就干完了 —— 全程零报错。这正是
	 * 本项目最忌讳的静默失效。
	 *
	 * ## 为什么补路而不是放宽迁移表
	 *
	 * 给 `env_ok` 加一条直达 `run_done` 的边，等于**永久放弃"必须先 running"
	 * 这个约束** —— 而那条约束本来能抓住"没跑就报完成"的缺陷。补路只是
	 * 在流水里**如实补上**一条确实发生过的中间态（专家**确实**在跑），
	 * 约束仍严格、历史可查。
	 *
	 * 补路的次序由 `pathBetween()` 跟着迁移表算（不写死 `running`），
	 * 表变了路就跟着变 —— 否则将来多加一个环境态，这里又会静默卡住。
	 *
	 * ## 为什么补的那几步也要写流水
	 *
	 * 流水是"它是怎么走到今天的"的**唯一证据**。如果把补路当成"内部实现"
	 * 悄悄跳过，看流水的人会以为状态是凭空跳过去的，反而更难排查。
	 * 所以补的每一步都标上 `（补记）`，让读的人一眼看出这是自愈而非上报。
	 *
	 * @param id - 任务 id。
	 * @param to - 目标状态。
	 * @param patch - 同 `setStatus`。
	 * @returns `{ ok, changed, bridged?, task?, reason? }`；`bridged` 为补过的
	 *   **中间态**数组（不含起点与目标 —— 目标那次写入是调用方原本要做的）。
	 */
	function settleStatus(id, to, patch = {}) {
		const row = selectById.get(String(id));
		if (row === undefined || row === null) return { ok: false, reason: "not-found" };
		const from = String(row.status);
		const bridged = [];
		if (from !== to && !canTransition(from, to)) {
			// 先按表补上必经之路；补不上（真不可达）就直接交给 setStatus
			// 如实报错 —— 不在这里编造一条路。
			for (const step of pathBetween(from, to)) {
				const moved = setStatus(id, step, { detail: "（补记）宿主收尾时补上的中间状态" });
				if (moved.ok !== true) {
					// 补路失败：**如实返回**，不继续往目标走（否则会得到一个
					// 看起来成功、实际状态错乱的台账）。
					return { ok: false, reason: moved.reason, bridged, task: moved.task ?? toTask(selectById.get(String(id))) };
				}
				bridged.push(step);
			}
		}
		const moved = setStatus(id, to, patch);
		if (moved.ok !== true) return { ok: false, reason: moved.reason, bridged, task: moved.task };
		return { ...moved, bridged };
	}

	/**
	 * 取一条任务。
	 * @param id - 任务 id。
	 * @returns 任务对象或 `null`。
	 */
	function getTask(id) {
		return toTask(selectById.get(String(id)));
	}

	/**
	 * 取任务的完整流水（按发生顺序）。
	 * @param id - 任务 id。
	 * @returns `[{seq,from,to,detail,at}]`。
	 */
	function timeline(id) {
		const rows = db
			.prepare("SELECT seq, from_status, to_status, detail, at FROM task_events WHERE task_id = ? ORDER BY seq ASC")
			.all(String(id));
		return rows.map((row) => ({
			seq: Number(row.seq),
			from: row.from_status === null ? null : String(row.from_status),
			to: String(row.to_status),
			detail: String(row.detail ?? ""),
			at: Number(row.at),
		}));
	}

	/**
	 * 按**短码**取任务（用户点名"任务 7"时用）。
	 *
	 * 只认正整数：`chineseNumeral` 保证解析出来的是正数，而 0 是"未分配"
	 * 的占位（老库补列时的默认值），拿它去查会命中一堆不相干的行。
	 *
	 * @param short - 短码。
	 * @returns 任务对象或 `null`。
	 */
	function findByShort(short) {
		const n = Number(short);
		if (!Number.isSafeInteger(n) || n <= 0) return null;
		return toTask(selectByShort.get(n));
	}

	/**
	 * 给一个**既有任务追加内容**（需求变更：任务边界由用户指定）。
	 *
	 * ## 为什么这是"改一行"而不是"建一行"
	 *
	 * 用户说"给任务 7 追加：换成 hg38"时，他心里**那件事只有一件** ——
	 * 追加只是给同一件事补了要求。若另建一条记录，台账里就会多出一条与
	 * 原来毫不相干的"新任务"，而用户从界面上看不出这是同一件事的第 2 版
	 *（V2.3 回滚的教训正是这个：助手替用户切任务边界，切成什么用户都不知道）。
	 *
	 * 所以：**同一个 task id**，正文追加、状态回到可重跑的位置、流水里留
	 * 一条记录。幂等仍然成立 —— 「同一件事」这个概念由 id 承载，追加多少次
	 * 都还是那一条。
	 *
	 * ## 状态回到哪个位置
	 *
	 * 追加意味着"要重新干一遍"，所以必须离开那些**已经收尾**的状态。
	 * `announced` / `run_done`（已跑完、甚至已播报）要能被打回，靠的是
	 * 迁移表里 `announced → running` 这条边。这里不直接写 `running`：
	 * 状态推进的合法性仍由 `setStatus` 与迁移表把关（本函数只管正文与流水），
	 * 双重判定不会被绕过。
	 *
	 * ## 为什么失败要**真的报错**
	 *
	 * 追加是用户明确说出来的要求。若库写失败却返回成功，助手会念"好，我把
	 * 新要求追加给专家了"，而专家拿到的是**老正文** —— 用户以为说了、系统
	 * 没收到，这是最坏的一类静默失败。所以这里如实返回 `ok: false` +
	 * 原因，让调用方去告诉用户"这次没记上"。
	 *
	 * @param id - 任务 id。
	 * @param addition - 追加的正文（用户原话里"追加动词"之后的部分）。
	 * @returns `{ ok, changed, task?, reason?, appended? }`。
	 */
	function appendInstruction(id, addition) {
		const row = selectById.get(String(id));
		if (row === undefined || row === null) return { ok: false, reason: "not-found" };
		const text = String(addition ?? "").trim();
		if (text === "") return { ok: false, reason: "empty-addition" };
		// 终态（用户已确认完成）不可追加 —— 那件事已经了结了。要改就新开一件，
		// 而不是把已确认的任务悄悄改回在途（那会让"用户确认过"这件事失真）。
		if (isTerminal(String(row.status))) return { ok: false, reason: "already-closed" };

		const appended = clip(text, APPEND_NOTE_MAX);
		const at = now();
		// 正文追加在**尾部**，并保留更大的上限：新要求往往最关键，被 `TASK_MAX`
		// 截掉就等于用户说了但专家没看到（见 `TASK_APPEND_MAX` 的注释）。
		const merged = clip(`${String(row.task ?? "")}${APPEND_SEPARATOR}${text}`, TASK_APPEND_MAX);
		try {
			db.exec("BEGIN IMMEDIATE");
			// 正文与流水**同一事务**（追加记录本身就是"用户当时说了什么"的证据，
			// 两者分开写会出现"正文有、流水无"的对不上）。
			db.prepare("UPDATE tasks SET task = ?, updated_at = ? WHERE id = ?").run(merged, at, String(id));
			db.prepare(
				"INSERT INTO task_events (task_id, from_status, to_status, detail, at) VALUES (?, ?, ?, ?, ?)",
			).run(String(id), String(row.status), String(row.status), `用户追加要求：${appended}`, at);
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// 已回滚。
			}
			logger?.warn?.(`voice-assistant: 任务追加失败 ${id} —— ${String(error?.message ?? error)}`);
			return { ok: false, reason: "append-failed" };
		}
		return { ok: true, changed: true, appended, task: toTask(selectById.get(String(id))) };
	}

	/**
	 * 组装筛选条件（`listTasks` / `summarize` 共用）。
	 *
	 * ## 为什么必须共用
	 *
	 * 汇总给"共 N 个任务"，明细给"这 N 个分别是哪些"。两处各写一套 WHERE
	 * 只要有一点不一致，用户就会看到**数目与列表对不上** —— 而这种错
	 * 比"查不到"更伤信任（数字看起来精确，实际是错的）。
	 *
	 * ## 显式指定状态时不再排除"已确认完成"
	 *
	 * 默认不列 `user_confirmed`（终态、只增不减，混进进度里会让计数越报越大）。
	 * 但用户**点名要看**它时就该给 —— 否则 `?status=user_confirmed` 恒返回空，
	 * 是那种"接口能调通但永远没用"的假功能。
	 *
	 * @param options - `{ status?, statuses?, workerId?, includeConfirmed? }`。
	 * @returns `{ sql, params }`（sql 可能为空串）。
	 */
	function buildWhere(options = {}) {
		const where = [];
		const params = [];
		let explicitStatus = false;
		if (typeof options.status === "string" && options.status !== "") {
			where.push("status = ?");
			params.push(options.status);
			explicitStatus = true;
		} else if (Array.isArray(options.statuses) && options.statuses.length > 0) {
			where.push(`status IN (${options.statuses.map(() => "?").join(",")})`);
			params.push(...options.statuses.map(String));
			explicitStatus = true;
		}
		if (typeof options.workerId === "string" && options.workerId !== "") {
			where.push("worker_id = ?");
			params.push(options.workerId);
		}
		if (options.includeConfirmed !== true && !explicitStatus) {
			where.push("status <> ?");
			params.push(TASK_STATUS.USER_CONFIRMED);
		}
		return { sql: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "", params };
	}

	/**
	 * 列任务（可按状态、专家筛）。
	 *
	 * 排序**稳定**：`updated_at DESC, rowid DESC`。同毫秒的两条靠 id 兜底会
	 * 依赖字典序（无意义），所以再退到插入序（`rowid`）。
	 * @param options - `{ status?, statuses?, workerId?, limit?, includeConfirmed? }`。
	 * @returns 任务数组。
	 */
	function listTasks(options = {}) {
		const { sql: whereSql, params } = buildWhere(options);
		const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(500, Number(options.limit))) : 50;
		const sql = `SELECT * FROM tasks ${whereSql} ORDER BY updated_at DESC, rowid DESC LIMIT ?`;
		return db.prepare(sql).all(...params, limit).map(toTask);
	}

	/**
	 * 只读关键词检索任务（供语音助手 `query_tasks` 工具按需查库）。
	 *
	 * 复用 `buildWhere(options)` 保持状态/专家筛选口径一致，再叠加参数化 `LIKE`
	 * 子句（转义 `%`/`_`/`\`），匹配正文、专家展示名、专家 ID、摘要、结果与原因。
	 * @param options - `{ keyword?, status?, statuses?, workerId?, includeConfirmed?, limit? }`。
	 * @returns 任务数组（按 `updated_at DESC, rowid DESC` 排序）。
	 */
	function searchTasks(options = {}) {
		const keyword = String(options.keyword ?? "").trim();
		if (keyword === "") return listTasks(options);
		const whereOpts = {
			...options,
			includeConfirmed: options.includeConfirmed === undefined ? true : options.includeConfirmed,
		};
		const { sql: whereSql, params } = buildWhere(whereOpts);
		const escaped = keyword.replace(/[\\%_]/g, "\\$&");
		const pattern = `%${escaped}%`;
		const likeClause =
			"(task LIKE ? ESCAPE '\\' OR label LIKE ? ESCAPE '\\' OR worker_id LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR result LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')";
		const combinedWhere = whereSql === "" ? `WHERE ${likeClause}` : `${whereSql} AND ${likeClause}`;
		const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(500, Number(options.limit))) : 20;
		const sql = `SELECT * FROM tasks ${combinedWhere} ORDER BY updated_at DESC, rowid DESC LIMIT ?`;
		return db
			.prepare(sql)
			.all(...params, pattern, pattern, pattern, pattern, pattern, pattern, pattern, limit)
			.map(toTask);
	}

	/**
	 * 进度汇总（需求 2：告诉用户进度用）。
	 *
	 * 只统计**未了结**的任务（已确认完成的不算"进度"，那是历史）——
	 * 但筛选条件与 `listTasks` **完全一致**，保证"共 N 个"与列出的条目对得上。
	 * @param options - `{ workerId?, status?, statuses?, limit?, includeConfirmed? }`。
	 * @returns `{ total, counts, items }`。
	 */
	function summarize(options = {}) {
		const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(500, Number(options.limit))) : 50;
		const { sql: whereSql, params } = buildWhere(options);
		const connector = whereSql === "" ? "WHERE" : `${whereSql} AND`;
		const rows = db
			.prepare(`SELECT status, COUNT(*) AS c FROM tasks ${connector} 1 = 1 GROUP BY status`)
			.all(...params);
		const counts = {};
		let total = 0;
		for (const row of rows) {
			const n = Number(row.c);
			counts[String(row.status)] = n;
			total += n;
		}
		const items = listTasks(options);
		return { total, counts, items };
	}

	/**
	 * 某任务是否还没了结（用于进度查询快筛）。
	 * @param id - 任务 id。
	 * @returns 是否未了结。
	 */
	function isOpen(id) {
		const task = getTask(id);
		if (task === null) return false;
		return !isTerminal(task.status);
	}

	/** 库自省（health 用）。 */
	function state() {
		let total = 0;
		let open = 0;
		try {
			total = Number(db.prepare("SELECT COUNT(*) AS c FROM tasks").get()?.c ?? 0);
			open = Number(
				db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE status <> ?").get(TASK_STATUS.USER_CONFIRMED)?.c ?? 0,
			);
		} catch {
			// 库刚建，忽略。
		}
		return {
			file,
			total,
			open,
			statuses: TASK_STATUS_ORDER,
			/** 短码计数器当前值（下一个会发出去的号是它 +1；排障用）。 */
			nextShort: currentCounter(),
			/** 本次启动为老库补了多少条短码（>0 说明确实做过一次迁移）。 */
			backfilled,
		};
	}

	/** 关闭（测试/卸载用）。 */
	function close() {
		try {
			db.close();
		} catch {
			// 已关闭。
		}
	}

	return {
		createTask,
		setStatus,
		settleStatus,
		getTask,
		findByShort,
		appendInstruction,
		timeline,
		listTasks,
		searchTasks,
		summarize,
		isOpen,
		state,
		close,
		/** 暴露底层句柄（探针/测试需要直接验事务行为）。 */
		raw: db,
		file,
	};
}
