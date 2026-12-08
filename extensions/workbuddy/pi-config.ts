/**
 * 把 WorkBuddy 写成 Pi 的正式供应商（models.json）。
 *
 * 扩展启动时的 registerProvider 只在「当前这次运行」有效；要让供应商长期存在、
 * 任何新会话都能在 /model 里选到，就得落到 <agent-dir>/models.json。
 *
 * 写入策略：
 *   · 只增改 workbuddy-cn / workbuddy-global 两个键，其它 provider 原样保留；
 *   · 覆盖前先备份成 models.json.bak.<时间戳>；
 *   · 解析失败（用户手改坏了 JSON）就抛错，绝不擅自重建整个文件；
 *   · 走 withFileMutationQueue，和内置 edit / write 共用同一把文件锁。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export function agentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR?.trim();
	return env && env !== "" ? env : join(homedir(), ".pi", "agent");
}

export function modelsJsonPath(): string {
	return join(agentDir(), "models.json");
}

interface ModelsFile {
	providers?: Record<string, any>;
	[key: string]: any;
}

function readModelsFile(): ModelsFile {
	const path = modelsJsonPath();
	if (!existsSync(path)) return { providers: {} };
	const raw = readFileSync(path, "utf8").trim();
	if (raw === "") return { providers: {} };
	let parsed: ModelsFile;
	try {
		parsed = JSON.parse(raw) as ModelsFile;
	} catch (error) {
		throw new Error(`${path} 不是合法 JSON，未做任何修改：${String(error).slice(0, 120)}`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${path} 顶层不是对象，未做任何修改`);
	}
	if (parsed.providers === undefined || typeof parsed.providers !== "object" || parsed.providers === null) {
		parsed.providers = {};
	}
	return parsed;
}

/** models.json 里已经配置过的 provider 名。 */
export function configuredProviders(): string[] {
	try {
		return Object.keys(readModelsFile().providers ?? {});
	} catch {
		return [];
	}
}

/** 把若干 provider 条目写进 models.json，返回写入路径与备份路径。 */
export async function upsertProviders(entries: Record<string, any>): Promise<{ path: string; backup?: string }> {
	const path = modelsJsonPath();
	return withFileMutationQueue(path, async () => {
		const file = readModelsFile();
		const providers = file.providers ?? {};
		const next = { ...providers };
		for (const [name, entry] of Object.entries(entries)) next[name] = entry;
		file.providers = next;

		mkdirSync(dirname(path), { recursive: true });
		let backup: string | undefined;
		if (existsSync(path)) {
			backup = `${path}.bak.${Date.now()}`;
			try {
				copyFileSync(path, backup);
			} catch {
				backup = undefined;
			}
		}
		writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, "utf8");
		return { path, backup };
	});
}
