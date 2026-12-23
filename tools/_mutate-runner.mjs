/**
 * 负向对照（变异测试）通用执行器。
 *
 * 统一处理三件事，避免 8 个 `tools/mutate-*.mjs` 各自踩坑：
 * 1. **跨平台换行**：Windows 下工作区可能是 CRLF，而变异锚点按 LF 编写；
 *    匹配与替换均在 LF 归一化视图上完成，写回时恢复文件原有换行符，
 *    还原时写回逐字节原稿。
 * 2. **异常不脏文件**：外层 `try / finally` + `SIGINT` / `SIGTERM` 兜底还原，
 *    中途取消或抛错绝不把变异代码留在工作区。
 * 3. **Node 24 失败计数**：兼容自定义汇总（`N 项失败`）、Node 24 spec 汇总
 *    （`ℹ fail N` / `✖`）、TAP（`not ok`）与 `# FAIL `，非零退出时不再误报 0。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

function normalizeLf(text) {
	return text.replace(/\r\n/g, "\n");
}

function countFailed(out) {
	const zhSummary = out.match(/(\d+)\s*项失败/);
	if (zhSummary !== null) return Number(zhSummary[1]);
	const nodeFailSummary = out.match(/^\s*[ℹi]\s+fail\s+(\d+)/m);
	if (nodeFailSummary !== null && Number(nodeFailSummary[1]) > 0) return Number(nodeFailSummary[1]);
	const tapNotOk = (out.match(/^not ok /gm) ?? []).length;
	if (tapNotOk > 0) return tapNotOk;
	const hashFail = (out.match(/# FAIL /g) ?? []).length;
	if (hashFail > 0) return hashFail;
	const crossFail = (out.match(/^\s*✖ /gm) ?? []).length;
	if (crossFail > 0) return crossFail;
	return 1;
}

/**
 * 运行一组变异测试。
 * @param {{ files?: string[], tests: string | string[], mutations: Array<{ file: string, name: string, anchor: string, replacement: string, expectCatch?: boolean }>, unit?: string }} config
 */
export function runMutationSuite({ files = [], tests, mutations, unit = "处变红" }) {
	const testArgs = Array.isArray(tests) ? tests : [tests];
	const allFiles = Array.from(new Set([...files, ...mutations.map((m) => m.file)]));
	const originals = new Map();
	for (const file of allFiles) originals.set(file, fs.readFileSync(file, "utf8"));

	let restored = false;
	function restoreAll() {
		for (const [file, text] of originals) {
			if (fs.readFileSync(file, "utf8") !== text) {
				fs.writeFileSync(file, text, "utf8");
			}
		}
		restored = true;
	}

	const onSignal = (sig) => {
		try {
			restoreAll();
		} finally {
			process.exit(sig === "SIGINT" ? 130 : 143);
		}
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	function runTests() {
		try {
			execFileSync(process.execPath, ["--test", ...testArgs], { stdio: "pipe" });
			return { ok: true, out: "" };
		} catch (error) {
			return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
		}
	}

	let failures = 0;

	try {
		const baseline = runTests();
		if (!baseline.ok) {
			console.error("基线就是红的 —— 先修好再跑负向对照");
			console.error(baseline.out.slice(-2000));
			process.exit(1);
		}
		console.log("基线：全绿 ✓\n");

		for (const mutation of mutations) {
			const original = originals.get(mutation.file);
			const origLf = normalizeLf(original);
			const anchorLf = normalizeLf(mutation.anchor);
			const replLf = normalizeLf(mutation.replacement);
			const hits = origLf.split(anchorLf).length - 1;
			if (hits !== 1) {
				console.error(`ANCHOR-MISS: 「${mutation.name}」在 ${mutation.file} 命中 ${hits} 次（必须恰好 1 次）`);
				failures += 1;
				continue;
			}
			const eol = original.includes("\r\n") ? "\r\n" : "\n";
			const mutatedLf = origLf.replace(anchorLf, replLf);
			const mutated = eol === "\r\n" ? mutatedLf.replace(/\n/g, "\r\n") : mutatedLf;
			restored = false;
			let result;
			try {
				fs.writeFileSync(mutation.file, mutated, "utf8");
				result = runTests();
			} finally {
				restoreAll();
			}
			if (mutation.expectCatch === false) {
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
				console.log(`✓ 「${mutation.name}」→ ${countFailed(result.out)} ${unit}`);
			}
		}
	} finally {
		if (!restored) restoreAll();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}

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
	console.log(`全部 ${mutations.length} 条变异都被抓住，且还原后全绿 ✓`);
}
