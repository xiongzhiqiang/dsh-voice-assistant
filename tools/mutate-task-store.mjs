#!/usr/bin/env node
/**
 * 负向对照：逐条破坏数据库规范，验证回归**真的能抓住**。
 *
 * ## 为什么必须做这一步
 *
 * 本项目的纪律：**断言在被测实现被拿掉时必须变红**，否则它是假绿 ——
 * 它测的其实是"碰巧成立"。四条数据库规范尤其危险，因为它们破坏后的
 * 表现全是**静默**的（不报错、不崩，只是数据慢慢不对）。
 *
 * 脚本对每个变异：改源码 → 跑指定测试 → 期望**出现失败** → 立刻还原。
 * 任何一条变异"改完还全绿"都说明对应断言无效，脚本以非零码退出。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const STORE = "lib/task-store.js";
const STATUS = "lib/task-status.js";
const TESTS = "tests/task-store.test.mjs";

/**
 * 变异清单：每条 = 破坏一种规范，并指名它应该让哪些断言变红。
 * `anchor` 必须在文件里**恰好出现一次**（否则报 ANCHOR-MISS 退出）——
 * 避免"变异静默没生效、对照假绿"（本项目踩过）。
 */
const MUTATIONS = [
	{
		file: STORE,
		name: "原子性：状态变更不再写流水（主表与流水脱钩）",
		anchor: '\t\t\tdb.prepare(\n\t\t\t\t"INSERT INTO task_events (task_id, from_status, to_status, detail, at) VALUES (?, ?, ?, ?, ?)",\n\t\t\t).run(String(id), from, to, detail, at);\n\t\t\tdb.exec("COMMIT");',
		replacement: '\t\t\tdb.exec("COMMIT");',
	},
	{
		file: STORE,
		name: "原子性：非法迁移也照写（不校验，状态可写乱）",
		anchor: '\t\tif (verdict.ok !== true) return { ok: false, reason: verdict.reason, task: toTask(row) };',
		replacement: '\t\tif (false) return { ok: false, reason: verdict.reason, task: toTask(row) };',
	},
	{
		file: STORE,
		name: "幂等性：同状态重复写也记流水（流水被噪音淹没）",
		anchor: '\t\tif (verdict.idempotent === true) {\n\t\t\tconst detail = patch.detail === undefined ? "" : clip(patch.detail, TEXT_MAX);\n\t\t\tif (detail === "") return { ok: true, changed: false, idempotent: true, task: toTask(row) };',
		replacement: '\t\tif (false) {\n\t\t\tconst detail = patch.detail === undefined ? "" : clip(patch.detail, TEXT_MAX);\n\t\t\tif (detail === "") return { ok: true, changed: false, idempotent: true, task: toTask(row) };',
	},
	{
		file: STORE,
		name: "幂等性：建任务撞 id 时不走前检（改由主键报错兜住）",
		anchor: '\t\tif (existing !== undefined && existing !== null) {\n\t\t\t// 幂等返回：连时间戳都**不动**（重复调用不该让"最近更新"往前跳）。\n\t\t\t// `idempotent: true` 让调用方/探针能分辨"这次真的建了"与"读到既有的"。\n\t\t\treturn { ok: true, created: false, idempotent: true, task: toTask(existing) };\n\t\t}',
		replacement: '\t\tif (false) {\n\t\t\treturn { ok: true, created: false, idempotent: true, task: toTask(existing) };\n\t\t}',
	},
	{
		file: STORE,
		name: "时序：时间戳直用时钟值（不再单调，回拨即失效）",
		anchor: '\t\tlastClock = real > lastClock ? real : lastClock + 1;\n\t\treturn lastClock;',
		replacement: '\t\treturn real;',
	},
	{
		file: STORE,
		name: "时序：事件排序改用时间戳而非自增 seq",
		anchor: '"SELECT seq, from_status, to_status, detail, at FROM task_events WHERE task_id = ? ORDER BY seq ASC"',
		replacement: '"SELECT seq, from_status, to_status, detail, at FROM task_events WHERE task_id = ? ORDER BY at ASC"',
	},
	{
		file: STORE,
		name: "ID 唯一性：id 退回进程内自增（重启即重号）",
		anchor: '\treturn `t-${Date.now().toString(36)}-${SALT}-${idSeq}`;',
		replacement: '\treturn `t-${idSeq}`;',
	},
	{
		file: STORE,
		name: "唯一性/初始态：建任务不再校验初始状态",
		anchor: '\t\tif (!TASK_INITIAL_STATUSES.includes(status)) {\n\t\t\t// 建任务只允许落在初始态（`env_checking` / `env_ok`），见 task-status.js。\n\t\t\treturn { ok: false, reason: "illegal-initial-status" };\n\t\t}',
		replacement: '',
	},
	{
		file: STATUS,
		name: "状态机：run_done 直接算终态（用户确认被吞掉）",
		anchor: '\t[TASK_STATUS.RUN_DONE]: [TASK_STATUS.ANNOUNCED],',
		replacement: '\t[TASK_STATUS.RUN_DONE]: [],',
	},
	{
		file: STATUS,
		name: "状态机：同状态不再算幂等（重复上报会被当非法拒掉）",
		anchor: '\tif (from === to) return { ok: true, to, idempotent: true };',
		replacement: '',
	},
	{
		file: STORE,
		name: "汇总：不再复用筛选条件（「共 N 个」与明细列表对不上）",
		anchor:
			'\t\tconst { sql: whereSql, params } = buildWhere(options);\n' +
			'\t\tconst connector = whereSql === "" ? "WHERE" : `${whereSql} AND`;\n' +
			'\t\tconst rows = db\n' +
			'\t\t\t.prepare(`SELECT status, COUNT(*) AS c FROM tasks ${connector} 1 = 1 GROUP BY status`)\n' +
			'\t\t\t.all(...params);',
		replacement: '\t\tconst rows = db.prepare("SELECT status, COUNT(*) AS c FROM tasks GROUP BY status").all();',
	},
	{
		file: STORE,
		name: "汇总：点名要看终态时仍被「默认排除」挡掉（接口恒返回空）",
		anchor: '\t\tif (options.includeConfirmed !== true && !explicitStatus) {',
		replacement: '\t\tif (options.includeConfirmed !== true) {',
	},
	{
		file: STORE,
		name: "路径：默认库文件退回相对路径（建到了当前工作目录）",
		anchor: '\treturn join(PROJECT_ROOT, ".data", TASK_DB_FILE);',
		replacement: '\treturn TASK_DB_FILE;',
	},
];

const originals = new Map();
for (const file of [STORE, STATUS]) originals.set(file, fs.readFileSync(file, "utf8"));

/** 把两个文件都还原（每条变异跑完立刻还原，避免串联污染）。 */
function restoreAll() {
	for (const [file, text] of originals) fs.writeFileSync(file, text, "utf8");
}

function runTests() {
	try {
		execFileSync(process.execPath, ["--test", TESTS], { stdio: "pipe" });
		return { ok: true, out: "" };
	} catch (error) {
		return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
	}
}

let failures = 0;

// 基线：未变异时必须全绿（否则下面的对照没有意义）。
const baseline = runTests();
if (!baseline.ok) {
	console.error("基线就是红的 —— 先修好再跑负向对照");
	process.exit(1);
}
console.log("基线：全绿 ✓\n");

for (const mutation of MUTATIONS) {
	const original = originals.get(mutation.file);
	const hits = original.split(mutation.anchor).length - 1;
	if (hits !== 1) {
		console.error(`ANCHOR-MISS: 「${mutation.name}」在 ${mutation.file} 命中 ${hits} 次（必须恰好 1 次）`);
		failures += 1;
		continue;
	}
	fs.writeFileSync(mutation.file, original.replace(mutation.anchor, mutation.replacement), "utf8");
	const result = runTests();
	restoreAll();
	if (result.ok) {
		console.error(`✗ 假绿：「${mutation.name}」改完测试**仍然全绿** —— 对应断言无效`);
		failures += 1;
	} else {
		const failedCount = (result.out.match(/^not ok /gm) ?? []).length;
		console.log(`✓ 「${mutation.name}」→ ${failedCount} 个测试变红`);
	}
}

// 确保还原干净。
restoreAll();
for (const [file, text] of originals) {
	if (fs.readFileSync(file, "utf8") !== text) {
		console.error(`还原失败：${file} 与原始不一致`);
		process.exit(1);
	}
}
const finalCheck = runTests();
if (!finalCheck.ok) {
	console.error("还原后测试不是绿的 —— 文件可能被改坏了");
	process.exit(1);
}

console.log("");
if (failures > 0) {
	console.error(`${failures} 条变异没被抓住（假绿）`);
	process.exit(1);
}
console.log(`全部 ${MUTATIONS.length} 条变异都被抓住，且还原后全绿 ✓`);
