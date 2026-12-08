/**
 * 假 bridge：不需要 WorkBuddy 账号，也没有任何上游密钥。
 * 用来验证扩展接线、provider 注册、工具调用链路。
 *
 *   node tests/stub.mjs            # 监听 8899
 *   WORKBUDDY_BRIDGE_URL=http://127.0.0.1:8899 WORKBUDDY_BRIDGE_KEY=stub-key-123456 pi --list-models workbuddy
 *
 * 覆盖到的端点：
 *   GET  /healthz                            双区域登录态
 *   GET  /{region}/admin/catalog[?cached=1]   模型清单（含倍率/活动/限制）
 *   GET  /{region}/v1/models                   OpenAI 格式模型列表
 *   POST /{region}/v1/chat/completions         SSE / 非流式回显
 *
 * 工具调用演练：把最后一条用户消息写成 `CALL:<工具名>`，stub 会回一个
 * 对应名的 tool_call，用来确认 Pi 的 tool 声明穿过 provider 没丢。
 */
import http from "node:http";

const PORT = Number(process.env.STUB_PORT ?? 8899);

const CATALOG = {
	cn: [
		{ id: "deepseek-v4.1-flash", contextWindow: 262144, credits: "x0.00", restricted: false },
		{ id: "glm-4.6-pro-thinking", contextWindow: 131072, credits: "x1.50", restricted: false, promotion: { label: "限时免费" } },
	],
	global: [{ id: "claude-sonnet-4", contextWindow: 200000, credits: "x2.00", restricted: true }],
};

function send(res, status, body) {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(body));
}

function lastUserText(body) {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const content = messages[i].content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			const text = content.filter((part) => part?.type === "text").map((part) => part.text).join(" ");
			if (text !== "") return text;
		}
	}
	return "";
}

async function handleChat(req, res, region, body) {
	if (req.headers.authorization === undefined) {
		send(res, 401, { error: { message: "missing or invalid Authorization bearer" } });
		return;
	}
	const prompt = lastUserText(body);
	const model = body.model ?? CATALOG[region][0].id;
	const id = `chatcmpl-stub-${Date.now()}`;
	const callMatch = /^CALL:\s*(\S+)/.exec(prompt.trim());
	const toolCall = callMatch !== null && Array.isArray(body.tools) && body.tools.some((tool) => tool?.function?.name === callMatch[1]);

	const write = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
	const wantsStream = body.stream === true;

	if (!wantsStream) {
		send(res, 200, {
			id,
			object: "chat.completion",
			created: Math.floor(Date.now() / 1000),
			model,
			choices: [
				{
					index: 0,
					message: toolCall
						? { role: "assistant", content: "", tool_calls: [{ id: "call_stub", type: "function", function: { name: callMatch[1], arguments: "{}" } }] }
						: { role: "assistant", content: `stub 回显：${prompt}` },
					finish_reason: toolCall ? "tool_calls" : "stop",
				},
			],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
		return;
	}

	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" });
	const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
	if (toolCall) {
		write({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_stub", type: "function", function: { name: callMatch[1], arguments: "{}" } }] }, finish_reason: null }] });
		write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
		res.write("data: [DONE]\n\n");
		res.end();
		return;
	}
	write({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
	for (const piece of `stub 回显：${prompt}`.match(/.{1,4}/gsu) ?? []) {
		write({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
	}
	write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
	res.write("data: [DONE]\n\n");
	res.end();
}

http
	.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname === "/healthz") {
			return send(res, 200, {
				ok: true,
				defaultRegion: "cn",
				regions: {
					cn: { signedIn: true, account: "stub", accountId: "stub-1", domain: "codebuddy.cn", accountCount: 1 },
					global: { signedIn: false, accountCount: 0 },
				},
			});
		}
		const match = /^\/(cn|global)(\/.*)$/.exec(url.pathname);
		/* /admin/accounts 与真实服务一致：不分区域，一次返回两个区域。 */
		if (url.pathname === "/admin/accounts") {
			return send(res, 200, {
				accounts: {
					cn: {
						active: "stub-1",
						list: [{ id: "stub-1", nickname: "stub", active: true, expiresAt: "2027-01-01T00:00:00.000Z" }],
					},
					global: { active: "", list: [] },
				},
			});
		}
		if (match === null) return send(res, 404, { error: { message: `no route: ${url.pathname}` } });
		const region = match[1];
		const rest = match[2];

		if (rest === "/admin/catalog") {
			return send(res, 200, { region, models: CATALOG[region], cached: url.searchParams.get("cached") === "1" });
		}
		if (rest === "/admin/credits") {
			return send(res, 200, {
				region,
				account: "stub",
				total: 1234.5,
				packages: [{ packageName: "基础包", remain: 1000, expiresAt: "2027-01-01T00:00:00.000Z" }],
			});
		}
		if (rest === "/admin/activity") {
			const active = region === "cn";
			return send(res, 200, {
				region,
				active,
				name: active ? "每日签到" : "",
				season: active ? 1 : undefined,
				startTime: active ? "2026-11-01" : undefined,
				endTime: active ? "2026-12-01" : undefined,
				daysLeft: active ? 3 : undefined,
				todayCheckedIn: false,
				streakDays: 4,
				rewards: active ? [{ label: "每日签到", value: "+20 积分" }, { label: "连签 7 天", value: "+100 积分" }] : [],
			});
		}
		if (rest === "/v1/models") {
			if (req.headers.authorization === undefined) return send(res, 401, { error: { message: "missing bearer" } });
			return send(res, 200, { object: "list", data: CATALOG[region].map((model) => ({ ...model, object: "model", owned_by: "workbuddy" })) });
		}
		if (rest === "/v1/chat/completions" && req.method === "POST") {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			let body = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			} catch {
				return send(res, 400, { error: { message: "invalid json" } });
			}
			return handleChat(req, res, region, body);
		}
		send(res, 404, { error: { message: `no route: ${url.pathname}` } });
	})
	.listen(PORT, "127.0.0.1", () => console.log(`workbuddy stub on http://127.0.0.1:${PORT}`));
