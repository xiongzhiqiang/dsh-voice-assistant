#!/usr/bin/env node
/**
 * 负向对照：逐条破坏 V2.7 的「本地规则库」，验证回归**真的能抓住**。
 *
 * ## 为什么这条链路需要负向对照
 *
 * 需求是「用本地规则库拦截回复一些常用的对话」（缩短思考时间）。这条
 * 链路的失败方向**几乎全在"多认"这一侧**，而且全是静默的：
 *
 * | 破坏了什么 | 症状（不报错、不崩） |
 * |---|---|
 * | 判据退化成子串包含 | 「你好，帮我查一下任务 7」被当问候回掉，**用户真指令凭空消失**；界面看着"助手答了话"，几乎不可能怀疑是规则库吞的 |
 * | 助词在归一化里剥（而非只在串尾） | 词表词自己先被剥坏（`睡觉吧`→`睡觉`），键随之失真 |
 * | 串尾助词不剥 | 「你好呀」接不住（识别器最爱加语气词） |
 * | 尾部剥离剥成空串 | 一句「嗯」被剥成空串，而空串的最坏后果取决于下面的兜底 |
 * | 词表收了工单闸的词 | 用户对工单说「好的」被当闲聊回掉，工单**永远等不到确认**，20 秒超时作废 |
 * | 回复短于 4 净字符 | 念出去被麦克风录回来时越不过 `echo.minLength`，被当**新指令**再走一轮 —— 助手自说自话停不下来 |
 * | stop 不掐播报 | 用户说「别说了」，助手应一声「好，我停下」然后**继续念旧播报** |
 * | stop 顺序反了 | 先回话再掐 → 两句话叠着念 |
 * | sleep 先睡后念 | `sleep()` 会 cancel 播报，先睡就等于那句告别**根本没出声** |
 * | 开关失效 | `smallTalk.enabled=false` 逃生口是死的，用户关不掉规则库 |
 * | 接线没接上 | 判据全对但调用点没插 → 省 LLM 这件事根本没发生 |
 * | 接线排在上下文判据之前 | 工单在等确认时说「好的」被规则库抢走 → 工单超时作废 |
 *
 * 十二条各自对应一种"看起来全绿、真机上用户就是没反应 / 指令被吞 / 助手自说自话"。
 *
 * 脚本对每个变异：改源码 → 跑指定测试 → 期望**出现失败** → 立刻还原。
 * `anchor` 必须在文件里**恰好出现一次**（否则报 ANCHOR-MISS 退出）——
 * 避免"变异静默没生效、对照假绿"（本项目踩过）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const SMALL_TALK = "src/client/core/small-talk.js";
const CONTROLLER = "src/client/core/controller.js";
const TEST = "tests/small-talk.test.mjs";

const MUTATIONS = [
	{
		file: SMALL_TALK,
		name: "判据：退化成子串包含（「你好，帮我查一下任务 7」被当问候吞掉）",
		anchor: "\t\t\tif (key === normalized || key === stripped) {",
		replacement: "\t\t\tif (normalized.includes(key) || stripped.includes(key)) {",
	},
	{
		file: SMALL_TALK,
		name: "归一化：助词在归一化里就剥（词表词自己先被剥坏）",
		anchor: "\treturn text.toLowerCase().replace(/[\\s\\p{P}\\p{S}]/gu, \"\");",
		replacement: "\treturn stripTrailingFillers(text.toLowerCase().replace(/[\\s\\p{P}\\p{S}]/gu, \"\"));",
	},
	{
		file: SMALL_TALK,
		name: "尾部：不剥串尾助词（「你好呀」接不住）",
		anchor: "\tconst stripped = stripTrailingFillers(normalized);",
		replacement: "\tconst stripped = normalized;",
	},
	{
		file: SMALL_TALK,
		// ⚠️ 这条是**已知不可达**（铁律 14 第③类：变异可达性不足，如实记录，不硬凑断言）。
		//
		// `stripTrailingFillers` 的循环条件 `out.length > filler.length` 保证
		// 剥完非空。去掉它（本变异）理论上能让 `stripped` 变成空串，但
		// `classifySmallTalk` 里还有**两道**更早/更严的守卫会先拦下：
		//   ① `if (normalized === "") return null;` —— 纯助词句在这里就返回了；
		//   ② 匹配时 `if (key === "") continue;` —— 空 key 永不参与比较，
		//      而 `stripped === ""` 只能与空 key 相等。
		// 所以这个守卫是**纯防御性**的，常规链路到不了：它对任何输入的
		// 可观测行为都与去掉它一致（`classifySmallTalk("嗯")` 两种实现都返回 null）。
		//
		// 保留它是因为 ② 一旦被改（比如有人删掉那句 continue），① 就成了
		// 最后一道防线；而 ① 依赖"归一化后非空"，那又是另一处不变量。
		// 属于纵深防御，**不是**本缺陷路径上的判据。
		name: "尾部：剥离时允许剥成空串（**已知不可达**，见注释）",
		anchor: "\t\t\tif (out.length > filler.length && out.endsWith(filler)) {",
		replacement: "\t\t\tif (out.endsWith(filler)) {",
		expectCatch: false,
	},
	{
		file: SMALL_TALK,
		name: "交叉：词表收了工单闸的词（「好的」被抢走 → 工单永远等不到确认）",
		anchor: "phrases: [\"你好\", \"您好\", \"哈喽\", \"嗨\", \"早上好\", \"中午好\", \"下午好\", \"晚上好\"],",
		replacement: "phrases: [\"你好\", \"您好\", \"哈喽\", \"嗨\", \"早上好\", \"中午好\", \"下午好\", \"晚上好\", \"好的\"],",
	},
	{
		file: SMALL_TALK,
		name: "长度：回复短于 4 净字符（自回声越不过下限 → 助手自说自话）",
		anchor: "reply: \"再见，有需要再叫我。\",",
		replacement: "reply: \"再见。\",",
	},
	{
		file: SMALL_TALK,
		name: "语言：中英混排回复被剥到不足 4 净字符",
		anchor: "reply: \"不用客气。\",",
		replacement: "reply: \"OK.\",",
	},
	{
		file: CONTROLLER,
		name: "接线：stop 不掐播报（应一声之后继续念旧播报）",
		anchor: "\t\tif (hit.action === \"stop\") this.speaker.cancel();",
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "接线：sleep 先睡后念（`sleep()` 会 cancel 播报 → 告别根本没出声）",
		anchor: "\t\tawait this.speakAside(hit.reply);\n\n\t\t// `sleep`：念完再睡",
		replacement: "\t\tif (hit.action === \"sleep\") this.sleep();\n\t\tawait this.speakAside(hit.reply);\n\n\t\t// `sleep`：念完再睡",
	},
	{
		file: CONTROLLER,
		name: "开关：逃生口失效（smallTalk.enabled=false 关不掉规则库）",
		anchor: "\t\treturn this.config.smallTalk?.enabled !== false;",
		replacement: "\t\treturn true;",
	},
	{
		file: CONTROLLER,
		name: "接线：调用点没插（判据全对，短路根本没发生）",
		anchor: "\t\tif (await this.trySmallTalk(text)) return;",
		replacement: "",
	},
	{
		file: CONTROLLER,
		name: "顺序：规则库提到上下文判据之前（工单词「好的」被抢走）",
		anchor: "\t\tif (await this.tryResolveWorkOrder(text)) return;",
		replacement: "\t\tif (await this.trySmallTalk(text)) return;\n\t\tif (await this.tryResolveWorkOrder(text)) return;",
	},
];

const FILES = [SMALL_TALK, CONTROLLER];
const originals = new Map();
for (const file of FILES) originals.set(file, fs.readFileSync(file, "utf8"));

/** 还原（每条变异跑完立刻还原，避免串联污染）。 */
function restoreAll() {
	for (const [file, text] of originals) fs.writeFileSync(file, text, "utf8");
}

function runTests() {
	try {
		execFileSync(process.execPath, ["--test", TEST], { stdio: "pipe" });
		return { ok: true, out: "" };
	} catch (error) {
		return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
	}
}

/**
 * 数"变红的断言条数"。
 *
 * ## 为什么不能只数 `# FAIL `
 *
 * 测试文件里有两处 `failures.push`，其中**词表查重**那一处刻意不打印
 * `FAIL` 行（它是在循环里直接 push 的）。只数 `# FAIL ` 会把这种情况
 * 记成"0 处变红"，看起来像"变异生效了但没有任何断言管它" —— 实际上
 * 它是被抓住的（汇总行里有条数）。所以优先读汇总行的数字。
 */
function countFailed(out) {
	const summary = out.match(/(\d+) 项失败/);
	if (summary !== null) return Number(summary[1]);
	return (out.match(/# FAIL /g) ?? []).length;
}

let failures = 0;

// 基线：未变异时必须全绿（否则下面的对照没有意义）。
const baseline = runTests();
if (!baseline.ok) {
	console.error("基线就是红的 —— 先修好再跑负向对照");
	console.error(baseline.out.slice(-2000));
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
	if (mutation.expectCatch === false) {
		// 已知不可达：**必须仍然全绿**。若它反而变红了，说明有人把上面
		// 那两道守卫之一拆了 —— 那时这条变异变成可达的，应当升级成正式断言。
		if (result.ok) {
			console.log(`○ 「${mutation.name}」→ 仍然全绿（与注释里的不可达判定一致）`);
		} else {
			console.error(`✗ 「${mutation.name}」居然变红了 —— 它现在是可达的，请把它升级成正式断言`);
			failures += 1;
		}
	} else if (result.ok) {
		console.error(`✗ 假绿：「${mutation.name}」改完测试**仍然全绿** —— 对应断言无效`);
		failures += 1;
	} else {
		console.log(`✓ 「${mutation.name}」→ ${countFailed(result.out)} 处变红`);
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
