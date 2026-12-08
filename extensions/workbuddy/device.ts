/**
 * 手机侧动作：剪贴板与打开链接。
 *
 * 原项目直接调 Android Java（ActivityThread / ClipData / Intent），因为 Operit
 * 的 QuickJS 跑在 App 进程里。Pi 跑在容器的 Linux 里，拿不到 App 的 Java 运行时，
 * 所以改走本机的 pi-android 设备桥。
 *
 * 坑：设备桥换代后端点会变。v2 有 `/app/open`、`/app/clipboard`；
 * v3（pi-android-media-bridge）把它们换成 `/app/browser/open` 与 `/app/shizuku/*`。
 * 所以这里不写死端点，而是读 device-bridge.json 里的 endpoints 决定用哪个，
 * 最后一定落到 shizuku（uid=0）的 `am start`，那条最可靠。
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const BRIDGE_FILES = ["/root/.pi/agent/device-bridge.json", "/root/.pi/device-bridge.json"];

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
			/* 继续找下一个 */
		}
	}
	return null;
}

/** 桥里是否有这个端点（端点是 "POST /app/open" 这种带方法的字符串） */
function hasEndpoint(b: DeviceBridge, path: string): boolean {
	return b.endpoints.some((entry) => entry.includes(path));
}

async function post(path: string, payload: unknown, timeoutMs = 8000): Promise<any | null> {
	const b = bridge();
	if (b === null) return null;
	if (b.endpoints.length > 0 && !hasEndpoint(b, path)) return null;
	try {
		const response = await fetch(`http://127.0.0.1:${b.port}${path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${b.token}`, "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = await response.text();
		try {
			return JSON.parse(text);
		} catch {
			return { ok: response.status === 200, raw: text };
		}
	} catch {
		return null;
	}
}

/** 走 shizuku 的设备 Shell（uid=0）跑一条命令，返回 stdout。 */
async function shizuku(command: string, timeoutMs = 20_000): Promise<string | null> {
	const result = await post("/app/shizuku/exec", { command }, timeoutMs);
	if (result?.ok !== true) return null;
	if (typeof result.exitCode === "number" && result.exitCode !== 0) return null;
	return String(result.stdout ?? "");
}

/** shell 里安全引用一段文本 */
function q(value: string): string {
	return `"${value.replace(/[\\"$`]/g, (m) => `\\${m}`)}"`;
}

function tryCommand(command: string, args: string[]): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(command, args, { timeout: 8000 }, (error) => resolve(!error));
	});
}

/** 把文本写进手机剪贴板。所有路径都不可用时返回 false，不抛异常。 */
export async function copyToPhone(text: string): Promise<boolean> {
	/* v2 桥的专用端点 */
	const direct = await post("/app/clipboard", { text });
	if (direct?.ok === true) return true;
	/* termux-api（装了才有） */
	if (await tryCommand("termux-clipboard-set", [text])) return true;
	return false;
}

/**
 * 用手机浏览器打开链接。
 * 依次尝试：v2 的 /app/open → v3 的 /app/browser/open → shizuku 里 am start。
 * 深链（workbuddy://）同样适用，交给系统找对应客户端。
 */
export async function openUrl(url: string): Promise<boolean> {
	const legacy = await post("/app/open", { url });
	if (legacy?.ok === true) return true;

	const browser = await post("/app/browser/open", { url }, 15_000);
	if (browser?.ok === true) return true;

	/* 最可靠的一条：uid=0 的 am start，显式 --user 0 免得落到别的用户空间 */
	const out = await shizuku(`am start --user 0 -a android.intent.action.VIEW -d ${q(url)}`);
	if (out !== null && /Starting:|Warning: Activity not started/i.test(out)) return true;

	if (url.startsWith("http://") || url.startsWith("https://")) {
		if (await tryCommand("termux-open-url", [url])) return true;
		if (await tryCommand("xdg-open", [url])) return true;
	}
	return false;
}

/** 查设备上能处理某个链接的应用，用于排障（返回 am start 的输出或 null）。 */
export async function resolveViewer(url: string): Promise<string | null> {
	return shizuku(`cmd package query-activities -a android.intent.action.VIEW -d ${q(url)} --brief`);
}
