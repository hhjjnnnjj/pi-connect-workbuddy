/**
 * workbuddy —— Pi 侧接线（移植自 operit-connect-workbuddy 的 ToolPkg）
 *
 * 原项目两部分：
 *   1) 本机反代服务 server.mjs（OpenAI 兼容 /{cn,global}/v1）—— 原样保留在 ../bridge/，
 *      由 install.sh 部署到 /root/workbuddy-bridge，扩展只当客户端。
 *   2) Operit 插件：侧边栏 Compose 面板 + 15 个工具 + 发消息前钩子。
 *      Pi 里没有 Compose，对应关系是：
 *        Compose 面板     → /wb 面板（EntryRenderer 常驻在会话里）+ /wb <子命令>
 *        15 个工具        → 同名 15 个 wb_* 工具
 *        before_send_to_model 钩子 → before_provider_request 保活
 *        wb_sync_config 写宿主模型配置 → 注册 Pi provider（workbuddy-cn / workbuddy-global）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import * as B from "./bridge.ts";
import { copyToPhone, openUrl } from "./device.ts";
import * as PC from "./pi-config.ts";
import { createTools } from "./tools.ts";

const PROVIDER_PREFIX = "workbuddy-";
const PANEL_DATA = "workbuddy-panel";

let api: ExtensionAPI | null = null;
let tools: any[] = [];

function tool(name: string): any {
	return tools.find((item) => item.name === name);
}

/* ---------------------------------------------------------------- *
 * 模型目录 → Pi 模型定义
 * ---------------------------------------------------------------- */

/** 输出上限：上游对 max_tokens 挑剔，默认给保守值，可用 config.json 的 piMaxTokens 覆盖。 */
function maxTokens(): number {
	const env = Number(process.env.WORKBUDDY_MAX_TOKENS ?? "");
	if (Number.isFinite(env) && env > 0) return Math.floor(env);
	const configured = Number(B.serverConfig()?.piMaxTokens ?? "");
	if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
	return 8192;
}

/** 推理模型白名单：默认只认名字里带 think/reason 的，可用 config.json 的 piReasoningModels 覆盖。 */
function looksLikeReasoning(id: string): boolean {
	const configured = B.serverConfig()?.piReasoningModels;
	if (Array.isArray(configured)) return configured.map(String).includes(id);
	return /think|reason|-r1(?:$|-)/i.test(id);
}

function toModelDefinition(model: any): any {
	const id = String(model.id ?? "");
	const window = typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : 128_000;
	return {
		id,
		name: id,
		reasoning: looksLikeReasoning(id),
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: window,
		maxTokens: Math.min(maxTokens(), Math.max(1024, window)),
	};
}

async function fetchCatalog(
	region: B.Region,
	options: { cached?: boolean; signal?: AbortSignal } = {},
): Promise<any[]> {
	const query = options.cached === true ? "?cached=1" : "?refresh=1";
	const response = await B.call("GET", `/${region}/admin/catalog${query}`, {
		timeoutMs: options.cached === true ? 5000 : 60_000,
	});
	if (response.status !== 200 || !Array.isArray(response.json?.models)) {
		throw new Error(`读取${B.REGION_LABELS[region]}模型目录失败：HTTP ${response.status}`);
	}
	return response.json.models as any[];
}

function providerConfig(region: B.Region, models: any[]): any {
	return {
		name: `WorkBuddy ${B.REGION_LABELS[region]}`,
		baseUrl: `${B.bridgeUrl()}/${region}/v1`,
		api: "openai-completions",
		apiKey: B.resolveApiKey(false) ?? undefined,
		models,
		/* 模型目录变了（换账号 / 官方上新）时由 Pi 主动重拉，不用重启。 */
		async refreshModels(context: { signal?: AbortSignal } = {}) {
			const list = await fetchCatalog(region, { signal: context.signal });
			return list.map(toModelDefinition);
		},
	};
}

/** 写进 models.json 的条目：静态模型清单，没有 refreshModels（那是运行时行为）。 */
function providerEntry(region: B.Region, models: any[], apiKey: string | null): any {
	return {
		name: `WorkBuddy ${B.REGION_LABELS[region]}`,
		baseUrl: `${B.bridgeUrl()}/${region}/v1`,
		api: "openai-completions",
		...(apiKey !== null ? { apiKey } : {}),
		models,
	};
}

/**
 * 同步 provider：运行时注册（立即生效）+ 写入 <agent-dir>/models.json（长期生效）。
 * cached=true 时只读服务端磁盘缓存（启动阶段用，不碰上游）；否则强制拉上游。
 * persist=false 时不写 models.json（仅本次运行有效）。
 */
async function syncRegions(regions: B.Region[], options: { cached?: boolean; persist?: boolean } = {}): Promise<string> {
	if (api === null) return "扩展尚未初始化，未同步 provider。";
	const parts: string[] = [];
	const entries: Record<string, any> = {};
	const apiKey = B.resolveApiKey(false);
	for (const target of regions) {
		let models: any[] = [];
		let note = "";
		try {
			models = await fetchCatalog(target, { cached: options.cached === true });
		} catch (error) {
			/* 未登录 / 上游不通都不是致命错误：有旧清单就用旧的，新会话靠 models.json。 */
			note = `（拉取失败：${String(error).replace(/^Error:\s*/, "").slice(0, 80)}）`;
		}
		const definitions = models.map(toModelDefinition);
		if (definitions.length > 0) {
			api.registerProvider(`${PROVIDER_PREFIX}${target}`, providerConfig(target, definitions));
			if (options.persist !== false) entries[`${PROVIDER_PREFIX}${target}`] = providerEntry(target, definitions, apiKey);
		}
		parts.push(`${B.REGION_LABELS[target]} ${definitions.length} 个模型${note}`);
	}

	let where = "";
	if (Object.keys(entries).length > 0) {
		try {
			const written = await PC.upsertProviders(entries);
			where = `\n已写入 ${written.path}${written.backup !== undefined ? `（旧文件备份为 ${written.backup}）` : ""}`;
		} catch (error) {
			where = `\n写入 models.json 失败：${String(error).replace(/^Error:\s*/, "")}`;
		}
	}
	return `已同步模型 provider：${parts.join("，")}。用 /model 选择 workbuddy-* 下的模型。${where}`;
}

async function syncProviders(region?: B.Region, options: { cached?: boolean; persist?: boolean } = {}): Promise<string> {
	return syncRegions(region !== undefined ? [region] : [...B.REGIONS], options);
}

/* ---------------------------------------------------------------- *
 * 面板
 * ---------------------------------------------------------------- */

interface PanelSection {
	title: string;
	lines: string[];
}

interface PanelData {
	title: string;
	generatedAt: string;
	sections: PanelSection[];
}

const numberText = (value: unknown): string => (typeof value === "number" ? String(Math.round(value * 100) / 100) : "—");

async function buildPanel(): Promise<PanelData> {
	const sections: PanelSection[] = [];
	const status = await B.serviceStatus();
	const serviceLines = [
		`地址：${B.bridgeUrl()}`,
		status.up ? `状态：运行中（PID ${status.probe.bridgePid || "?"}）` : "状态：未运行",
		`守护：${status.probe.watchdogUp ? `运行中（PID ${status.probe.watchdogPid}）` : "未运行"}`,
		`API Key：${B.resolveApiKey(false) !== null ? "已读到" : "读不到（检查 config.json）"}`,
	];
	if (!status.up) serviceLines.push(B.bridgeDownMessage(status.setup));
	sections.push({ title: "接入服务", lines: serviceLines });

	for (const region of B.REGIONS) {
		const info = status.health?.regions?.[region] ?? {};
		const lines: string[] = [];
		lines.push(info.signedIn === true ? `账号：${info.account ?? "未知"}（凭据域 ${info.domain ?? "未知"}）` : "账号：未登录");
		if (info.signedIn === true && typeof info.accountCount === "number" && info.accountCount > 0) {
			lines.push(`已保存：${info.accountCount} 个账号`);
		}
		try {
			const credits = await B.call("GET", `/${region}/admin/credits?cached=1`, { auth: true, timeoutMs: 3000 });
			if (typeof credits.json?.total === "number") lines.push(`积分：${numberText(credits.json.total)}`);
		} catch {
			/* 未登录或缓存缺失，跳过积分行 */
		}
		try {
			const activity = await B.call("GET", `/${region}/admin/activity?cached=1`, { auth: true, timeoutMs: 3000 });
			const data = activity.json;
			if (data?.active === true) {
				const left = typeof data.daysLeft === "number" ? `，剩 ${data.daysLeft} 天` : "";
				lines.push(`活动：${data.name}${left}（今日${data.todayCheckedIn === true ? "已签到" : "未签到"}）`);
			}
		} catch {
			/* 同上 */
		}
		try {
			const models = await fetchCatalog(region, { cached: true });
			lines.push(`模型：${models.length} 个（/wb models ${region} 看清单）`);
		} catch {
			/* 未登录时没有缓存 */
		}
		sections.push({ title: `WorkBuddy ${B.REGION_LABELS[region]}`, lines });
	}

	sections.push({
		title: "命令",
		lines: [
			"/wb status|models|accounts|credits|activity|checkin|service|sync|use|rm [region]",
			"/wb login [cn|global]  发起登录并等待授权",
			"模型：/model 里选 WorkBuddy 国内版 / 国际版",
		],
	});

	return { title: "WorkBuddy 面板", generatedAt: new Date().toISOString(), sections };
}

function pushPanel(data: PanelData): void {
	api?.appendEntry(PANEL_DATA, data);
}

/** 长输出写进会话面板（可回看、不进 LLM 上下文），短句才用 toast。 */
function pushText(title: string, text: string): void {
	pushPanel({ title, generatedAt: new Date().toISOString(), sections: [{ title: "", lines: String(text).split("\n") }] });
}

function report(ctx: any, title: string, result: { content: { text: string }[]; isError?: boolean }): void {
	const text = result.content.map((block) => block.text).join("\n");
	if (text.split("\n").length > 1 || text.length > 120) {
		pushText(title, text);
		return;
	}
	ctx.ui.notify(text, result.isError === true ? "error" : "info");
}

/* ---------------------------------------------------------------- *
 * 命令
 * ---------------------------------------------------------------- */

const SUBCOMMANDS = [
	"status",
	"models",
	"accounts",
	"credits",
	"activity",
	"checkin",
	"login",
	"service",
	"sync",
	"use",
	"rm",
	"open",
];

function parseRegionArg(value: string | undefined): B.Region {
	return B.normalizeRegion(value);
}

async function loginFlow(region: B.Region, ctx: any): Promise<void> {
	const started = await B.call("POST", "/admin/login", { body: { region }, timeoutMs: 30_000 });
	if (!started.json?.verificationUri) {
		ctx.ui.notify(`发起登录失败：HTTP ${started.status}`, "error");
		return;
	}
	const uri = String(started.json.verificationUri);
	const loginId = String(started.json.loginId);
	const copied = await copyToPhone(uri);
	await openUrl(uri);
	/* 链接写进会话面板，方便之后再点开；toast 只做一行提醒。 */
	pushText(
		`WorkBuddy ${B.REGION_LABELS[region]} · 发起登录`,
		`授权链接：${uri}\n会话 ID：${loginId}\n有效期：${started.json.expiresIn ?? "?"} 秒\n${copied ? "链接已复制到手机剪贴板，并已唤起浏览器。" : "请手动在浏览器打开上面的链接。"}\n等待授权中（最多 3 分钟）…`,
	);
	ctx.ui.notify(`${B.REGION_LABELS[region]}等待授权（最多 3 分钟）`, "info");
	const deadline = Date.now() + 175_000;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 3000));
		let poll: B.BridgeResponse;
		try {
			poll = await B.call("GET", `/admin/login/poll?id=${encodeURIComponent(loginId)}`, { timeoutMs: 20_000 });
		} catch {
			continue;
		}
		const data = poll.json;
		if (data?.done !== true) continue;
		if (data.error !== undefined) {
			ctx.ui.notify(`登录失败：${data.error}`, "error");
			return;
		}
		const name = data.account?.nickname ?? data.account?.uid ?? "未知账号";
		const synced = await syncProviders(region).catch((error) => String(error));
		pushText(`WorkBuddy ${B.REGION_LABELS[region]} · 登录成功`, `账号：${name}\n凭据域：${data.account?.domain ?? "未知域"}\n${synced}`);
		return;
	}
	ctx.ui.notify("登录超时，未收到授权结果。可重试 /wb login。", "warning");
}

async function command(args: string, ctx: any): Promise<void> {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	const sub = parts[0] ?? "status";

	if (sub === "status" || sub === "") {
		pushPanel(await buildPanel());
		return;
	}

	if (sub === "models" || sub === "accounts" || sub === "credits" || sub === "activity") {
		const region = parseRegionArg(parts[1]);
		const result = await tool(`wb_${sub}`).execute("cmd", { region, cached: false }, undefined, undefined, ctx);
		report(ctx, `WorkBuddy ${B.REGION_LABELS[region]} · ${sub}`, result);
		return;
	}

	if (sub === "checkin") {
		const region = parseRegionArg(parts[1]);
		const all = parts.includes("all");
		const result = await tool("wb_checkin").execute("cmd", { region, all }, undefined, undefined, ctx);
		report(ctx, `WorkBuddy ${B.REGION_LABELS[region]} · 领取`, result);
		return;
	}

	if (sub === "login") {
		await loginFlow(parseRegionArg(parts[1]), ctx);
		return;
	}

	if (sub === "sync") {
		const region = parts[1] !== undefined ? parseRegionArg(parts[1]) : undefined;
		ctx.ui.notify("正在拉取上游模型目录…", "info");
		pushText("WorkBuddy · 同步模型", await syncProviders(region).catch((error) => String(error)));
		return;
	}

	if (sub === "service") {
		const action = (parts[1] ?? "status").toLowerCase();
		if (action === "status") {
			const status = await B.serviceStatus();
			ctx.ui.notify(
				status.up
					? `接入服务运行中（PID ${status.probe.bridgePid}），守护进程${status.probe.watchdogUp ? `运行中（PID ${status.probe.watchdogPid}）` : "未运行"}。`
					: B.bridgeDownMessage(status.setup),
				status.up ? "info" : "error",
			);
			return;
		}
		if (action !== "start" && action !== "stop" && action !== "restart") {
			ctx.ui.notify("用法：/wb service status|start|stop|restart", "warning");
			return;
		}
		if (action !== "start") {
			const okToGo = await ctx.ui.confirm(
				action === "stop" ? "停止接入服务" : "重启接入服务",
				action === "stop" ? "面板与模型请求都会失效，直到重新启动。继续？" : "会中断正在处理的请求。继续？",
			);
			if (!okToGo) return;
		}
		const result = await B.serviceAction(action as "start" | "stop" | "restart");
		ctx.ui.notify(result.message, result.ok ? "info" : "error");
		return;
	}

	if (sub === "use" || sub === "rm") {
		const region = parseRegionArg(parts[1]);
		const id = parts[2] ?? "";
		if (id === "") {
			ctx.ui.notify(`用法：/wb ${sub} <cn|global> <账号 ID>`, "warning");
			return;
		}
		if (sub === "rm" && !(await ctx.ui.confirm("删除账号", `账号 ${id} 及保存的凭据一并删除，恢复需重新登录。继续？`))) {
			return;
		}
		const result = await tool(sub === "use" ? "wb_account_use" : "wb_account_remove").execute(
			"cmd",
			{ region, id },
			undefined,
			undefined,
			ctx,
		);
		report(ctx, `WorkBuddy ${B.REGION_LABELS[region]} · 账号`, result);
		return;
	}

	if (sub === "open") {
		const url = parts[1] ?? "https://github.com/gukangran2026-source/operit-connect-workbuddy";
		ctx.ui.notify((await openUrl(url)) ? `已打开 ${url}` : "打开失败：没有可处理该链接的应用", "info");
		return;
	}

	ctx.ui.notify(`未知子命令：${sub}。可用：${SUBCOMMANDS.join(" / ")}`, "warning");
}

/* ---------------------------------------------------------------- *
 * 扩展入口
 * ---------------------------------------------------------------- */

export default async function workbuddyExtension(pi: ExtensionAPI): Promise<void> {
	api = pi;

	/* 1) provider：models.json 里已经配置过就不动（那是权威来源）；否则用服务端
	     磁盘缓存先注册并写进 models.json，做到装完即用、下次启动仍在。 */
	const configured = new Set(PC.configuredProviders());
	const pending = B.REGIONS.filter((region) => !configured.has(`${PROVIDER_PREFIX}${region}`));
	if (pending.length > 0) await syncRegions(pending, { cached: true }).catch(() => undefined);

	/* 2) 面板渲染器：常驻会话，不进 LLM 上下文（对应原项目的 Compose 面板）。 */
	pi.registerEntryRenderer<PanelData>(PANEL_DATA, (entry, { expanded }, theme) => {
		const data = entry.data ?? { title: "WorkBuddy 面板", generatedAt: "", sections: [] };
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.bold(theme.fg("accent", data.title))}`, 0, 0));
		for (const section of data.sections ?? []) {
			if (section.title !== "" && section.title !== undefined) {
				box.addChild(new Text(theme.fg("muted", `— ${section.title} —`), 0, 0));
			}
			for (const line of section.lines ?? []) box.addChild(new Text(`  ${line}`, 0, 0));
		}
		if (expanded) box.addChild(new Text(theme.fg("dim", `生成于 ${new Date(data.generatedAt).toLocaleString()}`), 0, 0));
		return box;
	});

	/* 3) 15 个工具，名字与 Operit 版一一对应。 */
	tools = createTools({ syncProviders: (region) => syncProviders(region) });
	const snippets: Record<string, string> = {
		wb_status: "查看 WorkBuddy 接入服务与双区域登录状态",
		wb_models: "列出 WorkBuddy 可用模型（含上下文、倍率、活动）",
		wb_credits: "查询 WorkBuddy 账号剩余积分",
		wb_activity: "查询 WorkBuddy 限时活动与签到进度",
		wb_checkin: "领取 WorkBuddy 每日活动奖励",
		wb_login: "发起 WorkBuddy 账号登录",
		wb_chat: "直接调用 WorkBuddy 模型完成一次对话",
		wb_sync_config: "把 WorkBuddy 模型清单同步为 Pi provider",
		wb_service: "启动 / 停止 / 重启 WorkBuddy 接入服务",
	};
	const guidelines: Record<string, string> = {
		wb_status: "Use wb_status to check WorkBuddy bridge health and sign-in state before other wb_* tools.",
		wb_models: "Use wb_models to see which WorkBuddy models are usable before calling wb_chat.",
	};
	for (const tool of tools) {
		pi.registerTool({
			...tool,
			promptSnippet: snippets[tool.name],
			promptGuidelines: guidelines[tool.name] !== undefined ? [guidelines[tool.name]] : undefined,
		});
	}

	/* 4) 命令：/wb <子命令>，对应原面板上的按钮。 */
	pi.registerCommand("wb", {
		description: "WorkBuddy 面板与操作：status / models / accounts / credits / activity / login / checkin / service / sync / use / rm",
		getArgumentCompletions: (prefix: string) => {
			const items = SUBCOMMANDS.filter((item) => item.startsWith(prefix)).map((item) => ({ value: item, label: item }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			try {
				await command(args, ctx);
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		},
	});

	/* 5) 保活：每次真正向 provider 发请求前确认接入服务可用（原项目的 before_send_to_model 钩子）。 */
	pi.on("before_provider_request", async () => {
		await B.ensureBridgeUp().catch(() => false);
	});

	/* 6) 会话开始：服务没起就拉起；models.json 里还没写过的区域再补一次。 */
	pi.on("session_start", async () => {
		const up = await B.ensureBridgeUp().catch(() => false);
		if (!up) return;
		const configured = new Set(PC.configuredProviders());
		const pending = B.REGIONS.filter((region) => !configured.has(`${PROVIDER_PREFIX}${region}`));
		if (pending.length > 0) await syncRegions(pending, { cached: true }).catch(() => undefined);
	});
}
