import { app, session, type Session } from "electron";
import { startPublicBrowserProxy } from "./browser-public-network";

const prepared = new WeakSet<Session>();
const protectedProfiles = new WeakMap<Session, Promise<void>>();

/** Proxy settings apply to Chromium's entire profile, including its workers. */
export function protectBrowserProfile(partition: string) {
	const browser = session.fromPartition(partition);
	const running = protectedProfiles.get(browser);
	if (running) return running;
	const ready = (async () => {
		const proxy = await startPublicBrowserProxy(() => {});
		try {
			await browser.setProxy({
				mode: "fixed_servers",
				proxyRules: proxy.proxyRules,
				proxyBypassRules: "<-loopback>",
			});
			await browser.closeAllConnections();
		} catch (error) {
			proxy.close();
			throw error;
		}
		app.once("will-quit", proxy.close);
	})().catch((error) => {
		protectedProfiles.delete(browser);
		throw error;
	});
	protectedProfiles.set(browser, ready);
	return ready;
}

// Scope the Chromium identity to the browser partition. Changing
// app.userAgentFallback would also change Tedix windows and agent sessions.
export function preparePersonSession(partition: string) {
	const browser = session.fromPartition(partition);
	if (prepared.has(browser)) return;
	const native = browser.getUserAgent();
	const major = Number.parseInt(process.versions.chrome, 10);
	browser.setUserAgent(
		native.replace(
			/\(KHTML, like Gecko\) .* Safari\/537\.36$/,
			`(KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
		),
	);

	// Electron can omit hints on frame navigations. Use the same Chromium
	// brand ordering and filler brand as the renderer's fetch requests.
	const punctuation = " (:-./);=?_";
	const filler = `"Not${punctuation[major % 11]}A${punctuation[(major + 1) % 11]}Brand";v="${[8, 99, 24][major % 3]}"`;
	const chromium = `"Chromium";v="${major}"`;
	const platform =
		process.platform === "darwin"
			? "macOS"
			: process.platform === "win32"
				? "Windows"
				: "Linux";
	browser.webRequest.onBeforeSendHeaders(
		{ urls: ["https://*/*", "http://*/*"] },
		({ url, resourceType, requestHeaders }, done) => {
			const names = Object.keys(requestHeaders);
			if (
				(resourceType === "mainFrame" || resourceType === "subFrame") &&
				!names.some((name) => name.toLowerCase() === "sec-ch-ua") &&
				(url.startsWith("https://") ||
					/^(localhost|.*\.localhost|127\.[\d.]+|\[::1\])$/.test(
						new URL(url).hostname,
					))
			) {
				requestHeaders["sec-ch-ua"] = (
					major % 2 ? [chromium, filler] : [filler, chromium]
				).join(", ");
				requestHeaders["sec-ch-ua-mobile"] = "?0";
				requestHeaders["sec-ch-ua-platform"] = `"${platform}"`;
			}
			if (url.startsWith("https://accounts.google.com/")) {
				const key = names.find((name) => name.toLowerCase() === "user-agent");
				if (key) requestHeaders[key] = native;
			}
			done({ requestHeaders });
		},
	);
	prepared.add(browser);
}
