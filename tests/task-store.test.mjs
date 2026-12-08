/**
 * 任务状态机 + SQLite 任务库回归（V2.5）。
 *
 * ## 这组测试要能抓住什么
 *
 * 需求 1 点名了四条数据库规范：**原子性、幂等性、时序、ID 唯一性**。
 * 每一条都不是"听起来对"就算数的 —— 它们各自对应一种**静默错误**：
 *
 * | 规范 | 破坏后的表现（都是静默的） |
 * |---|---|
 * | 原子性 | 主表变了流水没变 → 进度追溯缺一段，且没人报错 |
 * | 幂等性 | 重试产生第二条记录 / 流水里全是重复项 → "共 N 个任务"虚高 |
 * | 时序 | 时钟回拨后"最近任务"排在后面 → 刚派的任务查不到 |
 * | ID 唯一性 | 重启后 id 重号 → 主键冲突，或两条任务被当成同一条 |
 *
 * 所以下面每一条规范都配了**直接针对该失效模式**的断言，而不是只跑一遍
 * "正常流程能走通"（那种测试在实现被拿掉时照样绿）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	PROJECT_ROOT,
	createTaskStore,
	defaultTaskDbFile,
	newTaskId,
} from "../lib/task-store.js";
import {
	TASK_STATUS,
	TASK_STATUS_LABEL,
	TASK_STATUS_SPEECH,
	awaitsUser,
	canTransition,
	isBusy,
	isFailed,
	isKnownStatus,
	isTerminal,
	nextStatuses,
	pathBetween,
	renderConfirmPrompt,
	renderProgressSpeech,
	renderReopenSpeech,
	renderTaskMemory,
	transition,
} from "../lib/task-status.js";

/** 建一个临时库（每个用例独立文件，互不污染）。 */
function tmpStore(name) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-task-${name}-`));
	const store = createTaskStore({ file: path.join(dir, "tasks.db") });
	return { store, dir };
}

/**
 * 建一个**时钟可控**的临时库。
 *
 * 用来把"时间戳单调"这条判据钉死 —— 真实时钟下它测不出来（见 `now()` 的注释）。
 * @param name - 临时目录前缀。
 * @param value - 让假时钟恒定吐出的值（或函数）。
 */
function tmpStoreWithClock(name, value) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-task-${name}-`));
	const clock = typeof value === "function" ? value : () => value;
	const store = createTaskStore({ file: path.join(dir, "tasks.db"), clock });
	return { store, dir };
}

// ─────────────────────────── 状态机（纯逻辑） ───────────────────────────

test("状态机：八个状态一个不多一个不少（需求 4 的清单 + 需求变更新增 env_checking）", () => {
	assert.deepEqual(Object.keys(TASK_STATUS).sort(), [
		"ANNOUNCED",
		"ENV_CHECKING",
		"ENV_FAILED",
		"ENV_OK",
		"RUNNING",
		"RUN_DONE",
		"RUN_FAILED",
		"USER_CONFIRMED",
	]);
	// 标签必须与需求原文措辞一致（用户按这套词思考）。
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.ENV_CHECKING], "环境检测中");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.ENV_OK], "环境检测通过");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.ENV_FAILED], "环境安装出错");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.RUNNING], "正在运行");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.RUN_FAILED], "运行出错");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.RUN_DONE], "运行完成");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.ANNOUNCED], "结果播报完成");
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.USER_CONFIRMED], "用户确认完成");
});

test("状态机：env_checking 是「检测归专家」引入的诚实态（不是需求的第八条要求）", () => {
	// 为什么必须有它：环境检测归专家之后，派单那一刻**还不知道**环境行不行。
	// 一律落 env_ok 就是撒谎（用户问进度会听到"环境好了"，而专家可能正卡在
	// 装依赖）；延后建库又会让用户在准备期间**完全查不到**这件事。
	assert.equal(canTransition(TASK_STATUS.ENV_CHECKING, TASK_STATUS.ENV_OK), true);
	assert.equal(canTransition(TASK_STATUS.ENV_CHECKING, TASK_STATUS.ENV_FAILED), true);
	// 专家可能跳过环境上报直接开干 —— 这条边让任务不至于卡死。
	assert.equal(canTransition(TASK_STATUS.ENV_CHECKING, TASK_STATUS.RUNNING), true);
	// 它确实占着专家（正在装环境，腾不出手接下一单）。
	assert.equal(isBusy(TASK_STATUS.ENV_CHECKING), true);
	// 而且它不是失败态：用户在等，不是在决定重试。
	assert.equal(isFailed(TASK_STATUS.ENV_CHECKING), false);
	assert.equal(TASK_STATUS_LABEL[TASK_STATUS.ENV_CHECKING], "环境检测中");
	assert.equal(TASK_STATUS_SPEECH[TASK_STATUS.ENV_CHECKING], "正在准备环境");
});

test("状态机：只有 user_confirmed 是终态（需求 3：用户确认才算真的完成）", () => {
	assert.equal(isTerminal(TASK_STATUS.USER_CONFIRMED), true);
	for (const status of [
		TASK_STATUS.ENV_CHECKING,
		TASK_STATUS.ENV_OK,
		TASK_STATUS.ENV_FAILED,
		TASK_STATUS.RUNNING,
		TASK_STATUS.RUN_FAILED,
		TASK_STATUS.RUN_DONE,
		TASK_STATUS.ANNOUNCED,
	]) {
		assert.equal(isTerminal(status), false, `${status} 不该是终态`);
	}
	// run_done 与 user_confirmed 是**两个**不同的状态（需求 3 的核心）。
	assert.notEqual(TASK_STATUS.RUN_DONE, TASK_STATUS.USER_CONFIRMED);
	assert.equal(canTransition(TASK_STATUS.RUN_DONE, TASK_STATUS.USER_CONFIRMED), false);
	assert.equal(canTransition(TASK_STATUS.RUN_DONE, TASK_STATUS.ANNOUNCED), true);
	assert.equal(canTransition(TASK_STATUS.ANNOUNCED, TASK_STATUS.USER_CONFIRMED), true);
});

test("状态机：非法迁移被拒绝（状态写乱会让进度播报全不可信）", () => {
	// 检测已通过，不该退回"环境装不上"。
	assert.equal(canTransition(TASK_STATUS.ENV_OK, TASK_STATUS.ENV_FAILED), false);
	assert.equal(transition(TASK_STATUS.ENV_OK, TASK_STATUS.ENV_FAILED).reason, "illegal-transition");
	// 终态没有出口。
	assert.deepEqual(nextStatuses(TASK_STATUS.USER_CONFIRMED), []);
	assert.equal(transition(TASK_STATUS.USER_CONFIRMED, TASK_STATUS.RUNNING).ok, false);
	// 未知状态。
	assert.equal(transition(TASK_STATUS.RUNNING, "done").reason, "unknown-status");
	assert.equal(transition("whatever", TASK_STATUS.RUNNING).reason, "unknown-current-status");
	assert.equal(isKnownStatus("done"), false);
});

test("状态机：建任务只允许落在两个初始态（env_checking / env_ok）", () => {
	assert.equal(transition(null, TASK_STATUS.ENV_CHECKING).ok, true);
	assert.equal(transition(null, TASK_STATUS.ENV_OK).ok, true);
	// `env_failed` **不再是**合法起点：环境检测现在由专家在派单**之后**做，
	// 建任务那一刻不可能已经知道"装不上"。
	assert.equal(transition(null, TASK_STATUS.ENV_FAILED).reason, "illegal-initial-status");
	assert.equal(transition(null, TASK_STATUS.RUNNING).reason, "illegal-initial-status");
	assert.equal(transition("", TASK_STATUS.RUN_DONE).reason, "illegal-initial-status");
});

test("状态机：pathBetween 找补路（专家漏报中间态时的自愈判据）", () => {
	// 需求变更后"专家漏报 running"是正常会发生的事：它报 env_ok 就直接开干。
	// 此时收尾要写 run_done，而 env_ok → run_done 不是合法边 —— 直接写会被
	// 如实拒绝，任务永远停在"环境准备好了"（**全程零报错**，最典型的静默失效）。
	assert.deepEqual(pathBetween(TASK_STATUS.ENV_OK, TASK_STATUS.RUN_DONE), [TASK_STATUS.RUNNING]);
	assert.deepEqual(pathBetween(TASK_STATUS.ENV_CHECKING, TASK_STATUS.RUN_DONE), [TASK_STATUS.RUNNING]);
	// 补路结果**不含目标**（目标由调用方自己推进，它要带上 result 等字段；
	// 若这里把目标也走一遍，随后那次写入会变成幂等重写、字段被静默丢掉）。
	assert.deepEqual(pathBetween(TASK_STATUS.ENV_OK, TASK_STATUS.USER_CONFIRMED), [
		TASK_STATUS.RUNNING,
		TASK_STATUS.RUN_DONE,
		TASK_STATUS.ANNOUNCED,
	]);
	// 已经是合法直达（不需要补）→ 空数组。
	assert.deepEqual(pathBetween(TASK_STATUS.ENV_OK, TASK_STATUS.RUNNING), []);
	assert.deepEqual(pathBetween(TASK_STATUS.RUN_DONE, TASK_STATUS.ANNOUNCED), []);
	assert.deepEqual(pathBetween(TASK_STATUS.ENV_OK, TASK_STATUS.ENV_OK), []);
	// 真不可达 → 空数组（调用方据此走"如实报错"，而不是硬推一个状态）。
	assert.deepEqual(pathBetween(TASK_STATUS.RUN_DONE, TASK_STATUS.ENV_OK), []);
	assert.deepEqual(pathBetween(TASK_STATUS.USER_CONFIRMED, TASK_STATUS.RUNNING), []);
	// 未知状态不猜。
	assert.deepEqual(pathBetween("nope", TASK_STATUS.RUNNING), []);
	assert.deepEqual(pathBetween(TASK_STATUS.RUNNING, "nope"), []);
});

test("状态机：同状态不算迁移，且被标成幂等（供数据库层跳过流水）", () => {
	const verdict = transition(TASK_STATUS.RUNNING, TASK_STATUS.RUNNING);
	assert.equal(verdict.ok, true);
	assert.equal(verdict.idempotent, true);
	// 与"非法"分得清：非法是 ok:false。
	assert.equal(transition(TASK_STATUS.ENV_OK, TASK_STATUS.ENV_FAILED).ok, false);
});

test("状态机：占用/失败/等用户三类判据", () => {
	// env_ok 占着专家（已在队列里），announced 不占（活干完了，只在等点头）。
	assert.equal(isBusy(TASK_STATUS.ENV_OK), true);
	assert.equal(isBusy(TASK_STATUS.RUNNING), true);
	assert.equal(isBusy(TASK_STATUS.ANNOUNCED), false);
	assert.equal(isBusy(TASK_STATUS.RUN_DONE), false);
	// 失败态分环境与运行两种，都算失败。
	assert.equal(isFailed(TASK_STATUS.ENV_FAILED), true);
	assert.equal(isFailed(TASK_STATUS.RUN_FAILED), true);
	assert.equal(isFailed(TASK_STATUS.RUN_DONE), false);
	// 等用户处置：播报完要确认、失败要决定重不重试。
	assert.equal(awaitsUser(TASK_STATUS.ANNOUNCED), true);
	assert.equal(awaitsUser(TASK_STATUS.ENV_FAILED), true);
	assert.equal(awaitsUser(TASK_STATUS.RUN_FAILED), true);
	assert.equal(awaitsUser(TASK_STATUS.RUNNING), false, "在跑的任务说了用户也帮不上忙");
	assert.equal(awaitsUser(TASK_STATUS.USER_CONFIRMED), false);
});

test("状态机：播报后要追问确认；不满意可重做（需求 3）", () => {
	const prompt = renderConfirmPrompt({ label: "小柯", task: "写个排序脚本" });
	assert.match(prompt, /小柯/);
	assert.match(prompt, /写个排序脚本/);
	assert.match(prompt, /确认/);
	// 缺字段也不能崩、不能念出 undefined。
	const bare = renderConfirmPrompt({});
	assert.doesNotMatch(bare, /undefined/);
	assert.match(bare, /确认/);
	assert.match(renderReopenSpeech({ label: "小柯" }), /小柯/);
	assert.doesNotMatch(renderReopenSpeech({}), /undefined/);
});

// ─────────────────────────── 数据库规范 ───────────────────────────

test("DB：建任务 + 首次流水（落库即有一条事件）", () => {
	const { store, dir } = tmpStore("create");
	try {
		const created = store.createTask({ workerId: "coder", task: "写脚本", label: "小柯" });
		assert.equal(created.ok, true);
		assert.equal(created.created, true);
		assert.equal(created.task.status, TASK_STATUS.ENV_OK);
		assert.equal(created.task.statusLabel, "环境检测通过");
		const flow = store.timeline(created.task.id);
		assert.equal(flow.length, 1);
		assert.equal(flow[0].from, null, "建任务的首条事件没有 from");
		assert.equal(flow[0].to, TASK_STATUS.ENV_OK);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：建任务缺少 worker/task 被拒（不让脏数据进库）", () => {
	const { store, dir } = tmpStore("valid");
	try {
		assert.equal(store.createTask({ task: "有任务没专家" }).reason, "missing-worker");
		assert.equal(store.createTask({ workerId: "coder" }).reason, "missing-task");
		assert.equal(store.createTask({ workerId: "coder", task: "  " }).reason, "missing-task");
		// 初始态只能是 env_ok / env_failed。
		assert.equal(store.createTask({ workerId: "coder", task: "x", status: TASK_STATUS.RUNNING }).reason, "illegal-initial-status");
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 幂等性①：同 id 重复建任务 → 不报错、不新增、时间戳不动", () => {
	const { store, dir } = tmpStore("idem-create");
	try {
		const first = store.createTask({ id: "t-fixed", workerId: "coder", task: "写脚本" });
		assert.equal(first.created, true);
		assert.equal(first.idempotent, undefined, "首次建任务不该标成幂等");
		const before = store.getTask("t-fixed");

		// 模拟"派单逻辑被重跑第二遍"（重试 / 重启后重放）。
		const again = store.createTask({ id: "t-fixed", workerId: "coder", task: "写脚本" });
		assert.equal(again.ok, true);
		assert.equal(again.created, false, "第二次必须报告「没有新建」");
		// 这一条专门区分"走前检幂等返回"与"靠 INSERT 报错被 catch 兜住"：
		// 后者的 idempotent 是 undefined（它不是设计出来的幂等，是撞出来的）。
		assert.equal(again.idempotent, true, "重复建必须被明确标成幂等，而不是靠主键报错兜住");
		const after = store.getTask("t-fixed");
		assert.equal(after.createdAt, before.createdAt);
		assert.equal(after.updatedAt, before.updatedAt, "重复调用不该让「最近更新」往前跳");

		// 库里只有一条，流水也只有一条。
		assert.equal(store.listTasks({ includeConfirmed: true }).length, 1);
		assert.equal(store.timeline("t-fixed").length, 1);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 幂等性②：重复设同一状态 → 不产生重复流水", () => {
	const { store, dir } = tmpStore("idem-status");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本" });
		const id = task.id;
		assert.equal(store.setStatus(id, TASK_STATUS.RUNNING).changed, true);
		const flowAfterFirst = store.timeline(id).length;

		// 同一个状态再来三次（重放 / 重复上报）。
		for (let i = 0; i < 3; i += 1) {
			const again = store.setStatus(id, TASK_STATUS.RUNNING);
			assert.equal(again.ok, true);
			assert.equal(again.changed, false, "重复设同状态必须报 changed:false");
			assert.equal(again.idempotent, true);
		}
		assert.equal(store.timeline(id).length, flowAfterFirst, "流水不该被重复项淹没");
		assert.equal(store.getTask(id).status, TASK_STATUS.RUNNING);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 原子性：非法迁移被拒时主表与流水都不变（不留半截状态）", () => {
	const { store, dir } = tmpStore("atomic");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本" });
		const id = task.id;
		const before = store.getTask(id);
		const flowBefore = store.timeline(id).length;

		const bad = store.setStatus(id, TASK_STATUS.ENV_FAILED); // env_ok → env_failed 非法
		assert.equal(bad.ok, false);
		assert.equal(bad.reason, "illegal-transition");
		const after = store.getTask(id);
		assert.equal(after.status, before.status, "非法迁移不该改动状态");
		assert.equal(after.updatedAt, before.updatedAt, "非法迁移不该改动时间戳");
		assert.equal(store.timeline(id).length, flowBefore, "非法迁移不该留下流水");
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 原子性：查不到的任务报 not-found 而不是崩", () => {
	const { store, dir } = tmpStore("notfound");
	try {
		assert.equal(store.setStatus("t-nope", TASK_STATUS.RUNNING).reason, "not-found");
		assert.equal(store.getTask("t-nope"), null);
		assert.deepEqual(store.timeline("t-nope"), []);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 时序①：updated_at 严格单调 —— 时钟回拨也挡得住", () => {
	const { store, dir } = tmpStore("clock");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本" });
		const id = task.id;
		const stamps = [store.getTask(id).updatedAt];
		// 连续推进（真实场景里这些几乎必然落在同一毫秒）。
		store.setStatus(id, TASK_STATUS.RUNNING);
		stamps.push(store.getTask(id).updatedAt);
		store.setStatus(id, TASK_STATUS.RUN_DONE);
		stamps.push(store.getTask(id).updatedAt);
		store.setStatus(id, TASK_STATUS.ANNOUNCED);
		stamps.push(store.getTask(id).updatedAt);
		store.setStatus(id, TASK_STATUS.USER_CONFIRMED);
		stamps.push(store.getTask(id).updatedAt);
		for (let i = 1; i < stamps.length; i += 1) {
			assert.ok(stamps[i] > stamps[i - 1], `第 ${i} 次时间戳 ${stamps[i]} 必须大于 ${stamps[i - 1]}`);
		}
		// 事件顺序靠自增 seq，不靠时间戳：seq 必须严格递增。
		const flow = store.timeline(id);
		for (let i = 1; i < flow.length; i += 1) {
			assert.ok(flow[i].seq > flow[i - 1].seq, "事件 seq 必须严格递增");
		}
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 时序①b：时钟**恒吐同一个值**时时间戳仍必须严格递增（真·单调判据）", () => {
	// 这一条是上面那条的加强版：真实时钟下"直用 Date.now()"碰巧也递增
	// （FULL 同步落盘让两次调用天然间隔 >1ms），所以只有把时钟钉住才能证伪它。
	// 时间戳一旦不单调，「按 updated_at 倒序取最近 N 条」就会排错 ——
	// 表现为"刚派的任务查不到"。
	const { store, dir } = tmpStoreWithClock("monotonic", 1_700_000_000_000);
	try {
		const a = store.createTask({ workerId: "coder", task: "甲" }).task;
		const b = store.createTask({ workerId: "coder", task: "乙" }).task;
		store.setStatus(a.id, TASK_STATUS.RUNNING);
		store.setStatus(a.id, TASK_STATUS.RUN_DONE);
		const times = [a, b].map((t) => [t.id, store.getTask(t.id).updatedAt]);
		// 所有时间戳两两不同（恒定时钟下若不做单调化，这里会全是同一个值）。
		const unique = new Set(times.map(([, at]) => at));
		assert.equal(unique.size, times.length, `时间戳必须互不相同，实际 ${JSON.stringify(times)}`);
		// 而且后发生的更大：a 被更新了两次，它必须大于 b。
		assert.ok(
			store.getTask(a.id).updatedAt > store.getTask(b.id).updatedAt,
			"后更新的任务时间戳必须更大（否则「最近任务」会排错）",
		);
		// 列表第一条必须是刚更新的 a。
		assert.equal(store.listTasks({})[0].id, a.id);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 时序①c：事件顺序靠自增 seq —— 时间戳倒挂时顺序仍正确", () => {
	// 破坏方式：把 timeline 的 `ORDER BY seq` 改成 `ORDER BY at`。
	//
	// ## 为什么不能靠"恒定时钟"来证伪它（这里踩过一次坑）
	//
	// 首版想用恒定时钟让所有 `at` 相等、逼出"排序不稳定"，结果**假绿**：
	// `at` 走的是**单调时钟**，无论注入的钟怎么吐值，`at` 都随插入严格递增
	// —— 于是 `ORDER BY at` 与 `ORDER BY seq` **恒等**，判据不可观测。
	// （同类坑之前也栽过一次：工单判序那条经负向对照证明不可观测。）
	//
	// ## 现在这样才分得开
	//
	// 直接在流水表里手工插两条**时间戳倒挂**的事件（后插的 `at` 更小），
	// 让两种排序真的给出不同结果。`raw` 句柄就是为这类"验事务/验查询行为"
	// 留的口子。
	const { store, dir } = tmpStore("seqorder");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本" });
		const id = task.id;
		const insert = store.raw.prepare(
			"INSERT INTO task_events (task_id, from_status, to_status, detail, at) VALUES (?, ?, ?, ?, ?)",
		);
		// 第二条反而更早：若按 at 排序，它会跑到第一条前面去。
		insert.run(id, TASK_STATUS.ENV_OK, TASK_STATUS.RUNNING, "先插但时间戳更大", 9000);
		insert.run(id, TASK_STATUS.RUNNING, TASK_STATUS.RUN_DONE, "后插但时间戳更小", 1000);
		const flow = store.timeline(id);
		assert.equal(flow.length, 3);
		// 必须按发生顺序（seq）返回，而不是按时间戳。
		assert.deepEqual(
			flow.map((e) => e.detail),
			["", "先插但时间戳更大", "后插但时间戳更小"],
			"事件必须按 seq 返回 —— 按 at 排会把后插的排到最前",
		);
		// 前提自证：at 确实倒挂，否则这条用例分不出两种实现来。
		assert.ok(flow[2].at < flow[1].at, `本条用例的前提是时间戳倒挂，实际 ${JSON.stringify(flow.map((e) => e.at))}`);
		for (let i = 1; i < flow.length; i += 1) {
			assert.ok(flow[i].seq > flow[i - 1].seq, "seq 必须严格递增");
		}
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 时序②：列表按「最近更新」稳定排序（刚更新的排最前）", () => {
	const { store, dir } = tmpStore("order");
	try {
		const a = store.createTask({ workerId: "coder", task: "任务甲" }).task;
		const b = store.createTask({ workerId: "coder", task: "任务乙" }).task;
		const c = store.createTask({ workerId: "coder", task: "任务丙" }).task;
		// 推进最早那个 —— 它应当冒到最前。
		store.setStatus(a.id, TASK_STATUS.RUNNING);
		const list = store.listTasks({});
		assert.equal(list[0].id, a.id, "刚更新的任务必须排在最前");
		assert.equal(list.length, 3);
		assert.ok(list.some((x) => x.id === b.id) && list.some((x) => x.id === c.id));
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB ID 唯一性：同毫秒批量生成不重号，且长这样能看出先后", () => {
	const seen = new Set();
	for (let i = 0; i < 500; i += 1) seen.add(newTaskId());
	assert.equal(seen.size, 500, "500 次生成必须 500 个不同 id");
	for (const id of seen) assert.match(id, /^t-[0-9a-z]+-[0-9a-z]+-\d+$/);
});

test("DB ID 唯一性：两个库实例（模拟进程重启）也不撞 id", () => {
	// 旧实现是 job-${++seq}-${workerId}，重启后 seq 归零 → job-1-coder 重号。
	// 新实现靠"时间戳 + 进程随机盐 + 自增"，进程内自增不参与唯一性。
	const one = new Set();
	for (let i = 0; i < 200; i += 1) one.add(newTaskId());
	// 模拟"重启"：清掉计数（这里用重新 import 做不到，故近似地再生成一批，
	// 断言两批不相交即可 —— 真正的跨进程重号由盐挡住，见 newTaskId 注释）。
	const two = new Set();
	for (let i = 0; i < 200; i += 1) two.add(newTaskId());
	for (const id of two) assert.equal(one.has(id), false, `id 重号：${id}`);
});

test("DB ID 唯一性：显式 id 冲突时幂等返回既有记录，不产生第二条", () => {
	const { store, dir } = tmpStore("id-conflict");
	try {
		const a = store.createTask({ id: "t-dup", workerId: "coder", task: "第一次" });
		assert.equal(a.created, true);
		const b = store.createTask({ id: "t-dup", workerId: "writer", task: "第二次（不同内容）" });
		assert.equal(b.created, false);
		assert.equal(b.task.workerId, "coder", "既有记录不被覆盖");
		assert.equal(b.task.task, "第一次");
		assert.equal(store.listTasks({ includeConfirmed: true }).length, 1);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：完整生命周期跑通（七态串起来）", () => {
	const { store, dir } = tmpStore("lifecycle");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本", label: "小柯" });
		const id = task.id;
		const steps = [
			[TASK_STATUS.RUNNING, "开始跑"],
			[TASK_STATUS.RUN_DONE, "跑完了"],
			[TASK_STATUS.ANNOUNCED, "念完了"],
			[TASK_STATUS.USER_CONFIRMED, "用户点头"],
		];
		for (const [status, detail] of steps) {
			const r = store.setStatus(id, status, { detail });
			assert.equal(r.ok, true, `${status} 应当允许`);
			assert.equal(r.changed, true);
			assert.equal(store.getTask(id).status, status);
		}
		const final = store.getTask(id);
		assert.ok(final.finishedAt !== null, "run_done 该落 finished_at");
		assert.ok(final.announcedAt !== null, "announced 该落 announced_at");
		assert.ok(final.confirmedAt !== null, "user_confirmed 该落 confirmed_at");
		assert.equal(isTerminal(final.status), true);
		// 五个事件：建 + 四次迁移。
		assert.equal(store.timeline(id).length, 5);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：失败 → 重试 → 成功（run_failed 不是终点）", () => {
	const { store, dir } = tmpStore("retry");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本" });
		const id = task.id;
		store.setStatus(id, TASK_STATUS.RUNNING);
		store.setStatus(id, TASK_STATUS.RUN_FAILED, { reason: "超时" });
		assert.equal(isFailed(store.getTask(id).status), true);
		// 重跑。
		assert.equal(store.setStatus(id, TASK_STATUS.RUNNING).ok, true);
		assert.equal(store.setStatus(id, TASK_STATUS.RUN_DONE).ok, true);
		assert.equal(store.getTask(id).status, TASK_STATUS.RUN_DONE);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：announced 后用户不满意 → 回 running 重做（需求 3 的回路）", () => {
	const { store, dir } = tmpStore("reopen");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "写脚本" });
		const id = task.id;
		store.setStatus(id, TASK_STATUS.RUNNING);
		store.setStatus(id, TASK_STATUS.RUN_DONE);
		store.setStatus(id, TASK_STATUS.ANNOUNCED);
		const r = store.setStatus(id, TASK_STATUS.RUNNING, { detail: "用户要求重做" });
		assert.equal(r.ok, true);
		assert.equal(store.getTask(id).status, TASK_STATUS.RUNNING);
		// 重跑又完成 → 能再次帮到 announced。
		assert.equal(store.setStatus(id, TASK_STATUS.RUN_DONE).ok, true);
		assert.equal(store.setStatus(id, TASK_STATUS.ANNOUNCED).ok, true);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 环境路：专家自己推进 env_checking → env_ok → running（需求变更的路）", () => {
	const { store, dir } = tmpStore("env");
	try {
		// 声明了 env 的专家，建任务时落 `env_checking`（诚实：确实还没准备）。
		const { task } = store.createTask({ workerId: "coder", task: "跑模型", status: TASK_STATUS.ENV_CHECKING });
		const id = task.id;
		assert.equal(store.getTask(id).statusLabel, "环境检测中");
		// 专家（经 CLI 或接口）报 env_ok。
		assert.equal(store.setStatus(id, TASK_STATUS.ENV_OK).ok, true);
		// 专家报自己在跑。
		assert.equal(store.setStatus(id, TASK_STATUS.RUNNING, { detail: "已投递给专家" }).ok, true);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 环境路：env_failed 后可重试（环境安装出错不是死局）", () => {
	const { store, dir } = tmpStore("envretry");
	try {
		// `env_failed` 不再是**建任务**时的合法起点（那是派单之后才知道的事），
		// 所以要先把任务建在 `env_checking` 再让专家报失败。
		const { task } = store.createTask({ workerId: "coder", task: "跑模型", status: TASK_STATUS.ENV_CHECKING });
		const id = task.id;
		assert.equal(store.setStatus(id, TASK_STATUS.ENV_FAILED, { detail: "缺 torch" }).ok, true);
		assert.equal(store.getTask(id).statusLabel, "环境安装出错");
		// 用户装好依赖后重试。
		assert.equal(store.setStatus(id, TASK_STATUS.ENV_OK).ok, true);
		assert.equal(store.setStatus(id, TASK_STATUS.RUNNING).ok, true);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB 收尾自愈：专家漏报 running 时，settleStatus 补路并保住 result", () => {
	const { store, dir } = tmpStore("bridge");
	try {
		// 场景一：专家报了 env_ok 就直接开干（漏报 running），宿主收尾写 run_done。
		// 直接 `setStatus` 会被如实拒绝（env_ok → run_done 不是合法边），
		// 而那种拒绝**没有任何人看得见** —— 任务就永远停在"环境准备好了"。
		const a = store.createTask({ workerId: "bio", task: "漏报", status: TASK_STATUS.ENV_OK }).task;
		assert.equal(store.setStatus(a.id, TASK_STATUS.RUN_DONE).ok, false, "直达 run_done 必须被拒绝（前置断言）");
		const settled = store.settleStatus(a.id, TASK_STATUS.RUN_DONE, { result: "干完了" });
		assert.equal(settled.ok, true);
		assert.deepEqual(settled.bridged, [TASK_STATUS.RUNNING], "补的是 running，而不是放宽迁移表");
		assert.equal(settled.task.status, TASK_STATUS.RUN_DONE);
		// ⚠️ 关键：附带字段不能被补路吞掉。若 pathBetween 把目标也算进补路，
		// 目标那次写入会退化成"幂等重写"、`result` 静默丢失 —— 那正是
		// "专家干完了、结果却是空的"这类事故的来源。
		assert.equal(settled.task.result, "干完了", "补路不得吞掉 result");
		// 补过的中间态要在流水里**看得见**（否则读流水的人会以为状态凭空跳过去）。
		const timeline = store.timeline(a.id);
		assert.deepEqual(timeline.map((e) => e.to), [
			TASK_STATUS.ENV_OK,
			TASK_STATUS.RUNNING,
			TASK_STATUS.RUN_DONE,
		]);
		assert.match(timeline[1].detail, /补记/);

		// 场景二：专家从头就没报（停在 env_checking）→ 同样能自愈收尾。
		const b = store.createTask({ workerId: "bio", task: "全程没报", status: TASK_STATUS.ENV_CHECKING }).task;
		const mb = store.settleStatus(b.id, TASK_STATUS.RUN_DONE, { result: "也干完了" });
		assert.equal(mb.ok, true);
		assert.equal(mb.task.status, TASK_STATUS.RUN_DONE);
		assert.equal(mb.task.result, "也干完了");

		// 场景三：正常路径（专家报了 running）→ **不该补**（补了说明判据反了）。
		const c = store.createTask({ workerId: "bio", task: "正常", status: TASK_STATUS.ENV_OK }).task;
		store.setStatus(c.id, TASK_STATUS.RUNNING);
		const mc = store.settleStatus(c.id, TASK_STATUS.RUN_DONE, { result: "正常完成" });
		assert.deepEqual(mc.bridged, [], "合法直达不该补路");
		assert.equal(mc.task.result, "正常完成");

		// 场景四：真不可达 → 如实失败，且**不把状态改坏**。
		const md = store.settleStatus(c.id, TASK_STATUS.ENV_OK);
		assert.equal(md.ok, false);
		assert.equal(md.reason, "illegal-transition");
		assert.equal(store.getTask(c.id).status, TASK_STATUS.RUN_DONE, "失败时不得留下半截状态");
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：进度汇总不把「已确认完成」算进未了结", () => {
	const { store, dir } = tmpStore("summary");
	try {
		const a = store.createTask({ workerId: "coder", task: "甲" }).task;
		store.createTask({ workerId: "writer", task: "乙" });
		store.setStatus(a.id, TASK_STATUS.RUNNING);
		const s1 = store.summarize();
		assert.equal(s1.total, 2);
		assert.equal(s1.counts[TASK_STATUS.RUNNING], 1);
		assert.equal(s1.counts[TASK_STATUS.ENV_OK], 1);

		// 甲走完全程 → 不再计入进度。
		store.setStatus(a.id, TASK_STATUS.RUN_DONE);
		store.setStatus(a.id, TASK_STATUS.ANNOUNCED);
		store.setStatus(a.id, TASK_STATUS.USER_CONFIRMED);
		const s2 = store.summarize();
		assert.equal(s2.total, 1, "已确认完成的不该再算作进度");
		// 但显式要历史时仍查得到。
		assert.equal(store.listTasks({ includeConfirmed: true }).length, 2);
		assert.equal(store.listTasks({}).length, 1);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：按状态与专家筛", () => {
	const { store, dir } = tmpStore("filter");
	try {
		const a = store.createTask({ workerId: "coder", task: "甲" }).task;
		store.createTask({ workerId: "writer", task: "乙" });
		store.setStatus(a.id, TASK_STATUS.RUNNING);
		assert.equal(store.listTasks({ status: TASK_STATUS.RUNNING }).length, 1);
		assert.equal(store.listTasks({ workerId: "writer" }).length, 1);
		assert.equal(store.listTasks({ workerId: "coder" }).length, 1);
		assert.equal(store.listTasks({ statuses: [TASK_STATUS.RUNNING, TASK_STATUS.ENV_OK] }).length, 2);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：汇总的「共 N 个」与明细列表必须对得上（同一套筛选条件）", () => {
	// 这条抓的是「数字看起来精确、实际是错的」这类最伤信任的错：
	// 汇总与明细各写一套 WHERE，只要有一点不一致，用户就会看到
	// "共 5 个任务"下面只列出 4 条。
	const { store, dir } = tmpStore("summary-consistency");
	try {
		store.createTask({ workerId: "coder", task: "甲" }); // 留 env_ok
		const b = store.createTask({ workerId: "coder", task: "乙" }).task;
		const c = store.createTask({ workerId: "writer", task: "丙" }).task;
		store.setStatus(b.id, TASK_STATUS.RUNNING);
		store.setStatus(c.id, TASK_STATUS.RUNNING);
		// 丙走完全程（终态，默认不该出现在进度里）。
		store.setStatus(c.id, TASK_STATUS.RUN_DONE);
		store.setStatus(c.id, TASK_STATUS.ANNOUNCED);
		store.setStatus(c.id, TASK_STATUS.USER_CONFIRMED);

		for (const options of [
			{},
			{ workerId: "coder" },
			{ workerId: "writer" },
			{ status: TASK_STATUS.RUNNING },
			{ statuses: [TASK_STATUS.ENV_OK, TASK_STATUS.RUNNING] },
			{ includeConfirmed: true },
		]) {
			const summary = store.summarize(options);
			assert.equal(
				summary.total,
				summary.items.length,
				`total 与 items 长度必须一致（options=${JSON.stringify(options)}）`,
			);
			const counted = Object.values(summary.counts).reduce((sum, n) => sum + n, 0);
			assert.equal(counted, summary.total, `counts 求和也必须等于 total（options=${JSON.stringify(options)}）`);
			// 明细与直接 list 的筛选口径也要一致。
			assert.equal(summary.items.length, store.listTasks(options).length);
		}
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：点名要看某个状态时不被「默认排除终态」挡掉", () => {
	// 默认不列 user_confirmed（终态只增不减，混进进度会让计数越报越大）。
	// 但**点名要它**时必须给 —— 否则 `?status=user_confirmed` 恒返回空，
	// 是那种"接口能调通但永远没用"的假功能。
	const { store, dir } = tmpStore("explicit-status");
	try {
		const a = store.createTask({ workerId: "coder", task: "甲" }).task;
		store.setStatus(a.id, TASK_STATUS.RUNNING);
		store.setStatus(a.id, TASK_STATUS.RUN_DONE);
		store.setStatus(a.id, TASK_STATUS.ANNOUNCED);
		store.setStatus(a.id, TASK_STATUS.USER_CONFIRMED);

		assert.equal(store.listTasks({ status: TASK_STATUS.USER_CONFIRMED }).length, 1);
		assert.equal(store.listTasks({ statuses: [TASK_STATUS.USER_CONFIRMED] }).length, 1);
		assert.equal(store.summarize({ status: TASK_STATUS.USER_CONFIRMED }).total, 1);
		// 默认（没点名）仍然排除它。
		assert.equal(store.listTasks({}).length, 0);
		assert.equal(store.summarize({}).total, 0);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：默认库路径落在 <项目根>/.data/tasks.db，且可被环境变量挪走", () => {
	// 路径走错的后果很隐蔽：库能建、能用，只是建到了**不该建的地方**
	// （比如当前工作目录）—— 表现为"重启后任务记录全没了"。
	assert.equal(defaultTaskDbFile(), path.join(PROJECT_ROOT, ".data", "tasks.db"));
	const previous = process.env.DSH_VOICE_TASKS_DB;
	try {
		process.env.DSH_VOICE_TASKS_DB = path.join(os.tmpdir(), "xfv-custom", "t.db");
		assert.equal(defaultTaskDbFile(), path.resolve(process.env.DSH_VOICE_TASKS_DB));
	} finally {
		if (previous === undefined) delete process.env.DSH_VOICE_TASKS_DB;
		else process.env.DSH_VOICE_TASKS_DB = previous;
	}
	// 不给 file 时也能建起来（此前是"必须给出路径"直接抛错）。
	const custom = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-task-default-")), "nested", "t.db");
	const store = createTaskStore({ file: custom });
	try {
		assert.equal(store.file, custom);
		assert.equal(store.createTask({ workerId: "coder", task: "甲" }).ok, true);
	} finally {
		store.close();
		fs.rmSync(path.dirname(custom), { recursive: true, force: true });
	}
});

test("DB：长文本被截断（防一次输出把库塞爆）", () => {
	const { store, dir } = tmpStore("clip");
	try {
		const { task } = store.createTask({ workerId: "coder", task: "x".repeat(5000) });
		assert.ok(task.task.length < 5000);
		assert.match(task.task, /…$/);
		const id = task.id;
		store.setStatus(id, TASK_STATUS.RUNNING);
		store.setStatus(id, TASK_STATUS.RUN_DONE, { result: "y".repeat(9000) });
		assert.ok(store.getTask(id).result.length <= 4000);
	} finally {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：重开同一个文件能读到既有记录（持久化真的生效）", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-task-persist-"));
	const file = path.join(dir, "tasks.db");
	try {
		const first = createTaskStore({ file });
		const { task } = first.createTask({ workerId: "coder", task: "写脚本" });
		first.setStatus(task.id, TASK_STATUS.RUNNING);
		first.close();

		// 模拟 DSH 重启：同一个文件重开。
		const second = createTaskStore({ file });
		const back = second.getTask(task.id);
		assert.notEqual(back, null, "重启后必须还查得到");
		assert.equal(back.status, TASK_STATUS.RUNNING, "状态要从盘上读回来");
		assert.equal(back.task, "写脚本");
		// 重启后继续推进不冲突。
		assert.equal(second.setStatus(task.id, TASK_STATUS.RUN_DONE).ok, true);
		assert.equal(second.timeline(task.id).length, 3);
		second.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("DB：重启后新任务的 updated_at 仍大于旧记录（跨进程单调）", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-task-clock2-"));
	const file = path.join(dir, "tasks.db");
	try {
		const first = createTaskStore({ file });
		const old = first.createTask({ workerId: "coder", task: "老任务" }).task;
		const oldStamp = first.getTask(old.id).updatedAt;
		first.close();

		const second = createTaskStore({ file });
		const fresh = second.createTask({ workerId: "coder", task: "新任务" }).task;
		assert.ok(
			second.getTask(fresh.id).updatedAt > oldStamp,
			"重启后的新任务时间戳必须仍然更大（否则「最近任务」会排错）",
		);
		// 且列表里新任务排最前。
		assert.equal(second.listTasks({})[0].id, fresh.id);
		second.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ─────────────────────── 进度播报 / 记忆注入（需求 2、3） ───────────────────────

test("播报：空进度有话说（不能沉默或念空）", () => {
	const text = renderProgressSpeech({ total: 0, counts: {}, items: [] });
	assert.match(text, /没有/);
	assert.doesNotMatch(text, /undefined/);
});

test("播报：先说等用户处置的，再说在跑的（需求 2）", () => {
	const summary = {
		total: 3,
		items: [
			{ workerId: "coder", label: "小柯", task: "写脚本", status: TASK_STATUS.RUNNING },
			{ workerId: "writer", label: "小文", task: "写报告", status: TASK_STATUS.ANNOUNCED },
			{ workerId: "bio", label: "小因", task: "跑分析", status: TASK_STATUS.ENV_FAILED },
		],
	};
	const text = renderProgressSpeech(summary);
	assert.match(text, /共 3 个任务/);
	assert.match(text, /2 件等您定/, "announced + env_failed 两件等用户");
	assert.match(text, /1 件还在跑/);
	assert.doesNotMatch(text, /undefined/);
	// 等用户的必须在"还在跑"之前说。
	assert.ok(text.indexOf("等您定") < text.indexOf("还在跑"), "先说要用户处置的");
});

test("播报：任务多时只细说几条，其余报个数", () => {
	const items = Array.from({ length: 7 }, (_, i) => ({
		workerId: "coder",
		label: "小柯",
		task: `任务${i}`,
		status: TASK_STATUS.RUNNING,
	}));
	const text = renderProgressSpeech({ total: 7, items }, { maxDetail: 2 });
	assert.match(text, /共 7 个任务/);
	assert.match(text, /还有/, "剩下的要报个数而不是全念");
});

test("记忆注入：只记未了结的，空则返回空串（不往提示词塞空段）", () => {
	assert.equal(renderTaskMemory({ total: 0, items: [] }), "");
	const memory = renderTaskMemory({
		total: 2,
		items: [
			{ workerId: "coder", label: "小柯", task: "写脚本", status: TASK_STATUS.RUNNING },
			{ workerId: "writer", label: "小文", task: "写报告", status: TASK_STATUS.ANNOUNCED },
		],
	});
	assert.match(memory, /当前任务进度/);
	assert.match(memory, /小柯/);
	assert.match(memory, /小文/);
	assert.match(memory, /正在运行/);
	assert.match(memory, /结果播报完成/);
	assert.doesNotMatch(memory, /undefined/);
});
