/**
 * 重放 pi-compound 的本地补丁（由 patch-compound.sh 调用）。
 * 幂等：已存在的补丁跳过；被 `pi update` 覆盖则重新打上。
 *
 * 用法：node patch-compound.mjs [目标文件]
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";

const target = process.argv[2] ?? "/root/.pi/agent/npm/node_modules/pi-compound/src/index.ts";
if (!existsSync(target)) {
	console.error(`✗ 找不到 ${target}`);
	process.exit(1);
}

let src = readFileSync(target, "utf8");
const original = src;
const applied = [];

/* ── 补丁 3：transcript 上限 ─────────────────────────────────────────── */
if (src.includes("MAX_TRANSCRIPT_CHARS = 400_000")) {
	src = src.replace("MAX_TRANSCRIPT_CHARS = 400_000", "MAX_TRANSCRIPT_CHARS = 120_000");
	applied.push("3. transcript 上限 400k → 120k");
}

/* ── 补丁 2：两处 complete() 加 maxTokens ─────────────────────────────── */
if (!src.includes("maxTokens: 8192")) {
	src = src.replaceAll(
		"{ apiKey: auth.apiKey, headers: auth.headers, signal },",
		"{ apiKey: auth.apiKey, headers: auth.headers, signal, maxTokens: 8192 },",
	);
	applied.push("2. complete() 加 maxTokens: 8192");
}

/* ── 补丁 1：容错解析 ──────────────────────────────────────────────── */
if (!src.includes("salvageTruncatedJson")) {
	const Q = 'const DQ = String.fromCharCode(34);\n\t';
	const fn = [
		"function salvageTruncatedJson(text: string): unknown | null {",
		"\t/* 本机补丁：输出被 maxTokens 截断时，逐字符回退 + 闭合字符串 + 补括号后重试解析。 */",
		Q + "const endsInsideString = (s: string): boolean => {",
		"\t\tlet inStr = false;",
		"\t\tlet esc = false;",
		"\t\tfor (const ch of s) {",
		"\t\t\tif (inStr) {",
		"\t\t\t\tif (esc) esc = false;",
		'\t\t\t\telse if (ch === "\\\\") esc = true;',
		"\t\t\t\telse if (ch === DQ) inStr = false;",
		"\t\t\t\tcontinue;",
		"\t\t\t}",
		"\t\t\tif (ch === DQ) inStr = true;",
		"\t\t}",
		"\t\treturn inStr;",
		"\t};",
		"",
		Q + "const unclosed = (s: string): string[] => {",
		"\t\tconst open: string[] = [];",
		"\t\tlet inStr = false;",
		"\t\tlet esc = false;",
		"\t\tfor (const ch of s) {",
		"\t\t\tif (inStr) {",
		"\t\t\t\tif (esc) esc = false;",
		'\t\t\t\telse if (ch === "\\\\") esc = true;',
		"\t\t\t\telse if (ch === DQ) inStr = false;",
		"\t\t\t\tcontinue;",
		"\t\t\t}",
		"\t\t\tif (ch === DQ) inStr = true;",
		'\t\t\telse if (ch === "{") open.push("{");',
		'\t\t\telse if (ch === "[") open.push("[");',
		'\t\t\telse if (ch === "}" || ch === "]") open.pop();',
		"\t\t}",
		"\t\treturn open;",
		"\t};",
		"",
		"\tfor (let cut = text.length; cut > 1; cut--) {",
		"\t\tlet candidate = text.slice(0, cut);",
		"\t\tif (endsInsideString(candidate)) candidate += DQ;",
		"\t\tconst open = unclosed(candidate);",
		'\t\tfor (let k = open.length - 1; k >= 0; k--) candidate += open[k] === "{" ? "}" : "]";',
		"\t\ttry {",
		"\t\t\treturn JSON.parse(candidate);",
		"\t\t} catch {",
		"\t\t\t/* 再砍短一点 */",
		"\t\t}",
		"\t}",
		"\treturn null;",
		"}",
		"",
	].join("\n");

	const loose = [
		"function parseJsonLoose(text: string): unknown {",
		"\t/* 本机补丁：上游只去 ``` 围栏就 JSON.parse；模型常带前言或被截断。 */",
		"\tconst raw = text.trim();",
		'\tconst candidates = [raw.replace(/^```(?:json)?\\s*/i, "").replace(/\\s*```\\s*$/i, "")];',
		"\tconst firstBrace = raw.search(/[{[]/);",
		'\tconst lastBrace = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"));',
		"\tif (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));",
		"\tfor (const attempt of candidates) {",
		"\t\ttry {",
		"\t\t\treturn JSON.parse(attempt);",
		"\t\t} catch {",
		"\t\t\t/* 下一个策略 */",
		"\t\t}",
		"\t}",
		"\tconst salvage = salvageTruncatedJson(firstBrace >= 0 ? raw.slice(firstBrace) : raw);",
		"\tif (salvage !== null) return salvage;",
		"\treturn JSON.parse(candidates[0] ?? raw);",
		"}",
		"",
	].join("\n");

	/* 替换原 parseJsonLoose（单函数体：try/catch 后 JSON.parse(stripped)） */
	const oldLoose =
		"function parseJsonLoose(text: string): unknown {\n" +
		"\tconst stripped = text\n" +
		"\t\t.trim()\n" +
		'\t\t.replace(/^```(?:json)?\\s*/i, "")\n' +
		'\t\t.replace(/\\s*```\\s*$/i, "");\n' +
		"\treturn JSON.parse(stripped);\n" +
		"}";

	if (src.includes(oldLoose)) {
		src = src.replace(oldLoose, `${loose}\n${fn}`);
	} else {
		/* 原函数被改过：在 parseJsonLoose 前插入新函数，并把原函数改名避免冲突 */
		const anchor = "function parseJsonLoose(text: string): unknown {";
		if (src.includes(anchor)) {
			src = src.replace(anchor, `${loose}\n${fn}\nfunction parseJsonLooseLegacy(text: string): unknown {`);
			console.warn("⚠ parseJsonLoose 结构非预期，改为插入新实现 + 旧函数改名");
		} else {
			console.warn("⚠ 找不到 parseJsonLoose，跳过补丁 1");
		}
	}
	applied.push("1. 容错解析（parseJsonLoose / salvageTruncatedJson）");
}

/* ── 补丁 4：gate 跟随 stage1 ─────────────────────────────────────────── */
if (!src.includes("if (!flags.gateModel)")) {
	const oldGate = src.match(/function resolveGateModel\([\s\S]{0,900}?\n\}\n/);
	if (oldGate) {
		const newGate = [
			"function resolveGateModel(",
			"\tctx: ExtensionCommandContext,",
			"\tflags: RunFlags,",
			"\tstage1Fallback: Model<Api>,",
			"): { model: Model<Api>; usedFallback: boolean; requested: { provider: string; id: string } } {",
			"\t/* 本机补丁：上游默认 gate 用 anthropic/claude-opus-4-5；本机无该凭据，",
			"\t * find() 仍能找到模型定义 → 调用返回 0 token/blocks=[] → 报 JSON 解析错。",
			"\t * 没显式 --gate-model 时直接跟随 stage1 模型。 */",
			"\tif (!flags.gateModel) {",
			"\t\tconst id = (stage1Fallback as unknown as { id?: string }).id ?? \"?\";",
			"\t\treturn { model: stage1Fallback, usedFallback: false, requested: { provider: stage1Fallback.provider, id } };",
			"\t}",
			"\tconst requested = flags.gateModel;",
			"\tconst found = ctx.modelRegistry.find(requested.provider, requested.id);",
			"\tif (found) return { model: found, usedFallback: false, requested };",
			"\treturn { model: stage1Fallback, usedFallback: true, requested };",
			"}",
			"",
		].join("\n");
		src = src.replace(oldGate[0], newGate);
		applied.push("4. gate 跟随 stage1 模型");
	} else {
		console.warn("⚠ 找不到 resolveGateModel，跳过补丁 4");
	}
}

/* ── 补丁 5：stage2 失败落盘诊断 ──────────────────────────────────────── */
if (!src.includes("stage2-raw-")) {
	const marker = "error: `stage2 response not valid JSON:";
	const idx = src.indexOf(marker);
	if (idx > 0) {
		const diag = [
			"\t\t/* 本机补丁：把 stage2 原始响应落盘，便于定位（blocks / stopReason / usage） */",
			"\t\ttry {",
			"\t\t\twriteFileSync(",
			'\t\t\t\tjoin(COMPOUND_DIR, ".log", `stage2-raw-${Date.now()}.txt`),',
			"\t\t\t\t`stopReason=${response.stopReason}\\nblocks=${JSON.stringify(response.content?.map((c) => c.type))}\\nusage=${JSON.stringify(response.usage)}\\n\\n--- text (${responseText.length} chars) ---\\n${responseText}`,",
			'\t\t\t\t"utf-8",',
			"\t\t\t);",
			"\t\t} catch {",
			"\t\t\t/* 诊断失败不影响主流程 */",
			"\t\t}",
			"",
		].join("\n");
		/* 插到包含该 error 的 return 语句之前 */
		const retIdx = src.lastIndexOf("\t\treturn {", idx);
		if (retIdx > 0) {
			src = src.slice(0, retIdx) + diag + src.slice(retIdx);
			applied.push("5. stage2 原始响应落盘");
		} else {
			console.warn("⚠ 定位不到插入点，跳过补丁 5");
		}
	} else {
		console.warn("⚠ 找不到 stage2 错误分支，跳过补丁 5");
	}
}

if (src === original) {
	console.log("所有补丁已在位，无需修改。");
	process.exit(0);
}

if (existsSync(`${target}.pre-patch`)) {
	console.log("（上次的 .pre-patch 备份已存在，保留不覆盖）");
} else {
	copyFileSync(target, `${target}.pre-patch`);
	console.log(`已备份原始文件 → ${target}.pre-patch`);
}
writeFileSync(target, src);
console.log(`\n已应用 ${applied.length} 处补丁：`);
for (const a of applied) console.log(`  ✓ ${a}`);
console.log("\n重启 Pi（或 /reload）后生效。");
