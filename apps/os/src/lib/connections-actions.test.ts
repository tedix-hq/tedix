import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { startOauthConnect } from "./connections-actions";
import { takeConnectionFlow } from "./connections-flow";
import {
	CONNECT_POPUP_ABANDONED_REASON,
	CONNECT_FLOW_KEY,
	CONNECTION_COMPLETE_MESSAGE,
} from "./connections-messages";

const { stageTicketMock } = vi.hoisted(() => ({
	stageTicketMock: vi.fn(async () => ({
		ticket: "raw-ticket",
		expiresAt: "2026-01-01T00:10:00.000Z",
	})),
}));

vi.mock("@/lib/api", () => ({
	osApi: { connections: { stageConnectTicket: stageTicketMock } },
}));

const ORIGIN = "https://acme.os.tedix.dev";
const CONSENT_URL = `${ORIGIN}/provider-consent`;

function fakePopup() {
	const storage = new Map<string, string>();
	const popup = {
		sessionStorage: {
			setItem: (key: string, value: string) => storage.set(key, value),
			getItem: (key: string) => storage.get(key) ?? null,
		},
		closed: false,
		location: { href: "" },
		close: () => {
			popup.closed = true;
		},
	};
	return popup;
}

function postCompletion(
	origin: string,
	popup: ReturnType<typeof fakePopup>,
	overrides: Record<string, unknown> = {},
) {
	const flow = JSON.parse(
		popup.sessionStorage.getItem(CONNECT_FLOW_KEY) ?? "{}",
	);
	window.dispatchEvent(
		new MessageEvent("message", {
			data: { type: CONNECTION_COMPLETE_MESSAGE, ...flow, ...overrides },
			origin,
			source: popup as unknown as Window,
		}),
	);
}

async function flush() {
	for (let index = 0; index < 20; index++) await Promise.resolve();
}

describe("startOauthConnect", () => {
	let popup: ReturnType<typeof fakePopup> | null;
	let open: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		popup = fakePopup();
		open = vi.fn(() => popup);
		vi.stubGlobal("open", open);
		vi.stubGlobal("location", {
			origin: ORIGIN,
			href: `${ORIGIN}/apps`,
			pathname: "/apps",
			search: "?panel=connections",
			hash: "",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				return url.endsWith("/auth/session-broker/status")
					? Response.json({ authenticated: true, tenantId: "T-acme" })
					: Response.json({ url: CONSENT_URL });
			}),
		);
		window.sessionStorage.clear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("stages a ticket before consent and keeps it only in the consent window", async () => {
		const started = startOauthConnect({
			appId: "acme-api",
			effectiveScope: "user",
		});
		await flush();
		expect(stageTicketMock).toHaveBeenCalledWith({
			appId: "acme-api",
			scope: "user",
		});
		const stored = JSON.parse(
			popup!.sessionStorage.getItem(CONNECT_FLOW_KEY) ?? "null",
		) as { ticket?: string; nonce?: string };
		expect(stored.ticket).toBe("raw-ticket");
		expect(window.sessionStorage.getItem(CONNECT_FLOW_KEY)).toBeNull();
		const bridgeCall = vi.mocked(fetch).mock.calls[1];
		expect(String(bridgeCall?.[1]?.body)).not.toContain("raw-ticket");
		postCompletion(ORIGIN, popup!);
		await started;
	});

	it("pins a tenant-owned connection to the selected Descope tenant", async () => {
		const started = startOauthConnect({
			appId: "acme-api",
			effectiveScope: "tenant",
		});
		await flush();
		postCompletion(ORIGIN, popup!);
		await started;

		const bridgeCall = vi.mocked(fetch).mock.calls[1];
		expect(JSON.parse(String(bridgeCall?.[1]?.body))).toEqual({
			appId: "acme-api",
			tenantId: "T-acme",
			tenantLevel: true,
			options: { redirectUrl: `${ORIGIN}/oauth/callback` },
		});
	});

	it("fails closed before Descope when the workspace session is absent", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ authenticated: false })),
		);

		await expect(
			startOauthConnect({ appId: "acme-api", effectiveScope: "user" }),
		).rejects.toThrow("sign-in must be refreshed");
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
		expect(popup?.closed).toBe(true);
	});

	it("asks for a sign-in refresh when the session broker returns an HTML 502", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(
			new Response("<html>Bad gateway</html>", { status: 502 }),
		);
		await expect(
			startOauthConnect({ appId: "acme-api", effectiveScope: "user" }),
		).rejects.toThrow(
			new Error("Your Tedix sign-in must be refreshed before connecting."),
		);
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
	});

	it("reports a connection error when the provider bridge returns malformed JSON", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(Response.json({ authenticated: true }))
			.mockResolvedValueOnce(new Response("<html>Invalid reply</html>"));
		await expect(
			startOauthConnect({ appId: "acme-api", effectiveScope: "user" }),
		).rejects.toThrow(
			new Error("Descope could not start the provider connection."),
		);
	});

	it("ignores a completion message from a foreign origin and reports abandonment", async () => {
		const started = startOauthConnect({
			appId: "acme-api",
			effectiveScope: "user",
		});
		const settled = vi.fn();
		started.then(settled, settled);
		await flush();

		postCompletion("https://evil.example.com", popup!);
		await flush();
		expect(settled).not.toHaveBeenCalled();

		popup?.close();
		await expect(started).rejects.toThrow(CONNECT_POPUP_ABANDONED_REASON);
	});

	it("settles concurrent flows only for their exact popup and correlation", async () => {
		const first = popup!;
		const second = fakePopup();
		open.mockReturnValueOnce(first).mockReturnValueOnce(second);
		const one = startOauthConnect({ appId: "one", effectiveScope: "user" });
		const two = startOauthConnect({ appId: "two", effectiveScope: "tenant" });
		const firstDone = vi.fn();
		const secondDone = vi.fn();
		one.then(firstDone);
		two.then(secondDone);
		await flush();
		expect(open.mock.calls[0]?.[1]).not.toBe(open.mock.calls[1]?.[1]);
		postCompletion(ORIGIN, first, { nonce: "wrong" });
		postCompletion(ORIGIN, first, { appId: "two" });
		postCompletion(ORIGIN, first, { effectiveScope: "tenant" });
		postCompletion(
			ORIGIN,
			second,
			JSON.parse(first.sessionStorage.getItem(CONNECT_FLOW_KEY)!),
		);
		await flush();
		expect(firstDone).not.toHaveBeenCalled();
		expect(secondDone).not.toHaveBeenCalled();
		postCompletion(ORIGIN, first);
		await one;
		expect(secondDone).not.toHaveBeenCalled();
		postCompletion(ORIGIN, second);
		await two;
	});
});

describe("takeConnectionFlow", () => {
	it("consumes popup correlation once and rejects malformed records", () => {
		const flow = { nonce: "one", appId: "app", effectiveScope: "user" };
		window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		expect(takeConnectionFlow()).toEqual(flow);
		expect(takeConnectionFlow()).toBeNull();
		for (const value of ["broken", "null", '{"nonce":"one"}']) {
			window.sessionStorage.setItem(CONNECT_FLOW_KEY, value);
			expect(takeConnectionFlow()).toBeNull();
			expect(window.sessionStorage.getItem(CONNECT_FLOW_KEY)).toBeNull();
		}
	});
});
