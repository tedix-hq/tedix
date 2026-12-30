import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	SESSION_BROKER_ORIGIN,
	SESSION_BROKER_AUTHORIZE_PATH,
} from "@tedix/auth/session-broker";
import { continueDesktopOauth, startOauthConnect } from "./connections-actions";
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

	it("keeps a shared account scoped to the organization through Desktop browser consent", async () => {
		vi.stubGlobal("navigator", { userAgent: "TedixDesktopOAuth/1" });
		const authorize =
			SESSION_BROKER_ORIGIN + SESSION_BROKER_AUTHORIZE_PATH + "?intent=example";
		vi.mocked(fetch)
			.mockResolvedValueOnce(
				Response.json({ authenticated: true, tenantId: "T-acme" }),
			)
			.mockResolvedValueOnce(Response.json({ url: authorize }));
		expect(
			await startOauthConnect({
				appId: "acme",
				effectiveScope: "tenant",
				connectionInstanceId: "shared",
			}),
		).toBe("external");
		expect(open).not.toHaveBeenCalled();
		const location = new URL(window.location.href, ORIGIN);
		const replace = vi.fn();
		expect(
			continueDesktopOauth({
				location: {
					hash: location.hash,
					origin: ORIGIN,
					pathname: location.pathname,
					replace,
				},
				sessionStorage: window.sessionStorage,
				history: { replaceState: vi.fn() },
			} as unknown as Window),
		).toBe(true);
		expect(replace).toHaveBeenCalledWith(authorize);
		expect(takeConnectionFlow()).toMatchObject({
			effectiveScope: "tenant",
			appId: "acme",
			connectionInstanceId: "shared",
			ticket: "raw-ticket",
		});
	});

	it("uses the current tab when popups are blocked without reporting success", async () => {
		open.mockReturnValue(null);
		expect(
			await startOauthConnect({ appId: "acme", effectiveScope: "tenant" }),
		).toBe("redirect");
		expect(window.location.href).toBe(CONSENT_URL);
		expect(takeConnectionFlow()).toMatchObject({
			effectiveScope: "tenant",
			ticket: "raw-ticket",
		});
	});

	it("isolates the ticket and treats closing after a foreign completion as abandonment", async () => {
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
		) as { ticket?: string };
		expect(stored.ticket).toBe("raw-ticket");
		expect(window.sessionStorage.getItem(CONNECT_FLOW_KEY)).toBeNull();
		const bridgeCall = vi.mocked(fetch).mock.calls[1];
		expect(String(bridgeCall?.[1]?.body)).not.toContain("raw-ticket");

		const settled = vi.fn();
		started.then(settled, settled);
		postCompletion("https://evil.example.com", popup!);
		await flush();
		expect(settled).not.toHaveBeenCalled();
		popup?.close();
		await expect(started).rejects.toThrow(CONNECT_POPUP_ABANDONED_REASON);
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

	it.each([
		["no session", Response.json({ authenticated: false })],
		["an HTML 502", new Response("<html>Bad gateway</html>", { status: 502 })],
	] as const)(
		"stops before Descope when the broker returns %s",
		async (_, response) => {
			vi.mocked(fetch).mockResolvedValueOnce(response);
			await expect(
				startOauthConnect({ appId: "acme-api", effectiveScope: "user" }),
			).rejects.toThrow(/sign-in/i);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(popup?.closed).toBe(true);
		},
	);

	it("reports a connection error when the provider bridge returns malformed JSON", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(Response.json({ authenticated: true }))
			.mockResolvedValueOnce(new Response("<html>Invalid reply</html>"));
		await expect(
			startOauthConnect({ appId: "acme-api", effectiveScope: "user" }),
		).rejects.toThrow(/provider connection/i);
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
