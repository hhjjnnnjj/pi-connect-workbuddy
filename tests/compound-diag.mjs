/**
 * 诊断 compound 为什么报 "No sessions matched"。
 * 用与 pi-compound 源码完全一致的逻辑跑一遍 quickSessionMeta + selectSessions。
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";

const SESSIONS_DIR = join(homedir(), ".pi/agent/sessions");
const INDEX_PATH = join(homedir(), ".pi/agent/compound/.index.json");

function walkJsonlFiles(root) {
	const out = [];
	if (!existsSync(root)) return out;
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop();
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
		for (const ent of entries) {
			const full = join(dir, ent.name);
			if (ent.isDirectory()) stack.push(full);
			else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
		}
	}
	return out;
}

function parseSessionFilenameTimestamp(name) {
	// compound 的实现：匹配 ISO 前缀
	const m = name.match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/);
	if (!m) return null;
	const d = new Date(m[1].replace(/-/g, (x, i) => (i === 10 || i === 13 || i === 16 ? ":" : x)));
	return Number.isFinite(d.getTime()) ? d : null;
}

function quickSessionMeta(path) {
	const startedAt = parseSessionFilenameTimestamp(basename(path)) ?? new Date(statSync(path).mtimeMs);
	let cwd = null, messageCount = 0;
	try {
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (!line) continue;
			try {
				const obj = JSON.parse(line);
				if (obj?.type === "session" && typeof obj.cwd === "string" && !cwd) cwd = obj.cwd;
				else if (obj?.type === "message") messageCount++;
			} catch {}
		}
	} catch {}
	return { path, startedAt, cwd, messageCount };
}

const all = walkJsonlFiles(SESSIONS_DIR);
console.log(`扫描到 ${all.length} 个 .jsonl\n`);
const metas = all.map(quickSessionMeta).filter((m) => m.messageCount > 0);
console.log(`messageCount>0 的: ${metas.length} 个\n`);
for (const m of metas.sort((a, b) => b.messageCount - a.messageCount)) {
	console.log(`  ${String(m.messageCount).padStart(5)} 条  ${m.startedAt.toISOString().slice(0, 19)}  cwd=${m.cwd ?? "(无)"}  ${basename(m.path).slice(0, 30)}`);
}

const zero = all.map(quickSessionMeta).filter((m) => m.messageCount === 0);
console.log(`\nmessageCount=0（被过滤掉）的: ${zero.length} 个`);
for (const m of zero.slice(0, 6)) console.log(`  ${basename(m.path).slice(0, 40)}`);

const idx = existsSync(INDEX_PATH) ? JSON.parse(readFileSync(INDEX_PATH, "utf8")) : { docs: {} };
const last = idx.docs?.["what-i-care-about"]?.last_run_at;
console.log(`\nlast_run_at: ${last ?? "(无)"}`);
