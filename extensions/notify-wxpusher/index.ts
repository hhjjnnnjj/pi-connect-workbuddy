/**
 * notify-wxpusher —— 用 WxPusher 把 pi 的任务结果推到你手机/微信。
 *
 * 为什么换掉 ntfy：这台 OPPO(ColorOS) 上 ntfy App 根本建立不了长连接
 * （/proc/net/tcp6 里没有任何属于 uid 10019 的 443 连接），消息只在打开 App 时补拉。
 * WxPusher 走国内 HTTP 接口 + 微信/自有 App 接收，不依赖常驻连接。
 *
 * 配置：~/.pi/agent/wxpusher.json
 *   { "appToken": "AT_xxx", "uids": ["UID_xxx"], "enabled": true }
 *
 * 接口：POST https://wxpusher.zjiecode.com/api/send/message
 *   { appToken, content, summary, contentType: 1, uids: [...] }
 * 注意 code=1000 只是"处理成功"，要逐条看 data[].code：
 *   1000 投递成功 / 1001 该 UID 未订阅应用 / 其他见返回 msg。
 */
import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CONFIG = `${process.env.HOME ?? "/root"}/.pi/agent/wxpusher.json`;
const API = "https://wxpusher.zjiecode.com/api/send/message";

interface WxConfig {
	appToken: string;
	uids: string[];
	enabled?: boolean;
}

function config(): WxConfig | null {
	try {
		const parsed = JSON.parse(readFileSync(CONFIG, "utf8")) as WxConfig;
		if (typeof parsed?.appToken !== "string" || !parsed.appToken.startsWith("AT_")) return null;
		if (!Array.isArray(parsed.uids) || parsed.uids.length === 0) return null;
		return parsed;
	} catch {
		return null;
	}
}

export interface SendResult {
	ok: boolean;
	detail: string;
}

/** 发一条消息。逐条检查 data[].code，不把 code=1000 当成投递成功。 */
export async function sendWx(title: string, content: string): Promise<SendResult> {
	const cfg = config();
	if (cfg === null) return { ok: false, detail: `读不到 ${CONFIG}（需要 appToken 与 uids）` };
	if (cfg.enabled === false) return { ok: false, detail: "配置里 enabled=false" };
	try {
		const response = await fetch(API, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				appToken: cfg.appToken,
				content,
				summary: title,
				contentType: 1,
				uids: cfg.uids,
			}),
			signal: AbortSignal.timeout(20_000),
		});
		const payload = (await response.json()) as {
			code?: number;
			msg?: string;
			data?: Array<{ code?: number; status?: string; uid?: string }>;
		};
		if (payload.code !== 1000) return { ok: false, detail: `接口返回 ${payload.code}：${payload.msg ?? ""}` };
		const rows = payload.data ?? [];
		const failed = rows.filter((row) => row.code !== 1000);
		if (failed.length > 0) {
			return { ok: false, detail: failed.map((row) => `${row.uid}: ${row.status ?? row.code}`).join("；") };
		}
		return { ok: true, detail: `${rows.length} 条投递成功` };
	} catch (error) {
		return { ok: false, detail: `请求失败：${String(error).slice(0, 120)}` };
	}
}

/** 查这个应用有多少用户订阅了（用于确认"扫码关注"那步做没做） */
export async function subscriberCount(): Promise<number | null> {
	const cfg = config();
	if (cfg === null) return null;
	try {
		const response = await fetch(
			`https://wxpusher.zjiecode.com/api/fun/wxuser/v2?appToken=${encodeURIComponent(cfg.appToken)}&page=1&pageSize=5`,
			{ signal: AbortSignal.timeout(15_000) },
		);
		const payload = (await response.json()) as { data?: { total?: number } };
		return typeof payload.data?.total === "number" ? payload.data.total : null;
	} catch {
		return null;
	}
}

function summarize(messages: unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as { role?: string; content?: unknown };
		if (message?.role !== "assistant") continue;
		const parts = Array.isArray(message.content) ? message.content : [];
		const text = parts
			.filter((part) => (part as { type?: string })?.type === "text")
			.map((part) => String((part as { text?: string }).text ?? ""))
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		if (text !== "") return text.length > 300 ? `${text.slice(0, 297)}…` : text;
	}
	return "（本轮没有文本输出）";
}

export default function notifyWxpusher(pi: ExtensionAPI): void {
	pi.on("agent_end", async (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const cfg = config();
		if (cfg === null || cfg.enabled === false) return;
		const messages = (event as { messages?: unknown[] }).messages ?? [];
		const result = await sendWx("Pi 跑完了一轮", summarize(messages));
		if (!result.ok && ctx.hasUI) ctx.ui.notify(`WxPusher 推送失败：${result.detail}`, "warning");
	});

	pi.registerCommand("notify-wx", {
		description: "发一条 WxPusher 测试消息，并报告订阅人数与逐条投递结果",
		handler: async (args, ctx) => {
			const text = args.trim() || "这是一条来自 pi 的测试消息。";
			const total = await subscriberCount();
			const result = await sendWx("Pi 测试消息", text);
			ctx.ui.notify(
				`订阅人数 ${total ?? "未知"}｜${result.ok ? "✅" : "❌"} ${result.detail}`,
				result.ok ? "info" : "error",
			);
		},
	});
}
