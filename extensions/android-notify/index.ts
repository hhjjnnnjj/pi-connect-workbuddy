/**
 * android-notify —— 用设备桥的 Shizuku(uid=0) 直接发**系统通知**。
 *
 * 为什么不用 ntfy：实测这台机器上 ntfy App 根本没保持连接
 *   · DB 里 subscription.instant=0（轮询模式），改成 1 后 SubscriberService 起来了，
 *     但 netstat 里仍然没有任何到 ntfy.sh:443 的 ESTABLISHED 连接 →
 *     消息只在 App 打开时补拉，锁屏/后台一条都收不到。
 *   · ColorOS 系（Oplus）对第三方常驻连接管得严，Doze 白名单也救不了。
 *
 * 而 `cmd notification post` 走的是系统通知服务，不依赖任何外部服务器与 App 自身连接：
 *
 *   cmd notification post -S bigtext -t "标题" <tag> "正文"
 *
 * 于是：pi 跑完一轮 → 本扩展 → 设备桥 → shizuku → 系统通知。全程本机。
 */
import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BRIDGE_FILES = ["/root/.pi/agent/device-bridge.json", "/root/.pi/device-bridge.json"];
const TAG = "pi-agent";

interface DeviceBridge {
	port: number;
	token: string;
	endpoints: string[];
}

function bridge(): DeviceBridge | null {
	for (const file of BRIDGE_FILES) {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			if (parsed?.token && parsed?.port) {
				return {
					port: Number(parsed.port),
					token: String(parsed.token),
					endpoints: Array.isArray(parsed.endpoints) ? parsed.endpoints.map(String) : [],
				};
			}
		} catch {
			/* 找下一个 */
		}
	}
	return null;
}

/** shell 单引号转义：通知正文里常有引号、$、反引号 */
function shq(value: string): string {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** 发一条系统通知。返回是否成功投递到 shizuku。 */
export async function notifyPhone(title: string, message: string, tag = TAG): Promise<boolean> {
	const device = bridge();
	if (device === null) return false;
	if (device.endpoints.length > 0 && !device.endpoints.some((entry) => entry.includes("/app/shizuku/exec"))) return false;
	const command = `cmd notification post -S bigtext -t ${shq(title)} ${shq(tag)} ${shq(message)}`;
	try {
		const response = await fetch(`http://127.0.0.1:${device.port}/app/shizuku/exec`, {
			method: "POST",
			headers: { Authorization: `Bearer ${device.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ command }),
			signal: AbortSignal.timeout(15_000),
		});
		const payload = (await response.json()) as { ok?: boolean; exitCode?: number; stderr?: string };
		return payload.ok === true && (payload.exitCode === 0 || payload.exitCode === undefined);
	} catch {
		return false;
	}
}

/** 从最后一条助手消息里取一句可读的摘要 */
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
		if (text !== "") return text.length > 160 ? `${text.slice(0, 157)}…` : text;
	}
	return "（本轮没有文本输出）";
}

export default function androidNotify(pi: ExtensionAPI): void {
	/* 每次 agent 跑完一轮推一条；交互模式下才发，-p / json 模式不发 */
	pi.on("agent_end", async (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const messages = (event as { messages?: unknown[] }).messages ?? [];
		const ok = await notifyPhone("Pi 跑完了一轮", summarize(messages));
		if (!ok && ctx.hasUI) ctx.ui.notify("系统通知发送失败（设备桥不可用）", "warning");
	});

	/* 手动测试入口 */
	pi.registerCommand("notify-test", {
		description: "发一条系统通知到手机，验证设备桥与 shizuku 通路",
		handler: async (args, ctx) => {
			const text = args.trim() || "这是一条来自 pi 的测试通知。";
			const ok = await notifyPhone("Pi 通知测试", text, "pi-test");
			ctx.ui.notify(ok ? "已投递到手机通知栏" : "发送失败：设备桥或 shizuku 不可用", ok ? "info" : "error");
		},
	});
}
