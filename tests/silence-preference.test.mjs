/** 「停止时长」偏好 + TurnGate 热切换自检（不需要浏览器）。 */
import {
	SILENCE_PREFERENCE_KEY,
	STOP_DURATION_OPTIONS,
	FOLLOW_CONFIG,
	normalizeSilencePreference,
	readSilencePreference,
	writeSilencePreference,
	stopDurationOptions,
} from "../src/client/core/silence-preference.js";
import { SILENCE_SUBMIT_MS } from "../src/client/core/constants.js";
import { TurnGate } from "../src/client/core/turn.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

/** 与 localStorage 同形状的内存存储。 */
function memoryStore(initial = {}) {
	const map = new Map(Object.entries(initial));
	return {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		_dump: () => Object.fromEntries(map),
	};
}

/** 可推进的假时钟，用于钉住「改设置本身不触发提交」。 */
function makeClock() {
	let now = 1000;
	let seq = 0;
	const timers = new Map();
	return {
		now: () => now,
		setTimer: (fn, delay) => {
			seq += 1;
			timers.set(seq, { at: now + delay, fn });
			return seq;
		},
		clearTimer: (handle) => timers.delete(handle),
		advance(ms) {
			const target = now + ms;
			for (;;) {
				let next = null;
				for (const [handle, timer] of timers) {
					if (timer.at <= target && (next === null || timer.at < next.timer.at)) next = { handle, timer };
				}
				if (next === null) break;
				timers.delete(next.handle);
				now = next.timer.at;
				next.timer.fn();
			}
			now = target;
		},
	};
}

console.log("\n── 默认值与档位 ──");
// V2.6：提交层阈值 3s → 500ms（配合全双工打断，截半句的代价被"接着说"吸收）。
check("默认静音阈值 0.5 秒（V2.6 双工）", SILENCE_SUBMIT_MS, 500);
check("storage key 稳定", SILENCE_PREFERENCE_KEY, "xfv:v1:stop-silence-ms");
check("档位固定且升序", STOP_DURATION_OPTIONS, [500, 1000, 2000, 3000, 5000]);
check("跟随配置哨兵不是合法档位", STOP_DURATION_OPTIONS.includes(FOLLOW_CONFIG), false);

console.log("\n── 偏好归一化 ──");
check("合法数字", normalizeSilencePreference(3000), 3000);
check("合法数字字符串", normalizeSilencePreference("2000"), 2000);
check("合法数字字符串（最小档）", normalizeSilencePreference("500"), 500);
check("跟随配置（数字哨兵）", normalizeSilencePreference(0), null);
check("跟随配置（字符串）", normalizeSilencePreference("config"), null);
check("空值", normalizeSilencePreference(""), null);
check("非档位数值回落跟随配置", normalizeSilencePreference(1234), null);
check("垃圾输入不抛", normalizeSilencePreference("abc"), null);
// 老档位 8000 / 10000 已被移出可选项：它们落在"非档位"→ 跟随配置。
// 这条**是**有意的负向对照 —— 若有人把旧档位悄悄加回来，这里会红。
check("已退役的旧档位 8000 不再合法", normalizeSilencePreference(8000), null);
check("已退役的旧档位 10000 不再合法", normalizeSilencePreference(10000), null);

console.log("\n── 读写与持久化 ──");
const store = memoryStore();
check("空存储读跟随配置", readSilencePreference(store), null);
check("写入档位返回该值", writeSilencePreference(5000, store), 5000);
check("写入后读回", readSilencePreference(store), 5000);
check("落盘内容是毫秒字符串", store.getItem(SILENCE_PREFERENCE_KEY), "5000");
check("写跟随配置删除键", writeSilencePreference("config", store), null);
check("删除后读回跟随配置", readSilencePreference(store), null);
check("坏值写入不落盘", writeSilencePreference("nonsense", store), null);
check("无存储读写不抛", [readSilencePreference(null), writeSilencePreference(1000, null)], [null, 1000]);

console.log("\n── 面板选项 ──");
const options = stopDurationOptions(7000);
check("选项数 = 跟随配置 + 5 档", options.length, 6);
check("首项是跟随配置且显示宿主值", options[0], { value: "0", label: "跟随配置（7 秒）" });
// 0.5 秒档必须显示成「0.5 秒」而不是 `Math.round(500/1000)`=0 渲染出的
// 「静音 0 秒」（用户会以为填错了）。这是 `formatSeconds()` 存在的全部理由。
check("最小档是 0.5 秒且标签不退化", options[1], { value: "500", label: "静音 0.5 秒" });
check("末项是 5 秒", options[5], { value: "5000", label: "静音 5 秒" });
// 缺省 / 非法宿主值时首项也要有个合理文案，不能出现「跟随配置（undefined 秒）」。
check(
	"宿主值缺失时首项不出现 undefined",
	stopDurationOptions(undefined)[0].label,
	"跟随配置（0.5 秒）",
);

console.log("\n── TurnGate 热切换（关键回归）──");
{
	const clock = makeClock();
	const commits = [];
	const gate = new TurnGate({
		silenceMs: 10000,
		maxTurnMs: 300000,
		onCommit: (p) => commits.push(p),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	gate.push("这句话只说了一半");
	clock.advance(8000);
	const beforeSwitch = gate.deadline - clock.now();
	check("切换前倒计时在走", beforeSwitch, 2000);
	check("缩小档位返回新值", gate.setSilenceMs(3000), 3000);
	check("改设置本身绝不提交", commits.length, 0);
	check("切换后从现在重新计时", gate.deadline - clock.now(), 3000);
	clock.advance(2999);
	check("新阈值差 1 毫秒仍不提交", commits.length, 0);
	clock.advance(1);
	check("新阈值到点提交一次", commits.length, 1);
	check("提交归因是静音", commits[0]?.reason, "silence");
	check("提交内容是整轮", commits[0]?.text, "这句话只说了一半");
}
{
	const clock = makeClock();
	const gate = new TurnGate({ silenceMs: 3000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	gate.push("再来一句");
	clock.advance(1000);
	const before = gate.deadline - clock.now();
	check("重放同一档位不重排计时", gate.setSilenceMs(3000), 3000);
	check("幂等：倒计时未变", gate.deadline - clock.now(), before);
	// 非法档位（0 已被 `FOLLOW_CONFIG` 占用）回落内置默认 —— V2.6 起是 500ms。
	check("非法档位回落默认值", gate.setSilenceMs(0), SILENCE_SUBMIT_MS);
	check("诊断面报出新阈值（回落后的默认值）", gate.inspect().silenceMs, SILENCE_SUBMIT_MS);
}

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败`);
	for (const failure of failures) console.error(`  - ${failure.name}: ${JSON.stringify(failure.actual)} / 期望 ${JSON.stringify(failure.expected)}`);
	process.exitCode = 1;
} else {
	console.log("\n全部通过");
}
