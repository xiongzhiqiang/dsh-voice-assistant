/**
 * V2.4.4 监听策略自检。
 *
 * ## 钉住的那个 bug
 *
 * 唤醒短档（300ms 收尾 / 600 字节下限）只在**状态迁移**时下发过一次，
 * `swapEngine()` 换引擎时没重新下发 —— 新引擎退回构造时的常规档
 * （700ms / 2000 字节），「小凤」这种短片段被字节下限丢掉，且不报错。
 * 换引擎又几乎总发生在待机中（异步探测完成 / 用户在面板里选引擎），
 * 于是表现为「浏览器识别能唤醒、本地 SenseVoice 怎么喊都没反应」。
 *
 * 这里用**纯函数 + 假引擎**把这条判据钉死，不需要开浏览器。
 */
import { listeningPolicy, applyListeningPolicy } from "../src/client/core/listen-policy.js";
import { resolveClipLanguage } from "../src/client/core/engines/speech.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};

// ── 判据本身 ──────────────────────────────────────────────────────────
check("待机：开麦 + 唤醒短档", listeningPolicy({ status: "standby", keepWakeWord: true }), { listen: true, wake: true });
check("休眠常听：开麦 + 唤醒短档", listeningPolicy({ status: "sleeping", keepWakeWord: true }), { listen: true, wake: true });
check("休眠关闭常听：关麦（档位仍标唤醒，无副作用）", listeningPolicy({ status: "sleeping", keepWakeWord: false }), {
	listen: false,
	wake: true,
});
check("已唤醒：开麦 + 常规档（整句指令不被切碎）", listeningPolicy({ status: "active" }), { listen: true, wake: false });
check("思考中默认关麦", listeningPolicy({ status: "thinking", steer: false }), { listen: false, wake: false });
check("思考中开插话：开麦 + 常规档", listeningPolicy({ status: "thinking", steer: true }), { listen: true, wake: false });
check("播报中：关麦", listeningPolicy({ status: "speaking" }), { listen: false, wake: false });
check("停用：关麦", listeningPolicy({ status: "off" }), { listen: false, wake: false });

// ── 下发到引擎（换引擎场景就是"在一个全新引擎上再下发一次"）─────────
function makeEngine() {
	const engine = {
		wanted: false,
		mode: "normal",
		starts: 0,
		stops: 0,
		setWakeMode(enabled) {
			engine.mode = enabled === true ? "wake" : "normal";
		},
		start() {
			engine.starts += 1;
			engine.wanted = true;
		},
		stop() {
			engine.stops += 1;
			engine.wanted = false;
		},
	};
	return engine;
}

{
	// 模拟 `swapEngine()`：老引擎停掉、换一个全新的（默认常规档）。
	const fresh = makeEngine();
	applyListeningPolicy(fresh, listeningPolicy({ status: "standby", keepWakeWord: true }));
	check("换引擎后待机仍是唤醒档（本次报障的根因）", fresh.mode, "wake");
	check("换引擎后确实开麦监听", fresh.wanted, true);
}
{
	const fresh = makeEngine();
	applyListeningPolicy(fresh, listeningPolicy({ status: "active" }));
	check("换引擎后已唤醒用常规档", fresh.mode, "normal");
}
{
	// 播报刚结束：开麦交给 armEchoGuard 的延时器，这里不能抢先开。
	const fresh = makeEngine();
	applyListeningPolicy(fresh, listeningPolicy({ status: "active" }), { echoGuardPending: true });
	check("回声静默期不抢开麦", fresh.starts, 0);
}
{
	const fresh = makeEngine();
	fresh.wanted = true;
	applyListeningPolicy(fresh, listeningPolicy({ status: "speaking" }));
	check("需要关麦时会关", fresh.wanted, false);
}
{
	// 幂等：同一策略连下两次，不会反复 start/stop。
	const fresh = makeEngine();
	const policy = listeningPolicy({ status: "standby" });
	applyListeningPolicy(fresh, policy);
	applyListeningPolicy(fresh, policy);
	check("重复下发是幂等的（只开一次麦）", fresh.starts, 1);
}

// ── 短唤醒片段别交给语言自动检测 ─────────────────────────────────────
//
// 0.5 秒两个字不足以判语种，SenseVoice 会判成日/韩/英，输出罗马字或空串，
// 于是 findWake 命中不了 —— 这和 Whisper 那条老坑是同一件事。
check("唤醒片段 + 汉字唤醒词：auto 钉成 zh", resolveClipLanguage("auto", "小凤", true), "zh");
check("整句指令仍交给 auto", resolveClipLanguage("auto", "小凤", false), "auto");
check("用户显式选的语言不被覆盖", resolveClipLanguage("en", "小凤", true), "en");
check("英文唤醒词保持 auto", resolveClipLanguage("auto", "hey", true), "auto");
check("空语言回落 auto", resolveClipLanguage("", "小凤", false), "auto");

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败：`);
	for (const f of failures) console.error(`  - ${f.name}: ${JSON.stringify(f.actual)} ≠ ${JSON.stringify(f.expected)}`);
	process.exit(1);
}
console.log("\nV2.4.4 监听策略自检全部通过");
