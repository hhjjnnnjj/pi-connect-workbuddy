/**
 * 验证 pi-compound 的 JSON 容错解析（与 src/index.ts 里的实现语义一致）。
 *
 * 为什么要有这份镜像测试：parseJsonLoose / salvageTruncatedJson 没导出，
 * 不能直接 import。这里保留一份等价实现，用真实失败样本回归，
 * 保证「截断 / 带前言 / 带围栏」三种情况都能解析出 candidates。
 */

const Q = String.fromCharCode(34); // 双引号，避免转义噪音

function salvageTruncatedJson(text) {
	const endsInsideString = (s) => {
		let inStr = false;
		let esc = false;
		for (const ch of s) {
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === Q) inStr = false;
				continue;
			}
			if (ch === Q) inStr = true;
		}
		return inStr;
	};

	const unclosed = (s) => {
		const open = [];
		let inStr = false;
		let esc = false;
		for (const ch of s) {
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === Q) inStr = false;
				continue;
			}
			if (ch === Q) inStr = true;
			else if (ch === "{") open.push("{");
			else if (ch === "[") open.push("[");
			else if (ch === "}" || ch === "]") open.pop();
		}
		return open;
	};

	for (let cut = text.length; cut > 1; cut--) {
		let candidate = text.slice(0, cut);
		if (endsInsideString(candidate)) candidate += Q;
		const open = unclosed(candidate);
		for (let k = open.length - 1; k >= 0; k--) candidate += open[k] === "{" ? "}" : "]";
		try {
			return JSON.parse(candidate);
		} catch {
			/* 再砍短一点继续试 */
		}
	}
	return null;
}

function parseJsonLoose(text) {
	const raw = text.trim();
	const candidates = [raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "")];
	const firstBrace = raw.search(/[{[]/);
	const lastBrace = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"));
	if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
	for (const attempt of candidates) {
		try {
			return JSON.parse(attempt);
		} catch {
			/* 下一个策略 */
		}
	}
	const salvage = salvageTruncatedJson(firstBrace >= 0 ? raw.slice(firstBrace) : raw);
	if (salvage !== null) return salvage;
	return JSON.parse(candidates[0] ?? raw);
}

const cases = [
	["正常 JSON", '{"candidates":[{"title":"a","content":"b"}]}'],
	["带 ```json 围栏", '```json\n{"candidates":[{"title":"a"}]}\n```'],
	["带中文前言", '好的，以下是提取结果：\n{"candidates":[{"title":"a","content":"b"}]}'],
	["被截断（缺闭合括号）", '{"candidates":[{"title":"a","content":"这是一条被输出上限截断的内'],
	["被截断（数组未闭合）", '{"candidates":[{"doc":"x","title":"t","content":"c"},{"doc":"x","title":"t2"'],
	["完全空字符串", ""],
];

let pass = 0;
for (const [name, input] of cases) {
	try {
		const out = parseJsonLoose(input);
		const n = Array.isArray(out?.candidates) ? out.candidates.length : "?";
		console.log(`✅ ${name.padEnd(24)} → candidates=${n}`);
		pass++;
	} catch {
		if (name === "完全空字符串") {
			console.log(`✅ ${name.padEnd(24)} → 按预期抛错（空响应无法解析）`);
			pass++;
		} else {
			console.log(`❌ ${name.padEnd(24)} → 解析失败`);
		}
	}
}
console.log(`\n${pass}/${cases.length} 通过`);
process.exit(pass === cases.length ? 0 : 1);
