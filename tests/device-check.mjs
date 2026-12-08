/**
 * 设备桥动作的手工验收：open / copy / viewer。
 *   node tests/device-check.mjs
 * 会真的在手机上开浏览器（就是被测的那件事），不开新标签以外的副作用。
 */
import { createRequire } from "node:module";

const MODULES = "/opt/pi/node_modules";
const require = createRequire(`${MODULES}/`);
const { createJiti } = require(`${MODULES}/jiti/lib/jiti.cjs`);
const jiti = createJiti(import.meta.url, { interopDefault: true });

const device = await jiti.import("/root/projects/default/pi-connect-workbuddy/extensions/workbuddy/device.ts");

for (const url of ["https://gh-proxy.com/", "https://ghproxy.net/"]) {
	console.log(`open ${url} →`, await device.openUrl(url));
}
console.log("copy →", await device.copyToPhone("pi clipboard test"));
const viewer = await device.resolveViewer("https://example.com");
console.log("viewer →", viewer === null ? "(查不到)" : viewer.split("\n").filter(Boolean).slice(0, 3).join(" | "));
process.exit(0);
