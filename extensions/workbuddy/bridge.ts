/**
 * WorkBuddy 接入服务（bridge）客户端与进程管理。
 *
 * 移植自 operit-connect-workbuddy 的 toolpkg（connect_workbuddy.js）：
 *   Tools.Net.http         → fetch（Node 内置）
 *   Tools.System.terminal  → bash -c（Pi 与 bridge 跑在同一个容器里，不需要终端会话）
 * 服务侧 server.mjs 原样沿用，一行未改（见 ../bridge/）。
 *
 * 进程管理规则照抄原项目，因为它们是被市场审核和真实误杀事故换来的：
 *   1) 每个服务只用自己 pidfile 里的 PID；
 *   2) 发信号前做归属校验：PID 存在 + cmdline 含本服务目录下的绝对路径；
 *   3) 校验不通过只清 pidfile，不发任何信号；
 *   4) 绝不用 pkill / pgrep 按进程名批量匹配。
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

export const REGIONS = ["cn", "global"] as const;
export type Region = "cn" | "global";
export const REGION_LABELS: Record<Region, string> = { cn: "国内版", global: "国际版" };

export const DEFAULT_URL = "http://127.0.0.1:8787";
export const DEFAULT_DIR = "/root/workbuddy-bridge";
const BRIDGE_PID_FILE_NAME = "bridge.pid";
const WATCHDOG_PID_FILE_NAME = "watchdog.pid";

/** 读不到 API Key 时的固定标记，用文案本身当标识，避免额外状态位。 */
export const KEY_UNAVAILABLE = "__WORKBUDDY_KEY_UNAVAILABLE__";

export function normalizeRegion(value: unknown): Region {
	return String(value ?? "").trim().toLowerCase() === "global" ? "global" : "cn";
}

export function serviceDir(): string {
	const raw = process.env.WORKBUDDY_BRIDGE_DIR?.trim();
	return (raw && raw !== "" ? raw : DEFAULT_DIR).replace(/\/+$/, "");
}

/* ---------------------------------------------------------------- *
 * 配置与凭据
 * ---------------------------------------------------------------- */

let configCache: { at: number; value: Record<string, any> | null } = { at: 0, value: null };

/** 读 bridge 的 config.json。文件不存在 / JSON 坏了都返回 null，不抛异常。 */
export function serverConfig(force = false): Record<string, any> | null {
	const now = Date.now();
	if (!force && configCache.value !== null && now - configCache.at < 5000) return configCache.value;
	let value: Record<string, any> | null = null;
	try {
		const parsed = JSON.parse(readFileSync(`${serviceDir()}/config.json`, "utf8"));
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
	} catch {
		value = null;
	}
	configCache = { at: now, value };
	return value;
}

/** 服务地址：环境变量优先，其次 config.json 的 port，最后默认 8787。 */
export function bridgeUrl(): string {
	const env = process.env.WORKBUDDY_BRIDGE_URL?.trim();
	if (env && env !== "") return env.replace(/\/+$/, "");
	const port = serverConfig()?.port;
	if (typeof port === "number" && Number.isFinite(port) && port > 0) return `http://127.0.0.1:${port}`;
	return DEFAULT_URL;
}

let cachedKey: string | null | undefined;

/**
 * 解析接入服务 API Key。优先级：
 *   1) 环境变量 WORKBUDDY_BRIDGE_KEY
 *   2) 服务端 config.json 中的 apiKey
 * 读不到返回 null（区别于「读到空值」）。只缓存成功读到的值，失败下次重试。
 */
export function resolveApiKey(force = false): string | null {
	const env = process.env.WORKBUDDY_BRIDGE_KEY?.trim();
	if (env && env !== "") return env;
	if (!force && cachedKey !== undefined) return cachedKey;
	const cfg = serverConfig(force);
	const raw = cfg?.apiKey;
	const key = typeof raw === "string" && /^[A-Za-z0-9_.~+/=:-]{8,256}$/.test(raw) ? raw : null;
	if (key !== null) cachedKey = key;
	return key;
}

export function keyUnavailableMessage(): string {
	return (
		`读不到接入服务的 API Key。请确认 ${serviceDir()}/config.json 可读，` +
		`或设置环境变量 WORKBUDDY_BRIDGE_KEY 后重试。`
	);
}

/* ---------------------------------------------------------------- *
 * HTTP
 * ---------------------------------------------------------------- */

export interface BridgeResponse {
	status: number;
	text: string;
	json: any;
}

export interface CallOptions {
	body?: unknown;
	auth?: boolean;
	timeoutMs?: number;
}

async function send(method: string, path: string, auth: boolean, body: unknown, timeoutMs: number): Promise<BridgeResponse> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (auth) {
		const key = resolveApiKey(false);
		/* 读不到 key 时不要发一个必然 401 的请求，直接把原因说清楚。 */
		if (key === null) throw new Error(KEY_UNAVAILABLE);
		headers.Authorization = `Bearer ${key}`;
	}
	const response = await fetch(`${bridgeUrl()}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const text = await response.text();
	let json: any;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { status: response.status, text, json };
}

/** 调 bridge 的一个端点。auth=true 时自动带 Bearer，401 会强制重读 config.json 再试一次。 */
export async function call(method: string, path: string, options: CallOptions = {}): Promise<BridgeResponse> {
	const auth = options.auth === true;
	const body = options.body;
	const timeoutMs = options.timeoutMs ?? 60_000;
	let response = await send(method, path, auth, body, timeoutMs);
	/* 服务端 key 变更后自愈：401 时强制重读一次 config.json 再试。 */
	if (auth && response.status === 401) {
		const retried = resolveApiKey(true);
		if (retried !== null) response = await send(method, path, true, body, timeoutMs);
	}
	return response;
}

export function isConnectionError(error: unknown): boolean {
	return /connect|ECONNREFUSED|ETIMEDOUT|timed out|fetch failed|aborted/i.test(String(error));
}

/* ---------------------------------------------------------------- *
 * shell
 * ---------------------------------------------------------------- */

export function runShell(command: string, timeoutMs = 45_000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"bash",
			["-c", command],
			{ timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, cwd: serviceDir() },
			(error, stdout, stderr) => {
				if (error && (error as any).killed) {
					reject(new Error(`命令超时（${timeoutMs}ms）：${command.slice(0, 120)}`));
					return;
				}
				resolve(String(stdout ?? "") + (stderr ? `\n${stderr}` : ""));
			},
		);
	});
}

/** 单引号安全转义：路径含空格或引号时不会被 shell 拆开。 */
export function shq(value: unknown): string {
	return "'" + String(value ?? "").replace(/'/g, "'\\''") + "'";
}

/* ---------------------------------------------------------------- *
 * 环境自检（目录 / server.mjs / node / config.json）
 * ---------------------------------------------------------------- */

export interface SetupDiagnosis {
	dir: string;
	dirExists: boolean;
	serverMjs: boolean;
	node: boolean;
	nodeVersion: string;
	config: boolean;
}

let setupCache: { at: number; value: SetupDiagnosis | undefined } = { at: 0, value: undefined };

function diagnoseSetupCommand(): string {
	const dir = serviceDir();
	return [
		`if [ -d ${shq(dir)} ]; then echo DIR=1; else echo DIR=0; fi`,
		`if [ -f ${shq(`${dir}/server.mjs`)} ]; then echo SERVER_MJS=1; else echo SERVER_MJS=0; fi`,
		`if command -v node >/dev/null 2>&1; then echo NODE=1; echo "NODE_VERSION=$(node -v 2>/dev/null)"; else echo NODE=0; echo NODE_VERSION=; fi`,
		`if [ -f ${shq(`${dir}/config.json`)} ]; then echo CONFIG=1; else echo CONFIG=0; fi`,
	].join("; ");
}

function parseSetup(output: string): SetupDiagnosis | undefined {
	if (output.indexOf("SERVER_MJS=") < 0) return undefined;
	const pick = (key: string): string => {
		const matched = new RegExp(`${key}=(\\S*)`).exec(output);
		return matched === null ? "" : matched[1];
	};
	return {
		dir: serviceDir(),
		dirExists: pick("DIR") === "1",
		serverMjs: pick("SERVER_MJS") === "1",
		node: pick("NODE") === "1",
		nodeVersion: pick("NODE_VERSION"),
		config: pick("CONFIG") === "1",
	};
}

export async function readSetupDiagnosis(): Promise<SetupDiagnosis | undefined> {
	const now = Date.now();
	if (setupCache.value !== undefined && now - setupCache.at < 60_000) return setupCache.value;
	let value: SetupDiagnosis | undefined;
	try {
		value = parseSetup(await runShell(diagnoseSetupCommand(), 15_000));
	} catch {
		value = undefined;
	}
	setupCache = { at: now, value };
	return value;
}

/** 把连接失败翻译成能照着做的一句话。三级判断：没目录 → 没文件 → 没 Node。 */
export function bridgeDownMessage(setup: SetupDiagnosis | undefined): string {
	if (setup === undefined) {
		return "接入服务未运行：无法读取服务目录，shell 不可用或服务目录未配置。运行 `bash install.sh` 完成部署。";
	}
	if (setup.dirExists !== true) return `接入服务尚未部署：服务目录 ${setup.dir} 不存在。运行 \`bash install.sh\`。`;
	if (setup.serverMjs !== true) return `接入服务尚未部署：${setup.dir} 下缺少 server.mjs。运行 \`bash install.sh\`。`;
	if (setup.node !== true) {
		return `接入服务无法启动：${setup.dir} 下已有服务文件，但本机未找到 Node.js。安装 Node.js 后执行 node ${setup.dir}/server.mjs。`;
	}
	return `接入服务未启动：服务文件与 Node.js 均已就绪。执行 wb_service(start)，或 node ${setup.dir}/server.mjs。`;
}

/* ---------------------------------------------------------------- *
 * 服务进程管理
 * ---------------------------------------------------------------- */

export interface ServiceProbe {
	bridgeUp: boolean;
	bridgePid: number;
	watchdogUp: boolean;
	watchdogPid: number;
}

function parseServiceProbe(output: string): ServiceProbe {
	const bridge = /BRIDGE_UP\s+(\d+)/.exec(output);
	const watchdog = /WATCHDOG_UP\s+(\d+)/.exec(output);
	return {
		bridgeUp: bridge !== null,
		bridgePid: bridge === null ? 0 : Number(bridge[1]),
		watchdogUp: watchdog !== null,
		watchdogPid: watchdog === null ? 0 : Number(watchdog[1]),
	};
}

/** 探活：只认 pidfile + cmdline 里本目录的绝对路径，不按进程名扫。 */
function probeCommand(): string {
	const dir = serviceDir();
	return [
		`bp=$(cat ${shq(`${dir}/${BRIDGE_PID_FILE_NAME}`)} 2>/dev/null)`,
		`if [ -n "$bp" ] && tr '\\0' ' ' < /proc/$bp/cmdline 2>/dev/null | grep -qF ${shq(`${dir}/server.mjs`)}; then echo "BRIDGE_UP $bp"; else echo BRIDGE_DOWN; fi`,
		`wp=$(cat ${shq(`${dir}/${WATCHDOG_PID_FILE_NAME}`)} 2>/dev/null)`,
		`if [ -n "$wp" ] && tr '\\0' ' ' < /proc/$wp/cmdline 2>/dev/null | grep -qF ${shq(`${dir}/watchdog.sh`)}; then echo "WATCHDOG_UP $wp"; else echo WATCHDOG_DOWN; fi`,
	].join("; ");
}

/** 定向终止单个服务：pidfile → 归属校验 → TERM，超时再 KILL。校验不过只清 pidfile。 */
function stopCommandFor(pidFileName: string, scriptFileName: string): string {
	const dir = serviceDir();
	const pidFile = shq(`${dir}/${pidFileName}`);
	const scriptPath = shq(`${dir}/${scriptFileName}`);
	return [
		`sp=$(cat ${pidFile} 2>/dev/null)`,
		`if [ -z "$sp" ]; then echo SKIP_NO_PID; elif tr '\\0' ' ' < /proc/$sp/cmdline 2>/dev/null | grep -qF ${scriptPath}; then kill -TERM $sp 2>/dev/null; n=0; while [ $n -lt 20 ] && kill -0 $sp 2>/dev/null; do sleep 0.2; n=$((n+1)); done; kill -0 $sp 2>/dev/null && kill -KILL $sp 2>/dev/null; echo "KILLED $sp"; else echo "SKIP_NOT_OURS $sp"; fi`,
		`rm -f ${pidFile}`,
	].join("; ");
}

/** 启动接入服务：已在运行则复用；否则绝对路径启动，PID 由服务自己写入 bridge.pid。 */
function startBridgeCommand(): string {
	const dir = serviceDir();
	const serverPath = shq(`${dir}/server.mjs`);
	const pidFile = shq(`${dir}/${BRIDGE_PID_FILE_NAME}`);
	return `pb=$(cat ${pidFile} 2>/dev/null); if [ -n "$pb" ] && tr '\\0' ' ' < /proc/$pb/cmdline 2>/dev/null | grep -qF ${serverPath}; then echo "BRIDGE_PID=$pb"; else cd ${shq(dir)} && nohup node ${serverPath} >> ${shq(`${dir}/bridge.log`)} 2>&1 & sleep 3; echo "BRIDGE_PID=$(cat ${pidFile} 2>/dev/null)"; fi`;
}

/** 启动守护：已在运行则复用；watchdog.sh 自己写 watchdog.pid。 */
function startWatchdogCommand(): string {
	const dir = serviceDir();
	const watchdogPath = shq(`${dir}/watchdog.sh`);
	const pidFile = shq(`${dir}/${WATCHDOG_PID_FILE_NAME}`);
	return `pw=$(cat ${pidFile} 2>/dev/null); if [ -n "$pw" ] && tr '\\0' ' ' < /proc/$pw/cmdline 2>/dev/null | grep -qF ${watchdogPath}; then echo "WATCHDOG_PID=$pw"; else rm -f ${pidFile}; cd ${shq(dir)} && nohup bash ${watchdogPath} >/dev/null 2>&1 & sleep 2; echo "WATCHDOG_PID=$(cat ${pidFile} 2>/dev/null)"; fi`;
}

const STOP_COMMAND = `${stopCommandFor(WATCHDOG_PID_FILE_NAME, "watchdog.sh")}; ${stopCommandFor(BRIDGE_PID_FILE_NAME, "server.mjs")}`;
const START_COMMAND = `${startBridgeCommand()}; ${startWatchdogCommand()}`;

export async function probeService(): Promise<ServiceProbe> {
	try {
		return parseServiceProbe(await runShell(probeCommand(), 15_000));
	} catch {
		return { bridgeUp: false, bridgePid: 0, watchdogUp: false, watchdogPid: 0 };
	}
}

/** 探活 + 读诊断，供 wb_status / wb_service status 使用。 */
export async function serviceStatus(): Promise<{
	up: boolean;
	health: any;
	probe: ServiceProbe;
	setup: SetupDiagnosis | undefined;
}> {
	let health: any;
	try {
		const response = await call("GET", "/healthz", { timeoutMs: 4000 });
		if (response.status === 200) health = response.json;
	} catch {
		health = undefined;
	}
	const up = health !== undefined;
	const probe = await probeService();
	const setup = up ? undefined : await readSetupDiagnosis();
	return { up, health, probe, setup };
}

export async function serviceAction(action: "start" | "stop" | "restart"): Promise<{ ok: boolean; message: string; data?: any }> {
	const command = action === "stop" ? STOP_COMMAND : action === "start" ? START_COMMAND : `${STOP_COMMAND}; ${START_COMMAND}`;
	let output = "";
	try {
		output = await runShell(command, 45_000);
	} catch (error) {
		return { ok: false, message: `服务操作失败：${String(error)}` };
	}
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const probe = await probeService();
	if (action === "stop") {
		let stopped = false;
		try {
			stopped = (await call("GET", "/healthz", { timeoutMs: 3000 })).status !== 200;
		} catch {
			stopped = true;
		}
		const ok = stopped && !probe.watchdogUp;
		return {
			ok,
			message: ok
				? "接入服务与守护进程已停止。"
				: `停止命令已执行，接入服务${stopped ? "已停止" : "仍在响应"}，守护进程${probe.watchdogUp ? "仍在运行" : "已停止"}。`,
			data: { output: output.slice(0, 300) },
		};
	}
	let health: any;
	try {
		const response = await call("GET", "/healthz", { timeoutMs: 4000 });
		if (response.status === 200) health = response.json;
	} catch {
		health = undefined;
	}
	if (health === undefined) return { ok: false, message: `服务启动失败：${output.slice(0, 400)}` };
	return {
		ok: true,
		message:
			`接入服务已${action === "restart" ? "重启" : "启动"}（PID ${probe.bridgePid}），` +
			`守护进程${probe.watchdogUp ? `运行中（PID ${probe.watchdogPid}）` : "未运行"}。`,
		data: health,
	};
}

/* ---------------------------------------------------------------- *
 * 发消息前保活
 *
 * 原项目用 Operit 的 before_send_to_model 钩子；Pi 侧对应
 * before_provider_request（每次真正发请求前）。探测结果缓存 10 秒，
 * 拉起尝试 30 秒最多一次，避免模型请求被反复的重启动作拖慢。
 * ---------------------------------------------------------------- */

let lastProbe = { at: 0, up: true };
let lastStartAttemptMs = 0;
const PROBE_TTL_MS = 10_000;
const START_RETRY_INTERVAL_MS = 30_000;

export async function bridgeUp(force = false): Promise<boolean> {
	const now = Date.now();
	if (!force && now - lastProbe.at < PROBE_TTL_MS) return lastProbe.up;
	let up = false;
	try {
		up = (await call("GET", "/healthz", { timeoutMs: 2500 })).status === 200;
	} catch {
		up = false;
	}
	lastProbe = { at: now, up };
	return up;
}

/** 服务不可达时拉起它（含守护）。返回是否确认拉活成功。 */
export async function ensureBridgeUp(): Promise<boolean> {
	if (await bridgeUp()) return true;
	const now = Date.now();
	if (now - lastStartAttemptMs < START_RETRY_INTERVAL_MS) return false;
	lastStartAttemptMs = now;
	try {
		await runShell(START_COMMAND, 20_000);
	} catch {
		return false;
	}
	return bridgeUp(true);
}
