/**
 * 手工验收 android-notify：直接调 notifyPhone()，看手机通知栏有没有。
 *   node tests/notify-check.mjs ["自定义正文"]
 */
import { createRequire } from "node:module";

const require_ = createRequire("/opt/pi/node_modules/");
const { createJiti } = require_("/opt/pi/node_modules/jiti/lib/jiti.cjs");
const jiti = createJiti(import.meta.url, { interopDefault: true });

const mod = await jiti.import("/root/projects/default/pi-connect-workbuddy/extensions/android-notify/index.ts");
const text = process.argv.slice(2).join(" ") || "android-notify 通路验收：看到这条就是通了。";
const ok = await mod.notifyPhone("Pi 通知通路验收", text, "pi-check");
console.log(ok ? "✅ notifyPhone 返回成功（已交给 shizuku 执行 cmd notification post）" : "❌ 失败：设备桥或 shizuku 不可用");
process.exit(ok ? 0 : 1);
