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
	isKnownStatus,
	isTerminal,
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
			announced_at  INTEGER
		)
	`);
	db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_worker ON tasks(worker_id, updated_at DESC)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC)");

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
		};
	}

	/** 带条件的读取（内部）。 */
	const selectById = db.prepare("SELECT * FROM tasks WHERE id = ?");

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
			// 建任务只允许落在这两个初始态：环境检测先跑，见 task-status.js。
			return { ok: false, reason: "illegal-initial-status" };
		}
		const id = input.id ? String(input.id) : newTaskId();
		const at = now();
		const detail = clip(input.detail ?? "", TEXT_MAX);

		try {
			db.exec("BEGIN IMMEDIATE");
			db.prepare(
				`INSERT INTO tasks (id, worker_id, session_id, label, task, status, detail, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
		return { file, total, open, statuses: TASK_STATUS_ORDER };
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
		getTask,
		timeline,
		listTasks,
		summarize,
		isOpen,
		state,
		close,
		/** 暴露底层句柄（探针/测试需要直接验事务行为）。 */
		raw: db,
		file,
	};
}
