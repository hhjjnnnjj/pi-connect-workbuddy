/**
 * wb_* 工具集 —— 与 operit-connect-workbuddy 的 15 个工具一一对应。
 *
 * 差异只有一处：wb_sync_config 在 Operit 里是把模型清单写进宿主模型配置，
 * 在 Pi 里改为重新注册 workbuddy 的 provider（等价能力，且不需要重启）。
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import * as B from "./bridge.ts";
import { copyToPhone, openUrl } from "./device.ts";

export interface ToolDeps {
	/** 登录成功 / 手动同步后，用最新模型目录重注册 provider，返回一句结果文案。 */
	syncProviders: (region: B.Region) => Promise<string>;
}

type TextBlock = { type: "text"; text: string };
type ToolResult = { content: TextBlock[]; details: any; isError?: boolean };

function ok(text: string, details: any = {}): ToolResult {
	return { content: [{ type: "text", text }], details: { ok: true, ...details } };
}

function bad(text: string, details: any = {}): ToolResult {
	return { content: [{ type: "text", text }], details: { ok: false, ...details }, isError: true };
}

/** 连接类失败换成环境自检文案；上游业务错误保留原前缀，避免掩盖真实原因。 */
async function describeFailure(prefix: string, error: unknown): Promise<string> {
	const text = String(error ?? "");
	if (text.includes(B.KEY_UNAVAILABLE)) return B.keyUnavailableMessage();
	if (B.isConnectionError(text)) return B.bridgeDownMessage(await B.readSetupDiagnosis());
	return `${prefix}：${text}`;
}

/** 积分与余额是浮点数，去掉二进制浮点误差留下的长尾。 */
function formatNumber(value: unknown): string {
	const numeric = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(numeric)) return String(value);
	const rounded = Math.round(numeric * 100) / 100;
	return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function errorMessageOf(json: any, status: number): string {
	if (json?.error?.message !== undefined) return String(json.error.message);
	if (typeof json?.error === "string") return json.error;
	if (typeof json?.message === "string") return json.message;
	return `HTTP ${status}`;
}

/** 会改写状态的操作先弹确认框；没有 UI（print / json 模式）时默认放行。 */
async function confirm(ctx: any, title: string, body: string): Promise<boolean> {
	if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") return true;
	try {
		return (await ctx.ui.confirm(title, body)) !== false;
	} catch {
		return true;
	}
}

const REGION = Type.Optional(Type.String({ description: "区域：cn 国内版，global 国际版，默认 cn" }));
const CACHED = Type.Optional(Type.Boolean({ description: "只读本地缓存，不请求上游" }));

export function createTools(deps: ToolDeps): any[] {
	async function wb_status(): Promise<ToolResult> {
		const status = await B.serviceStatus();
		if (!status.up) {
			return bad(B.bridgeDownMessage(status.setup), { online: false, setup: status.setup });
		}
		const regions = status.health?.regions ?? {};
		const keyOk = B.resolveApiKey(false) !== null;
		const lines: string[] = [];
		for (const region of B.REGIONS) {
			const info = regions[region] ?? {};
			if (info.signedIn === true) {
				const extra = typeof info.accountCount === "number" && info.accountCount > 1 ? `，共 ${info.accountCount} 个账号` : "";
				lines.push(
					`${B.REGION_LABELS[region]}：已登录，账号 ${info.account ?? "未知"}${extra}，凭据域 ${info.domain ?? "未知"}`,
				);
			} else {
				lines.push(`${B.REGION_LABELS[region]}：未登录`);
			}
		}
		const tail = keyOk
			? ""
			: `\nAPI Key：读不到，模型 provider 会退化为无凭据。请检查 ${B.serviceDir()}/config.json 或设置 WORKBUDDY_BRIDGE_KEY。`;
		return ok(`接入服务正常（${B.bridgeUrl()}）。\n${lines.join("\n")}${tail}`, {
			...status.health,
			keyAvailable: keyOk,
			probe: status.probe,
		});
	}

	async function wb_accounts(params: any): Promise<ToolResult> {
		const hasRegion = params?.region !== undefined && String(params.region).trim() !== "";
		const scope: B.Region[] = hasRegion ? [B.normalizeRegion(params.region)] : [...B.REGIONS];
		let response: B.BridgeResponse;
		try {
			response = await B.call("GET", "/admin/accounts", { timeoutMs: 20_000 });
		} catch (error) {
			return bad(await describeFailure("读取账号清单失败", error));
		}
		const data = response.json;
		if (!data || typeof data !== "object" || data.accounts === undefined) {
			return bad(`读取账号清单失败：${errorMessageOf(data, response.status)}`);
		}
		const lines: string[] = [];
		for (const region of scope) {
			const block = data.accounts[region] ?? { active: "", list: [] };
			const list = Array.isArray(block.list) ? block.list : [];
			if (list.length === 0) {
				lines.push(`${B.REGION_LABELS[region]}：未登录`);
				continue;
			}
			lines.push(`${B.REGION_LABELS[region]}：共 ${list.length} 个账号`);
			for (const item of list) {
				const name = item.nickname !== undefined && item.nickname !== null && item.nickname !== "" ? item.nickname : String(item.id);
				const mark = item.active === true ? "当前使用 " : "        ";
				const expiry = typeof item.expiresAt === "string" ? `，到期 ${item.expiresAt.slice(0, 10)}` : "";
				lines.push(`${mark}${name}${expiry}，账号 ID ${item.id}`);
			}
		}
		return ok(lines.join("\n"), data);
	}

	async function wb_account_use(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		const id = String(params?.id ?? "").trim();
		if (id === "") return bad("缺少参数：id");
		let response: B.BridgeResponse;
		try {
			response = await B.call("POST", "/admin/accounts/use", { body: { region, id }, timeoutMs: 30_000 });
		} catch (error) {
			return bad(await describeFailure("切换账号失败", error));
		}
		const data = response.json;
		if (!data || data.ok !== true) return bad(`切换账号失败：${errorMessageOf(data, response.status)}`);
		await deps.syncProviders(region).catch(() => "");
		const name =
			data.account?.nickname !== undefined && data.account?.nickname !== null && data.account?.nickname !== ""
				? data.account.nickname
				: id;
		return ok(`${B.REGION_LABELS[region]}已切换到账号 ${name}`, data);
	}

	async function wb_account_remove(params: any, ctx?: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		const id = String(params?.id ?? "").trim();
		if (id === "") return bad("缺少参数：id");
		if (!(await confirm(ctx, "删除账号", `账号 ${id} 及保存的凭据一并删除，恢复需重新登录。继续？`))) {
			return bad("已取消。");
		}
		let response: B.BridgeResponse;
		try {
			response = await B.call("POST", "/admin/accounts/remove", { body: { region, id }, timeoutMs: 30_000 });
		} catch (error) {
			return bad(await describeFailure("删除账号失败", error));
		}
		const data = response.json;
		if (!data || data.ok !== true) return bad(`删除账号失败：${errorMessageOf(data, response.status)}`);
		await deps.syncProviders(region).catch(() => "");
		const remaining = typeof data.remaining === "number" ? data.remaining : 0;
		return ok(
			`${B.REGION_LABELS[region]}已删除账号，${remaining === 0 ? "该区域已无账号" : `剩余 ${remaining} 个账号`}`,
			data,
		);
	}

	async function wb_login(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		let response: B.BridgeResponse;
		try {
			response = await B.call("POST", "/admin/login", { body: { region }, timeoutMs: 30_000 });
		} catch (error) {
			return bad(await describeFailure("发起登录失败", error));
		}
		if (!response.json || response.json.verificationUri === undefined) {
			return bad(`发起登录失败：${errorMessageOf(response.json, response.status)}`);
		}
		const copied = await copyToPhone(response.json.verificationUri);
		return ok(
			`${B.REGION_LABELS[region]}登录已发起，授权链接${copied ? "已写入手机剪贴板" : "如下"}：\n${response.json.verificationUri}\n` +
				`会话 ID ${response.json.loginId}，有效期 ${response.json.expiresIn} 秒。授权后调 wb_login_poll 查询结果。`,
			{ ...response.json, copiedToClipboard: copied },
		);
	}

	async function wb_login_poll(params: any): Promise<ToolResult> {
		const loginId = String(params?.login_id ?? "").trim();
		if (loginId === "") return bad("缺少参数：login_id");
		let response: B.BridgeResponse;
		try {
			response = await B.call("GET", `/admin/login/poll?id=${encodeURIComponent(loginId)}`, { timeoutMs: 30_000 });
		} catch (error) {
			return bad(await describeFailure("查询登录状态失败", error));
		}
		const data = response.json;
		if (data === undefined) return bad(`查询登录状态失败：HTTP ${response.status}`);
		if (data.done !== true) return ok("登录尚未完成，稍后再查", data);
		if (data.error !== undefined) return bad(`登录失败：${data.error}`, data);
		const account = data.account ?? {};
		const name = account.nickname !== undefined && account.nickname !== "" ? account.nickname : account.uid;
		/* 登录成功后立刻把模型清单注册进 provider，用户不必再手动同步一次。 */
		const synced = await deps.syncProviders(B.normalizeRegion(data.account?.region ?? params?.region)).catch((error) => String(error));
		return ok(
			`登录成功，账号 ${name ?? "未知"}，凭据域 ${account.domain ?? "未知"}。\n${synced}`,
			{ ...data, sync: synced },
		);
	}

	async function wb_models(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		const path = params?.cached === true
			? `/${region}/admin/catalog?cached=1`
			: params?.refresh === true
				? `/${region}/admin/catalog?refresh=1`
				: `/${region}/admin/catalog`;
		let response: B.BridgeResponse;
		try {
			response = await B.call("GET", path, { auth: true, timeoutMs: 60_000 });
		} catch (error) {
			return bad(await describeFailure("读取模型目录失败", error));
		}
		if (!response.json || Array.isArray(response.json.models) !== true) {
			return bad(`读取模型目录失败：${errorMessageOf(response.json, response.status)}`);
		}
		const models = response.json.models as any[];
		if (models.length === 0) {
			return ok(
				params?.cached === true
					? `${B.REGION_LABELS[region]}暂无模型缓存（未登录或还没成功拉过），用 wb_models(refresh) 拉一次。`
					: `${B.REGION_LABELS[region]}没有可用模型`,
				response.json,
			);
		}
		const lines = models.map((model) => {
			const context = model.contextWindow === undefined ? "未知" : model.contextWindow;
			const credits = model.credits === undefined || model.credits === null ? "" : `  倍率 ${model.credits}`;
			const promo = model.promotion === undefined || model.promotion === null ? "" : `  ${model.promotion.label}`;
			const tier = model.restricted === true ? "（账号等级不够）" : "";
			return `${model.id}${tier}  上下文 ${context}${credits}${promo}`;
		});
		return ok(`${B.REGION_LABELS[region]}可用模型 ${models.length} 个：\n${lines.join("\n")}`, response.json);
	}

	async function wb_chat(params: any): Promise<ToolResult> {
		const prompt = String(params?.prompt ?? "").trim();
		if (prompt === "") return bad("缺少参数：prompt");
		const region = B.normalizeRegion(params?.region);
		const body: any = { messages: [{ role: "user", content: prompt }], stream: false };
		const model = String(params?.model ?? "").trim();
		if (model !== "") body.model = model;
		let response: B.BridgeResponse;
		try {
			response = await B.call("POST", `/${region}/v1/chat/completions`, { auth: true, body, timeoutMs: 180_000 });
		} catch (error) {
			return bad(await describeFailure("调用模型失败", error));
		}
		if (!response.json || Array.isArray(response.json.choices) !== true) {
			return bad(`调用模型失败：${errorMessageOf(response.json, response.status)}`);
		}
		const content = String(response.json.choices[0]?.message?.content ?? "");
		if (content === "") return bad("调用模型失败：上游返回空内容");
		return ok(content, response.json);
	}

	async function wb_credits(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		const path = params?.cached === true ? `/${region}/admin/credits?cached=1` : `/${region}/admin/credits`;
		let response: B.BridgeResponse;
		try {
			response = await B.call("GET", path, { auth: true, timeoutMs: 30_000 });
		} catch (error) {
			return bad(await describeFailure("查询积分失败", error));
		}
		const data = response.json;
		if (!data || typeof data.total !== "number") {
			/* cached=1 且没缓存时服务端返回 total:null，不是错误，只是还没查过。 */
			if (params?.cached === true && response.status === 200) {
				return ok(`${B.REGION_LABELS[region]}暂无积分缓存（未登录或还没成功查询过）。`, data);
			}
			return bad(`查询积分失败：${errorMessageOf(data, response.status)}`);
		}
		const packages = Array.isArray(data.packages) ? data.packages : [];
		const lines = packages.map((item: any) => {
			const expiry = typeof item.expiresAt === "string" ? `，到期 ${item.expiresAt.slice(0, 10)}` : "";
			return `${item.packageName}：剩余 ${formatNumber(item.remain)}${expiry}`;
		});
		const head = `${B.REGION_LABELS[region]}账号 ${data.account ?? ""} 剩余积分合计 ${formatNumber(data.total)}`;
		return ok(lines.length > 0 ? `${head}\n${lines.join("\n")}` : head, data);
	}

	async function wb_activity(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		const path = params?.cached === true ? `/${region}/admin/activity?cached=1` : `/${region}/admin/activity`;
		let response: B.BridgeResponse;
		try {
			response = await B.call("GET", path, { auth: true, timeoutMs: 30_000 });
		} catch (error) {
			return bad(await describeFailure("查询活动失败", error));
		}
		const data = response.json;
		if (!data || typeof data !== "object") return bad(`查询活动失败：HTTP ${response.status}`);
		if (typeof data.error === "string" && data.error !== "") return bad(`查询活动失败：${data.error}`, data);
		if (data.active !== true) return ok(`${B.REGION_LABELS[region]}当前没有进行中的限时活动`, data);
		const season = typeof data.season === "number" && data.season > 0 ? `（第 ${data.season} 季）` : "";
		const lines = [
			`活动：${data.name}${season}`,
			`时间：${data.startTime} ~ ${data.endTime}${typeof data.daysLeft === "number" ? `，剩余 ${data.daysLeft} 天` : ""}`,
			`今日：${data.todayCheckedIn === true ? "已签到" : "未签到"}，连签 ${data.streakDays} 天`,
		];
		if (typeof data.intro === "string" && data.intro !== "") lines.push(`介绍：${data.intro}`);
		if (typeof data.rules === "string" && data.rules !== "") lines.push(`规则：${data.rules}`);
		const rewards = Array.isArray(data.rewards) ? data.rewards : [];
		if (rewards.length > 0) {
			lines.push("奖励：");
			for (const item of rewards) {
				const note = typeof item.note === "string" && item.note !== "" ? `（${item.note}）` : "";
				lines.push(`  · ${item.label}：${item.value}${note}`);
			}
		}
		if (data.actionButton?.action !== undefined) lines.push(`领取入口：${data.actionButton.action}（${data.claimMode ?? "link"}）`);
		return ok(lines.join("\n"), data);
	}

	async function wb_checkin(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		if (params?.all === true) return await checkinAllAccounts(region);
		let response: B.BridgeResponse;
		try {
			response = await B.call("POST", `/${region}/admin/checkin`, { auth: true, body: {}, timeoutMs: 60_000 });
		} catch (error) {
			return bad(await describeFailure("领取失败", error));
		}
		const data = response.json;
		if (!data || typeof data !== "object") return bad(`领取失败：HTTP ${response.status}`);
		if (data.ok !== true) return bad(`领取失败：${data.message ?? "上游未返回原因"}`, data);
		if (data.alreadyClaimed === true) return ok(`${B.REGION_LABELS[region]}：${data.message ?? "今日已领取"}`, data);
		const credit = typeof data.credit === "number" && data.credit > 0 ? `，获得 ${data.credit} 积分` : "";
		const streak = typeof data.streakDays === "number" && data.streakDays > 0 ? `，连签 ${data.streakDays} 天` : "";
		return ok(`${B.REGION_LABELS[region]}：领取成功${credit}${streak}`, data);
	}

	async function checkinAllAccounts(region: B.Region): Promise<ToolResult> {
		let response: B.BridgeResponse;
		try {
			response = await B.call("POST", "/admin/checkin/all", { body: { region }, timeoutMs: 180_000 });
		} catch (error) {
			return bad(await describeFailure("批量领取失败", error));
		}
		const data = response.json;
		if (!data || Array.isArray(data.results) !== true) return bad(`批量领取失败：HTTP ${response.status}`);
		const results = data.results as any[];
		if (results.length === 0) return bad(`${B.REGION_LABELS[region]}没有已登录账号，无法批量领取`, data);
		const lines = results.map((item) => {
			const name = item.nickname !== undefined && item.nickname !== null && item.nickname !== "" ? item.nickname : String(item.id);
			if (item.ok !== true) return `${name}：领取失败，${item.message ?? "上游未返回原因"}`;
			if (item.alreadyClaimed === true) return `${name}：${item.message ?? "今日已领取"}`;
			const credit = typeof item.credit === "number" && item.credit > 0 ? `，获得 ${item.credit} 积分` : "";
			const streak = typeof item.streakDays === "number" && item.streakDays > 0 ? `，连签 ${item.streakDays} 天` : "";
			return `${name}：领取成功${credit}${streak}`;
		});
		const failed = results.filter((item) => item.ok !== true).length;
		const head =
			failed === 0
				? `${B.REGION_LABELS[region]}批量领取完成，共 ${results.length} 个账号`
				: `${B.REGION_LABELS[region]}批量领取完成，成功 ${results.length - failed} 个，失败 ${failed} 个`;
		return failed === 0 ? ok(`${head}\n${lines.join("\n")}`, data) : bad(`${head}\n${lines.join("\n")}`, data);
	}

	async function wb_service(params: any, ctx?: any): Promise<ToolResult> {
		const action = String(params?.action ?? "").trim().toLowerCase();
		if (action === "status") {
			const status = await B.serviceStatus();
			if (!status.up) {
				return bad(B.bridgeDownMessage(status.setup), { online: false, setup: status.setup, probe: status.probe });
			}
			return ok(
				`接入服务运行中（PID ${status.probe.bridgePid}），健康检查正常。` +
					`守护进程${status.probe.watchdogUp ? `运行中（PID ${status.probe.watchdogPid}）` : "未运行"}。`,
				{ ...status.health, probe: status.probe },
			);
		}
		if (action !== "start" && action !== "stop" && action !== "restart") {
			return bad("action 必须是 status、start、stop 或 restart");
		}
		if (action === "stop" || action === "restart") {
			/* 停机/重启会中断正在跑的请求，先确认。 */
			const title = action === "stop" ? "停止接入服务" : "重启接入服务";
			const body =
				action === "stop"
					? "面板读不到账号与模型，模型请求将失败，直到重新启动。继续？"
					: "会中断正在处理的请求，完成后自动刷新状态。继续？";
			if (!(await confirm(ctx, title, body))) return bad("已取消。");
		}
		const result = await B.serviceAction(action as "start" | "stop" | "restart");
		return result.ok ? ok(result.message, result.data) : bad(result.message, result.data);
	}

	async function wb_copy(params: any): Promise<ToolResult> {
		const text = String(params?.text ?? "");
		if (text.trim() === "") return bad("缺少参数：text");
		if (!(await copyToPhone(text))) return bad("复制失败：手机剪贴板不可用");
		return ok(`已写入手机剪贴板（${text.length} 字符）。`);
	}

	async function wb_open(params: any): Promise<ToolResult> {
		const url = String(params?.url ?? "").trim();
		if (url === "") return bad("缺少参数：url");
		/* 应用深链（workbuddy://）浏览器打不开，先写剪贴板兜底再尝试拉起。 */
		const copied = await copyToPhone(url);
		if (!(await openUrl(url))) {
			return bad(`打开失败：没有可处理该链接的应用。链接${copied ? "已复制到剪贴板" : "如下"}：${url}`);
		}
		return ok(`已打开：${url}${copied ? "（同时已写入剪贴板）" : ""}`);
	}

	async function wb_sync_config(params: any): Promise<ToolResult> {
		const region = B.normalizeRegion(params?.region);
		try {
			const message = await deps.syncProviders(region);
			return ok(message, { region });
		} catch (error) {
			return bad(await describeFailure("同步模型配置失败", error));
		}
	}

	return [
		{
			name: "wb_status",
			label: "WorkBuddy 状态",
			description: "查看 WorkBuddy 接入服务运行状态，以及国内版与国际版的登录情况。",
			parameters: Type.Object({}),
			execute: async () => wb_status(),
		},
		{
			name: "wb_accounts",
			label: "WorkBuddy 账号",
			description: "列出国内版与国际版已保存的账号，标明当前使用中的账号。不返回任何令牌。",
			parameters: Type.Object({ region: REGION }),
			execute: async (_id: string, params: any) => wb_accounts(params),
		},
		{
			name: "wb_account_use",
			label: "WorkBuddy 切换账号",
			description: "把指定区域的当前账号切换为另一个已保存账号，切换即时生效。",
			parameters: Type.Object({ region: REGION, id: Type.String({ description: "账号 ID，取值来自 wb_accounts" }) }),
			execute: async (_id: string, params: any) => wb_account_use(params),
		},
		{
			name: "wb_account_remove",
			label: "WorkBuddy 删除账号",
			description: "删除指定区域的一个已保存账号。删除当前账号时自动切换到剩余账号。",
			parameters: Type.Object({ region: REGION, id: Type.String({ description: "账号 ID，取值来自 wb_accounts" }) }),
			execute: async (_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) => wb_account_remove(params, ctx),
		},
		{
			name: "wb_login",
			label: "WorkBuddy 登录",
			description: "发起指定区域的账号登录，返回授权链接（自动写入手机剪贴板）。",
			parameters: Type.Object({ region: REGION }),
			execute: async (_id: string, params: any) => wb_login(params),
		},
		{
			name: "wb_login_poll",
			label: "WorkBuddy 登录轮询",
			description: "查询登录会话是否完成。完成后凭据自动保存，并重新注册模型 provider。",
			parameters: Type.Object({ login_id: Type.String({ description: "登录会话 ID，来自 wb_login" }) }),
			execute: async (_id: string, params: any) => wb_login_poll(params),
		},
		{
			name: "wb_models",
			label: "WorkBuddy 模型清单",
			description: "列出指定区域账号可用的模型清单，含上下文窗口、倍率与活动状态。",
			parameters: Type.Object({
				region: REGION,
				refresh: Type.Optional(Type.Boolean({ description: "强制重新拉取上游模型目录" })),
				cached: CACHED,
			}),
			execute: async (_id: string, params: any) => wb_models(params),
		},
		{
			name: "wb_chat",
			label: "WorkBuddy 对话",
			description: "直接调用指定区域的 WorkBuddy 模型完成一次对话（不经过当前会话模型）。",
			parameters: Type.Object({
				prompt: Type.String({ description: "提问内容" }),
				model: Type.Optional(Type.String({ description: "模型 ID，留空由上游决定" })),
				region: REGION,
			}),
			execute: async (_id: string, params: any) => wb_chat(params),
		},
		{
			name: "wb_credits",
			label: "WorkBuddy 积分",
			description: "查询指定区域账号的剩余积分。只读，不消耗积分。",
			parameters: Type.Object({ region: REGION, cached: CACHED }),
			execute: async (_id: string, params: any) => wb_credits(params),
		},
		{
			name: "wb_activity",
			label: "WorkBuddy 限时活动",
			description: "查询指定区域的限时活动：名称、赛季、起止时间、剩余天数、介绍、规则与奖励明细。只读。",
			parameters: Type.Object({ region: REGION, cached: CACHED }),
			execute: async (_id: string, params: any) => wb_activity(params),
		},
		{
			name: "wb_checkin",
			label: "WorkBuddy 领取奖励",
			description: "手动领取指定区域的每日活动奖励。已领取会如实返回，不算失败。",
			parameters: Type.Object({
				region: REGION,
				all: Type.Optional(Type.Boolean({ description: "为指定区域的全部账号依次领取" })),
			}),
			execute: async (_id: string, params: any) => wb_checkin(params),
		},
		{
			name: "wb_service",
			label: "WorkBuddy 服务管理",
			description: "查看、启动、停止或重启本机接入服务与守护进程。",
			parameters: Type.Object({
				action: StringEnum(["status", "start", "stop", "restart"] as const, { description: "操作" }),
			}),
			execute: async (_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) => wb_service(params, ctx),
		},
		{
			name: "wb_copy",
			label: "WorkBuddy 复制",
			description: "把文本写入手机剪贴板。",
			parameters: Type.Object({ text: Type.String({ description: "要复制的文本" }) }),
			execute: async (_id: string, params: any) => wb_copy(params),
		},
		{
			name: "wb_open",
			label: "WorkBuddy 打开链接",
			description: "用手机系统浏览器打开一个网址（深链交给对应客户端）。",
			parameters: Type.Object({ url: Type.String({ description: "要打开的网址" }) }),
			execute: async (_id: string, params: any) => wb_open(params),
		},
		{
			name: "wb_sync_config",
			label: "WorkBuddy 同步模型",
			description: "把指定区域的最新模型清单重新注册为 Pi 的 workbuddy provider，免手动配置。",
			parameters: Type.Object({ region: REGION }),
			execute: async (_id: string, params: any) => wb_sync_config(params),
		},
	];
}
