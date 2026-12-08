/**
 * V2.4.8 工单确认闸的判据测试（纯函数，不起浏览器）。
 *
 * ## 为什么必须能离线钉死
 *
 * 「用户说了什么算确认」这条判据会被**三条**入口调用（待机/休眠唤醒分支、
 * active 片段的 `handleFinal`、攒满静默后的 `handleTurnCommit`）。判据散在
 * 三处、各写一遍正则必然漂移 —— V2.4.1 已经吃过"语音状态命令在两个入口
 * 不一致"的亏。集中成纯函数之后，这里可以穷举词表，而真机探针只管接线。
 *
 * ## 最贵的两类错误（本文件的主要覆盖目标）
 *
 * 1. **否定被判成同意**：用户说「不对」「不是」，若判成确认就是**派错单**
 *    —— 后台专家真的会去动文件。`CANCFL` 表里含"不是/不对"，它们也能命中
 *    确认表的"是/对"，所以判序必须是**先取消后确认**。
 * 2. **子串匹配**：「我不确认」若做子串匹配会命中"确认"（"不"字在别处）。
 *    所以归一化后必须做**整串**比较。
 *
 * 这两条都在下面有专门的对照断言。
 */
import {
	CONFIRM_WORDS,
	CANCEL_WORDS,
	ROOT_WORKER_ID,
	normalizeOrderReply,
	classifyOrderReply,
	renderOrderSpeech,
	isOrderLive,
	isExpertTarget,
	requiresWorkOrder,
	ORDER_EXPIRED_TEXT,
	ORDER_CANCELLED_TEXT,
} from "../src/client/core/work-order.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── 归一化 ────────────────────────────────────────────────────────────
check("归一化：去标点空白", normalizeOrderReply("好 的。"), "好的");
check("归一化：非字符串给空串", normalizeOrderReply(null), "");
check("归一化：英文大小写", normalizeOrderReply("YES"), "yes");
/**
 * **归一化不再剥语气助词**（V2.4.8 修的真缺陷）。
 *
 * 首版在这里剥掉尾部助词，结果把**词表词本身**剥坏（`算了` → `算`），
 * 于是用户说「算了，不用了」拆不开 → 判 `unclear` → 取消不生效。
 * 现在助词由成分分解在**边界**跳过，归一化只做无歧义清理。
 * 下面这条断言正是那个根因的回归钉：若有人把助词剥回归一化，它立刻变红。
 */
check("归一化：保留词表词里的「了」（剥掉会让「算了」失真成「算」）", normalizeOrderReply("算了"), "算了");
check("归一化：保留尾部助词（由成分分解在边界跳过，不在此处剥）", normalizeOrderReply("确认吧"), "确认吧");
check("归一化：连续语气助词原样保留", normalizeOrderReply("可以呀啊"), "可以呀啊");

// ── 确认 ──────────────────────────────────────────────────────────────
check("确认：确认", classifyOrderReply("确认"), { action: "confirm", matched: "确认" });
check("确认：好", classifyOrderReply("好"), { action: "confirm", matched: "好" });
check("确认：好的呀（边界跳过语气词）", classifyOrderReply("好的呀"), { action: "confirm", matched: "好的" });
check("确认：对（识别常丢标点）", classifyOrderReply("对。"), { action: "confirm", matched: "对" });
check("确认：就这样吧（「就」是词内成分，不能被跳过）", classifyOrderReply("就这样吧"), { action: "confirm", matched: "就这样" });
check("确认：yes", classifyOrderReply("yes"), { action: "confirm", matched: "yes" });
check("确认：OK", classifyOrderReply("OK"), { action: "confirm", matched: "ok" });
check("确认：可以", classifyOrderReply("可以"), { action: "confirm", matched: "可以" });
/**
 * 口语组合（首版整串匹配全部落 `unclear` → 用户答了却不派单）。
 * 「我确认」的「我」、 「确认一下」的「一下」都是边界冗余成分。
 */
check("确认：好的，确认（口语组合）", classifyOrderReply("好的，确认").action, "confirm");
check("确认：确认一下", classifyOrderReply("确认一下").action, "confirm");
check("确认：我确认", classifyOrderReply("我确认").action, "confirm");
check("确认：我确认一下（连剥两层）", classifyOrderReply("我确认一下").action, "confirm");
check("确认：好的好的", classifyOrderReply("好的好的").action, "confirm");

// ── 取消（含"否定词同时是确认表成员"的对照）────────────────────────────
check("取消：取消", classifyOrderReply("取消"), { action: "cancel", matched: "取消" });
check("取消：不对（不能判成确认）", classifyOrderReply("不对"), { action: "cancel", matched: "不对" });
check("取消：不是（不能判成确认）", classifyOrderReply("不是"), { action: "cancel", matched: "不是" });
check("取消：算了", classifyOrderReply("算了"), { action: "cancel", matched: "算了" });
check("取消：先别", classifyOrderReply("先别"), { action: "cancel", matched: "先别" });
check("取消：no", classifyOrderReply("No"), { action: "cancel", matched: "no" });
/**
 * **本次修复的原始报障句**：归一化剥助词的年代，它在真机上判 `unclear`
 * （= 当作新指令，取消根本没生效）。这是最贴近真机的一条回归钉。
 */
check("取消：算了，不用了（修复前的真机失败句）", classifyOrderReply("算了，不用了").action, "cancel");

// ── 未明确（保守取向：只有明确听到确认词才派单）────────────────────────
check("未明确：空", classifyOrderReply(""), { action: "unclear", matched: "" });
check("未明确：答非所问", classifyOrderReply("那个文件在哪来着"), { action: "unclear", matched: "" });
check("未明确：我不确认（**子串匹配会误判成确认**）", classifyOrderReply("我不确认"), { action: "unclear", matched: "" });
check("未明确：没听清", classifyOrderReply("没听清"), { action: "unclear", matched: "" });
check("未明确：只说语气词", classifyOrderReply("嗯"), { action: "unclear", matched: "" });

// ── 词表不变量（防"改词表时破坏取向"）────────────────────────────────
//
// ⚠️ 这一节最初写错了两条（对着**整串**匹配的判据去断言**子串**性质），
// 实测立刻红了两项 —— 是断言错、不是实现错。改断真的不变量，顺便捞出
// 一个真问题：词表里曾有 `确认吧` / `就这样吧` 两条**归一化后与既有词完全
// 相同**的死条目（`吧` 会被 `normalizeOrderReply` 剥掉），永远轮不到。
{
	const normConfirm = CONFIRM_WORDS.map(normalizeOrderReply);
	const normCancel = CANCEL_WORDS.map(normalizeOrderReply);

	/**
	 * 真·不变量：**两表归一化后不相交**。
	 *
	 * 这比"先判取消再判确认"更本质 —— 若两表在归一化后真的撞了（例如将来
	 * 有人往确认表里加「不对」），判序就成了唯一护栏，这条断言会立即变红
	 * 逼人处理。（现状实测无交集：取消表的「不是/不对」归一化后是两个字，
	 * 与确认表的「是/对」不同串，整串比较下不构成碰撞。）
	 */
	const collision = normCancel.filter((word) => normConfirm.includes(word));
	check("两表归一化后不相交（否则判序成了唯一护栏）", collision, []);

	/**
	 * ⚠️ 这两条**不是**"判序的护栏"，别误标成它。
	 *
	 * 实测过负向对照：把 `classifyOrderReply` 的两个循环**颠倒**（先确认后
	 * 取消）再跑本文件 —— **全绿**。原因是现状两表归一化后不相交，判序对
	 * 结果本就没有影响。所以判序目前只是**防御性**写法，没有可观测性质
	 * 可以钉住它（把它写成"断言"反而是假绿）。
	 *
	 * 真正被钉住的是下面这条实施纪律：**整串比较**。把两处 `===` 改成
	 * `includes`（子串）后，「我不确认」会被判成确认 —— 本文件立刻变红。
	 * 这是"否定当同意"的正确防护，也是本判据唯一可观测的取向。
	 */
	for (const negative of ["不是", "不对"]) {
		check(`否定词「${negative}」判取消（子串实现会误判成确认）`, classifyOrderReply(negative).action, "cancel");
	}

	/**
	 * 真·死词检查：**同一表内归一化后重复**的条目永远轮不到。
	 * 词表内部的子串包含（「对」是「不对」的子串）**不是**问题 ——
	 * 判据是整串比较，两码事。
	 */
	const dupConfirm = normConfirm.filter((word, index) => normConfirm.indexOf(word) !== index);
	const dupCancel = normCancel.filter((word, index) => normCancel.indexOf(word) !== index);
	check("确认表内无归一化重复的死条目", dupConfirm, []);
	check("取消表内无归一化重复的死条目", dupCancel, []);
}

// ── 确认范围：**只对真专家**出工单（用户裁定收窄）────────────────────────
//
// V2.4.8 首版范围是「专家派单 + 根助手任务」，用户随后裁定收窄为**仅专家**。
// 这一节是那条裁定的回归钉：若有人把 `general` / 空 target 又放回确认范围，
// 这些断言立刻变红。
//
// ⚠️ 断言必须落在**判据函数**上，不能只断言"界面上没出现工单"——
// 后者在"闸压根没生效"时也成立（假绿）。判据是唯一的真相源。
{
	check("范围：真专家要确认", requiresWorkOrder("file-expert", true), true);
	check("范围：通用（general）**不**要确认", requiresWorkOrder("general", true), false);
	check("范围：无路由（空 target）**不**要确认", requiresWorkOrder("", true), false);
	check("范围：根助手保留 id 常量就是 general", ROOT_WORKER_ID, "general");

	/**
	 * **总开关与"是不是专家"是两个正交条件**，两者都要满足才出工单。
	 * 关掉总开关时，**连专家也不再确认**（退回 V2.4.7 的直接派单）——
	 * 这条与上面那组是不同方向，别只测一边。
	 */
	check("范围：关掉总开关后连专家也不确认", requiresWorkOrder("file-expert", false), false);
	check("范围：关掉总开关后 general 也不确认", requiresWorkOrder("general", false), false);

	/**
	 * `enabled` 缺省视为**开**（与 `lib/config.js` 默认值一致）：调用方
	 * 传 `undefined` 时不能因为漏传而静默关掉这道闸。
	 */
	check("范围：enabled 缺省按开处理", requiresWorkOrder("file-expert"), true);

	/**
	 * 目标可判定的边界：非字符串 / `null` 一律**不是**专家（不出工单）。
	 * 理由：拿不到确定的目标时，`dispatchTarget()` 走的是"语音助手自己处理"
	 * 那条路，不该拦一道确认。宁可少问，不可问错对象。
	 */
	check("范围：target 为 null 不算专家", isExpertTarget(null), false);
	check("范围：target 为 undefined 不算专家", isExpertTarget(undefined), false);
	check("范围：target 为数字不算专家", isExpertTarget(123), false);
	check("范围：普通专家 id 算专家", isExpertTarget("genetic"), true);

	/**
	 * ⚠️ 与上面「general 不确认」配对的**负向对照**：若 `isExpertTarget`
	 * 被写成 `return true`（把所有人都当专家），`general` 那条会红；
	 * 若被写成只看非空（`return workerId !== ""`），`general` 那条也会红。
	 * 也就是说这三条断言真的能区分开"只对专家"和"对所有目标"。
	 */
}

// ── 渲染朗读文案 ──────────────────────────────────────────────────────
check(
	"渲染：带目标专家",
	renderOrderSpeech({ task: "整理一下 D 盘的报表", workerLabel: "文件专家" }, "", 60),
	"我理解的任务是：「整理一下 D 盘的报表」，准备交给文件专家。确认吗？",
);
check(
	"渲染：目标为空时不留半截话",
	renderOrderSpeech({ task: "帮我看看天气", workerLabel: "" }, "", 60),
	"我理解的任务是：「帮我看看天气」。确认要执行吗？",
);
{
	const long = "甲".repeat(80);
	const speech = renderOrderSpeech({ task: long, workerLabel: "文件专家" }, "", 60);
	check("渲染：超长任务被截断并加省略号", speech.includes(`${"甲".repeat(60)}…`), true);
	check("渲染：截断不吞掉句式收尾", speech.endsWith("确认吗？"), true);
}
check(
	"渲染：自定义模板 {task}/{worker}",
	renderOrderSpeech({ task: "写周报", workerLabel: "文档专家" }, "任务：{task}；{worker}。对吗？", 60),
	"任务：写周报；交给文档专家。对吗？",
);
check(
	"渲染：自定义模板目标为空时不出现空 worker 短语",
	renderOrderSpeech({ task: "写周报", workerLabel: "" }, "任务：{task}；{worker}。对吗？", 60),
	"任务：写周报；。对吗？",
);

// ── 超时判据 ──────────────────────────────────────────────────────────
check("存活：未到时限", isOrderLive({ state: "pending", createdAt: 1000, timeoutMs: 20000 }, 5000), true);
check("存活：已过时限", isOrderLive({ state: "pending", createdAt: 1000, timeoutMs: 20000 }, 25000), false);
check("存活：边界（恰好到点算过期）", isOrderLive({ state: "pending", createdAt: 0, timeoutMs: 1000 }, 1000), false);
check("存活：非 pending 一律不算", isOrderLive({ state: "dispatched", createdAt: 0, timeoutMs: 20000 }, 100), false);
check("存活：null 不算", isOrderLive(null, 0), false);
/**
 * **正在朗读**（`createdAt` 还没落值）必须算**有效**。
 *
 * 若这里返回 `false`，用户听到一半就抢答「确认」时会被判成"工单已过期"
 * —— 他明明答了，却什么也没派出去。这是本文件最贴近真机的一条边界。
 */
check("存活：尚未开始计时（正在朗读）算有效", isOrderLive({ state: "pending", createdAt: null, timeoutMs: 20000 }, 99999), true);
check("存活：时限非法（0）不算", isOrderLive({ state: "pending", createdAt: 0, timeoutMs: 0 }, 1), false);

// ── 作废/取消的回执文案必须存在且不是空串 ────────────────────────────
check("超时回执非空", ORDER_EXPIRED_TEXT.trim() !== "", true);
check("取消回执非空", ORDER_CANCELLED_TEXT.trim() !== "", true);

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败`);
	process.exit(1);
}
console.log("\n工单确认闸判据：全部通过");
