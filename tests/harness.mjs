/**
 * 冒烟测试：用假的 ExtensionAPI 加载扩展，跑一遍工具与命令。
 * 不起 Pi、不调真模型，只验证接线、bridge 客户端与工具输出。
 *
 *   node tests/harness.mjs                 # 全部
 *   node tests/harness.mjs wb_status       # 只跑指定工具
 *   STUB=1 node tests/harness.mjs          # 配 tests/stub.mjs 用（需先启动 stub、设好 env）
 */
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const MODULES = "/opt/pi/node_modules";

const require = createRequire(`${MODULES}/`);
const { createJiti } = require(`${MODULES}/jiti/lib/jiti.cjs`);

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${MODULES}/@earendil-works/pi-coding-agent/dist/index.js`,
		"@earendil-works/pi-tui": `${MODULES}/@earendil-works/pi-tui/dist/index.js`,
		"@earendil-works/pi-ai": `${MODULES}/@earendil-works/pi-ai/dist/index.js`,
		typebox: `${MODULES}/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

const tools = new Map();
const providers = new Map();
const commands = new Map();
const entries = [];
const handlers = new Map();

const pi = {
	registerTool: (def) => tools.set(def.name, def),
	registerProvider: (name, config) => providers.set(name, config),
	registerCommand: (name, options) => commands.set(name, options),
	registerEntryRenderer: () => {},
	appendEntry: (type, data) => entries.push({ type, data }),
	on: (event, handler) => {
		handlers.set(event, handler);
		return () => {};
	},
};

const ctx = {
	hasUI: false,
	mode: "print",
	ui: { notify: (text, level) => console.log(`[notify/${level}] ${text}`), confirm: async () => true },
};

const mod = await jiti.import(`${ROOT}/extensions/workbuddy/index.ts`);
await mod.default(pi);

console.log("== tools:", [...tools.keys()].join(", "));
console.log("== commands:", [...commands.keys()].join(", "));
for (const [name, config] of providers) {
	console.log(
		`== provider ${name}: baseUrl=${config.baseUrl} api=${config.api} key=${config.apiKey ? "yes" : "no"} models=${config.models?.length ?? 0}`,
	);
}
if (typeof providers.values().next().value?.refreshModels === "function") {
	try {
		const refreshed = await providers.values().next().value.refreshModels({});
		console.log(`== refreshModels → ${refreshed.length} 个模型：${refreshed.map((model) => model.id).join(", ")}`);
	} catch (error) {
		console.log(`== refreshModels 失败：${String(error).slice(0, 120)}`);
	}
}

const suites = {
	wb_status: {},
	wb_accounts: {},
	wb_models: { region: "cn", cached: true },
	wb_credits: { region: "cn", cached: true },
	wb_activity: { region: "cn", cached: true },
	wb_service: { action: "status" },
	wb_copy: { text: "harness copy" },
	wb_sync_config: { region: "cn" },
};

const wanted = process.argv.slice(2);
for (const [name, params] of Object.entries(suites)) {
	if (wanted.length > 0 && !wanted.includes(name)) continue;
	const def = tools.get(name);
	if (def === undefined) {
		console.log(`\n--- ${name}: MISSING`);
		continue;
	}
	try {
		const result = await def.execute("test", params, undefined, undefined, ctx);
		console.log(`\n--- ${name} (isError=${result.isError === true})`);
		console.log(result.content.map((block) => block.text).join("\n"));
	} catch (error) {
		console.log(`\n--- ${name} THREW: ${error}`);
	}
}

if (wanted.length === 0 || wanted.includes("command")) {
	console.log("\n--- /wb status");
	await commands.get("wb").handler("status", ctx);
	console.log(JSON.stringify(entries.at(-1)?.data, null, 2).slice(0, 1600));
	console.log("\n--- /wb service status");
	await commands.get("wb").handler("service status", ctx);
}

process.exit(0);
