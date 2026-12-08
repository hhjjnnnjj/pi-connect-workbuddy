/**
 * 直接跑 compound 的 stage1 提取，把候选打印出来（不写任何文件）。
 * 用途：在 TUI 里看不到候选内容时，用这个读一眼质量。
 *
 * 用 sidecar 里配的 model（inkdot/deepseek-v4.1-flash-1017）。
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";

const COMPOUND_DIR = join(homedir(), ".pi/agent/compound");
const SESSIONS = join(homedir(), ".pi/agent/sessions");

const sessionArg = process.argv[2];
if (!sessionArg) {
	console.error("用法：node compound-stage1.mjs <session.jsonl 路径或文件名片段>");
	process.exit(2);
}

function findSession(ref) {
	const all = [];
	(function walk(d) {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const q = join(d, e.name);
			if (e.isDirectory()) walk(q);
			else if (e.name.endsWith(".jsonl")) all.push(q);
		}
	})(SESSIONS);
	return existsSync(ref) ? ref : all.find((p) => p.includes(ref));
}

const sessionPath = findSession(sessionArg);
if (!sessionPath) {
	console.error("找不到会话：", sessionArg);
	process.exit(1);
}

const sidecar = readFileSync(join(COMPOUND_DIR, "what-i-care-about.compound.yaml"), "utf8");
const body = readFileSync(join(COMPOUND_DIR, "what-i-care-about.md"), "utf8");

/* 从会话里抽出 user/assistant 文本，裁到合理长度 */
const lines = readFileSync(sessionPath, "utf8").split("\n");
const turns = [];
for (const line of lines) {
	if (!line) continue;
	let obj;
	try { obj = JSON.parse(line); } catch { continue; }
	if (obj?.type !== "message") continue;
	const m = obj.message;
	if (!m) continue;
	const role = m.role;
	if (role !== "user" && role !== "assistant") continue;
	const parts = Array.isArray(m.content) ? m.content : [];
	const text = parts
		.filter((p) => p?.type === "text")
		.map((p) => String(p.text ?? ""))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	if (text) turns.push(`${role === "user" ? "USER" : "ASSISTANT"}: ${text.slice(0, 900)}`);
}

const MAX = 60000;
let transcript = turns.join("\n\n");
if (transcript.length > MAX) {
	const half = Math.floor(MAX / 2);
	transcript = transcript.slice(0, half) + `\n\n[... ${transcript.length - MAX} chars omitted ...]\n\n` + transcript.slice(-half);
}

const prompt = [
	"# HOW THIS WORKS",
	"",
	"You read ONE session transcript. Surface candidate additions for the managed document below.",
	"Tag every candidate with the document name \"what-i-care-about\".",
	"Every candidate must reference a specific moment (verbatim user quotes are strongest).",
	"Do not propose items already covered by the current body.",
	"",
	"## doc: what-i-care-about",
	"",
	"### sidecar (full)",
	"```yaml",
	sidecar.trim(),
	"```",
	"",
	"### current body",
	"```markdown",
	body.trim() || "(empty)",
	"```",
	"",
	"---",
	"",
	"## session transcript",
	"",
	transcript,
	"",
	"---",
	"",
	"Respond with JSON only, no fences:",
	'{"candidates":[{"doc":"what-i-care-about","title":"<short>","content":"<the durable preference, imperative voice>","evidence":"<verbatim user quote>","confidence":"high|medium|low"}]}',
].join("\n");

console.log(`会话：${sessionPath}`);
console.log(`transcript ${transcript.length} 字符 / ${turns.length} 轮\n请求中…`);

const apiKey = JSON.parse(readFileSync(join(homedir(), ".pi/agent/models.json"), "utf8")).providers.inkdot;
/* inkdot 的 key 是命令，直接读 pool */
let key = apiKey.apiKey;
if (typeof key === "string" && key.startsWith("!")) {
	key = execFileSync("bash", ["-c", key.slice(1)], { encoding: "utf8" }).trim();
}

const res = await fetch("https://discovery-api.intern-ai.org.cn/v1/chat/completions", {
	method: "POST",
	headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
	body: JSON.stringify({
		model: "deepseek-v4.1-flash-1017",
		messages: [
			{ role: "system", content: "You are the Stage 1 extractor for a personal knowledge system. You ALWAYS respond with valid JSON. No markdown fences, no other text." },
			{ role: "user", content: prompt },
		],
		temperature: 0.2,
	}),
	signal: AbortSignal.timeout(180000),
});

const payload = await res.json();
const text = payload.choices?.[0]?.message?.content ?? "";
let cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
const start = cleaned.indexOf("{");
const end = cleaned.lastIndexOf("}");
if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);

try {
	const parsed = JSON.parse(cleaned);
	console.log(`\n=== ${parsed.candidates?.length ?? 0} 条候选 ===`);
	for (const [i, c] of (parsed.candidates ?? []).entries()) {
		console.log(`\n--- ${i + 1}. ${c.title ?? "(无标题)"} [${c.confidence ?? "?"}] ---`);
		console.log(`内容：${c.content ?? ""}`);
		console.log(`证据：${c.evidence ?? ""}`);
	}
} catch (e) {
	console.log("解析失败：", e.message);
	console.log("原始输出前 800 字：\n", text.slice(0, 800));
}
