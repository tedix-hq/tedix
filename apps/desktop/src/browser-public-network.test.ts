import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { matchesAgentBrowserChat } from "./browser-chat-binding";
import {
	browserNetworkRefusal,
	PRIVATE_BROWSER_REFUSED,
	publicBrowserAddresses,
	startPublicBrowserProxy,
	TEDIX_PAGE_REFUSED,
} from "./browser-public-network";
import { tabSignInCookies } from "./browser-tab-sign-ins";

test("refuses private destinations, including normalized IPs and Tedix subdomains", () => {
	for (const url of [
		"https://localhost/",
		"https://127.0.0.1/",
		"https://[::1]/",
		"https://10.0.0.1/",
		"https://[fd00::1]/",
		"https://[::ffff:192.168.0.1]/",
		"https://100.64.0.1/",
		"https://printer.local/",
		"https://example.com:8443/",
		"file:///tmp/test",
	])
		expect(browserNetworkRefusal(url)).toBe(PRIVATE_BROWSER_REFUSED);
	expect(browserNetworkRefusal("https://team.os.tedix.dev./")).toBe(
		TEDIX_PAGE_REFUSED,
	);
	expect(browserNetworkRefusal("https://auth.tedix.dev/")).toBe(
		TEDIX_PAGE_REFUSED,
	);
	expect(browserNetworkRefusal("wss://example.org/")).toBeUndefined();
});

test("only checked numeric addresses may enter a tunnel", async () => {
	const target = new URL("https://example.org/");
	const publicResult = { address: "93.184.216.34", family: 4 };
	const allowed = await publicBrowserAddresses(target, async (host) => {
		expect(host).toBe("example.org.");
		return [publicResult];
	});
	expect(allowed).toEqual([publicResult]);
	expect(
		await publicBrowserAddresses(target, async () => [
			publicResult,
			{ address: "192.168.1.1", family: 4 },
		]),
	).toEqual([]);
});

test("the proxy refuses a tunnel into the local network", async () => {
	const refused: string[] = [];
	const proxy = await startPublicBrowserProxy((host) => refused.push(host));
	const port = Number(new URL(proxy.proxyRules).port);
	try {
		const result = await new Promise<string>((resolve, reject) => {
			const socket = createConnection({ port, host: "127.0.0.1" });
			socket.setTimeout(3000, () => socket.destroy(Error("Proxy timed out")));
			socket.once("connect", () =>
				socket.write(
					"CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n",
				),
			);
			let reply = "";
			socket.on("data", (chunk) => (reply += String(chunk)));
			socket.once("error", reject);
			socket.once("end", () => resolve(reply));
		});
		expect(result).toStartWith("HTTP/1.1 403");
		expect(refused).toEqual(["127.0.0.1"]);
	} finally {
		proxy.close();
	}
});

test("agent tabs require the open chat's exact key and computer access", () => {
	const open = {
		organization: "org",
		chat: "a".repeat(64),
		tedi: { id: "agent", name: "Test Tedi" },
	};
	expect(matchesAgentBrowserChat(open, "org", open.chat, "agent")).toBe(true);
	expect(matchesAgentBrowserChat(open, "org", "b".repeat(64), "agent")).toBe(
		false,
	);
	expect(matchesAgentBrowserChat(open, "org", open.chat, "other")).toBe(false);
	expect(matchesAgentBrowserChat(open, "other", open.chat, "agent")).toBe(
		false,
	);
	expect(
		matchesAgentBrowserChat(
			{ ...open, sharedOnly: true },
			"org",
			open.chat,
			"agent",
		),
	).toBe(false);
	const browserOnly = {
		...open,
		sharedOnly: true,
		workspaceId: "workspace",
	} as const;
	expect(
		matchesAgentBrowserChat(browserOnly, "org", open.chat, "agent", true),
	).toBe(true);
	expect(
		matchesAgentBrowserChat(browserOnly, "org", open.chat, "other", true),
	).toBe(false);
	expect(matchesAgentBrowserChat(null, "org", open.chat, "agent")).toBe(false);
});

test("saved cookies stay within the approved host and keep their protections", () => {
	const saved = {
		name: "session",
		value: "test-cookie",
		path: "/",
		httpOnly: true,
		sameSite: "lax",
	} satisfies Electron.Cookie;
	expect(
		tabSignInCookies("https://docs.example.org", [
			{ ...saved, domain: ".example.org", hostOnly: false },
			{ ...saved, domain: "example.org", hostOnly: true, name: "parent-only" },
			{ ...saved, domain: "other.example.org", name: "sibling-only" },
			{ ...saved, domain: ".unrelated.org", name: "other-site" },
		]),
	).toEqual([
		{
			...saved,
			url: "https://docs.example.org",
			secure: true,
			expirationDate: undefined,
		},
	]);
});
