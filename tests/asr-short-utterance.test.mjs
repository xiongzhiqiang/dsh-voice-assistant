/**
 * V2.4.3 回归：短音频不再被宿主 Silero VAD 二次切句吞掉。
 *
 * 背景：客户端 `HttpAsrEngine` 已用 VAD 切好段，worker 又套一层 Silero VAD
 * （minSpeech 0.25 / minSilence 0.5）。「小凤」两字约 0.5–0.9s，VAD 一个
 * segment 都不吐 → `decode()` 零次 → 返回空文本 → `onFinal` 不触发 →
 * 唤醒判定没机会跑。V2.4.2 的探针全用 `feed()` 注入文本，正好绕过这一层，
 * 所以「23 种写法全命中」全绿但用户仍唤不醒。
 *
 * 这里钉住切句策略的纯函数；真实推理与端到端由 `npm run probe:wake-asr` 验。
 */
import {
	DEFAULT_SHORT_UTTERANCE_SECONDS,
	needsWholeAudioFallback,
	shouldDecodeDirectly,
} from "../lib/asr/segment.js";
import { normalizeConfig } from "../lib/config.js";

const failures = [];
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures.push({ name, actual, expected });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` → ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`}`);
};
const report = () => {
	if (failures.length > 0) {
		console.error(`\n${failures.length} 项失败：`);
		for (const item of failures) console.error(`  - ${item.name}: ${JSON.stringify(item.actual)} / 期望 ${JSON.stringify(item.expected)}`);
		process.exitCode = 1;
	} else {
		console.log("全部通过");
	}
};

console.log("── 短音频直推判定 ──");
check("默认阈值 3 秒", DEFAULT_SHORT_UTTERANCE_SECONDS, 3);
// 真实链路：浏览器 wake 档 300ms 收尾 + 「小凤」0.5s → 约 0.8s。
check("唤醒词片段 0.8s 走直推", shouldDecodeDirectly(0.8), true);
check("0.5s 极短片段走直推", shouldDecodeDirectly(0.5), true);
check("1.5s 短句仍走直推", shouldDecodeDirectly(1.5), true);
check("恰好 3s 走直推（边界含等号）", shouldDecodeDirectly(3, 3), true);
check("3.1s 长音频走 VAD 切句", shouldDecodeDirectly(3.1, 3), false);
check("10s 整句走 VAD 切句", shouldDecodeDirectly(10), false);
check("0 秒不直推（空音频不该 decode）", shouldDecodeDirectly(0), false);
check("负数不直推", shouldDecodeDirectly(-1), false);
check("NaN 不直推", shouldDecodeDirectly(Number.NaN), false);
check("Infinity 不直推", shouldDecodeDirectly(Infinity), false);
check("非法阈值回落默认", shouldDecodeDirectly(2, 0), true);
check("非法阈值 NaN 回落默认", shouldDecodeDirectly(2, Number.NaN), true);
check("自定义阈值 1.0 生效", shouldDecodeDirectly(2, 1), false);
check("自定义阈值 5 生效", shouldDecodeDirectly(4, 5), true);

console.log("── VAD 零段兜底判定 ──");
check("零段必须兜底直推", needsWholeAudioFallback(0), true);
check("负数段数必须兜底", needsWholeAudioFallback(-1), true);
check("NaN 段数必须兜底", needsWholeAudioFallback(Number.NaN), true);
check("undefined 段数必须兜底", needsWholeAudioFallback(undefined), true);
check("出过 1 段不兜底", needsWholeAudioFallback(1), false);
check("出过 3 段不兜底", needsWholeAudioFallback(3), false);

console.log("── 配置归一化 ──");
check("默认短音频阈值", normalizeConfig({}).asr.local.shortUtteranceSeconds, 3);
check("字符串数值可接受", normalizeConfig({ asr: { local: { shortUtteranceSeconds: "1.5" } } }).asr.local.shortUtteranceSeconds, 1.5);
check("低于下限被钳到 0.2", normalizeConfig({ asr: { local: { shortUtteranceSeconds: 0.01 } } }).asr.local.shortUtteranceSeconds, 0.2);
check("高于上限被钳到 30", normalizeConfig({ asr: { local: { shortUtteranceSeconds: 999 } } }).asr.local.shortUtteranceSeconds, 30);
check("非法值回落默认", normalizeConfig({ asr: { local: { shortUtteranceSeconds: "abc" } } }).asr.local.shortUtteranceSeconds, 3);

report();
