import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WidgetLifecycleEventSchema } from "@tedix/api-contract/schemas/codemode-widget-analytics-schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const calls: Array<{ path: string; input: unknown }> = [];
// The portable tool caller captures `fetch` when the module loads.
const portableFetch = vi.hoisted(() => {
	const requests: string[] = [];
	globalThis.fetch = (async (url: string) => {
		requests.push(String(url));
		return Response.json({ ok: true, result: {} });
	}) as typeof fetch;
	return { requests };
});
const api = vi.hoisted(() => ({
	handlers: {} as Record<
		string,
		(input: unknown, options?: { signal?: AbortSignal }) => unknown
	>,
}));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			(input: unknown, options?: { signal?: AbortSignal }) => {
				const key = path.join(".");
				calls.push({ path: key, input });
				return Promise.resolve(api.handlers[key]?.(input, options) ?? {});
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return {
		osApi: client([]),
		osChatMutationApi: client([]),
		osChatReadApi: client([]),
	};
});
const route = vi.hoisted(() => ({ pathname: "/work" }));
vi.mock("@tanstack/react-router", () => ({
	useRouterState: ({
		select,
	}: {
		select: (state: { location: { pathname: string } }) => unknown;
	}) => select({ location: { pathname: route.pathname } }),
}));
const identity = vi.hoisted(() => ({ email: "", name: "Ada" }));
vi.mock("@/lib/use-os-identity", () => ({ useOsIdentity: () => identity }));
const reportOsIssue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/error-reporting/install", () => ({
	reportOsIssue,
}));
vi.mock("@/shared/os-tenant", () => ({
	resolveOsTenant: () => ({ kind: "tenant", slug: "acme" }),
}));

import { OsQuickChat } from "./os-quick-chat";

describe("OsQuickChat mount", () => {
	type Listener = (detail: Record<string, unknown>) => void;
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
		calls.length = 0;
		portableFetch.requests.length = 0;
		api.handlers = {};
		reportOsIssue.mockClear();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	async function setup({
		analyticsEnabled = false,
		org = "org-1",
		email = "ada@example.com",
	} = {}) {
		identity.email = email;
		vi.stubEnv("MODE", "development");
		vi.stubGlobal("__LOCAL_DEMO_ENABLED__", false);
		vi.stubGlobal("__OS_FIXTURE_API__", false);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		// The test delivers the loader event itself.
		vi.spyOn(HTMLScriptElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		api.handlers = {
			"userSettings.getContext": () => ({
				organization: { id: org, slug: "acme", name: "Acme" },
				authority: { permissions: ["os:run", "billing:manage"], role: "owner" },
				panelAccess: { myCredits: true },
			}),
			"organizations.get": () => ({
				name: "Acme",
				metadata: {
					tediWidget: {
						analyticsEnabled,
						title: "Acme help",
						product: "Acme OS",
						tediSelection: {
							defaultTediId: "tedi-7",
							allowedTediIds: ["tedi-7"],
						},
					},
				},
			}),
			"tedis.createEmbeddedSession": (input) => ({ session: input }),
			"tedis.list": () => ({ data: [] }),
		};
		const listeners = new Map<string, Listener>();
		const shutdown = vi.fn(() => script.isConnected);
		const widget = {
			init: vi.fn(),
			context: vi.fn(),
			on: (event: string, listener: Listener) => {
				listeners.set(event, listener);
				return () => listeners.delete(event);
			},
			shutdown,
		};
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () =>
			root.render(
				createElement(
					QueryClientProvider,
					{ client: new QueryClient() },
					createElement(OsQuickChat),
				),
			),
		);
		const currentScript = () =>
			document.querySelector<HTMLScriptElement>(
				"script[data-tedix-os-quick-chat]",
			)!;
		const script = currentScript();
		const load = async () => {
			(window as unknown as { Tedix?: unknown }).Tedix = widget;
			await act(async () => currentScript().dispatchEvent(new Event("load")));
		};
		let mounted = true;
		const unmount = async () => {
			if (!mounted) return;
			mounted = false;
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { Tedix?: unknown }).Tedix;
		};
		cleanups.push(unmount);
		return { host, load, script, currentScript, unmount, widget, listeners };
	}

	async function mount(options?: Parameters<typeof setup>[0]) {
		const fixture = await setup(options);
		await fixture.load();
		await vi.waitFor(() =>
			expect(fixture.widget.init).toHaveBeenCalledTimes(1),
		);
		const widgetOptions = fixture.widget.init.mock.calls[0]![0] as {
			session: (input: Record<string, unknown>) => Promise<unknown>;
			preferenceKey?: string;
			portableTool: (input: unknown) => Promise<unknown>;
		};
		return {
			...fixture,
			shutdown: fixture.widget.shutdown,
			options: widgetOptions,
		};
	}

	it.each([
		{
			read: "organizations.get",
			site: "organization",
			error: new TypeError("Failed to fetch"),
			offline: true,
			message: "You’re offline",
		},
		{
			read: "organizations.get",
			site: "organization",
			error: new Error("API request timed out after 15000ms"),
			offline: false,
			message: "The server took too long to respond",
		},
		{
			read: "userSettings.getContext",
			site: "context",
			error: new TypeError("Load failed"),
			offline: false,
			message: "Quick chat couldn’t load",
		},
	])(
		"recovers from $site startup failure: $message",
		async ({ read, site, error, offline, message }) => {
			const connection = vi
				.spyOn(navigator, "onLine", "get")
				.mockReturnValue(true);
			const { host, load, script, currentScript, widget } = await setup();
			const respond = api.handlers[read]!;
			api.handlers[read] = vi
				.fn()
				.mockImplementationOnce(() => {
					connection.mockReturnValue(!offline);
					return Promise.reject(error);
				})
				.mockImplementation(respond);

			await load();
			expect(widget.init).not.toHaveBeenCalled();
			expect(host.querySelector('[role="status"]')?.textContent).toContain(
				message,
			);
			expect(reportOsIssue).toHaveBeenCalledWith(
				`widget.initialization.${site}`,
				error,
			);
			const retry = host.querySelector<HTMLButtonElement>("button");
			if (offline) {
				expect(retry).toBeNull();
				connection.mockReturnValue(true);
				await act(async () => window.dispatchEvent(new Event("online")));
			} else {
				expect(retry?.textContent).toContain("Retry quick chat");
				await act(async () => retry!.click());
			}
			expect(currentScript()).toBe(script);
			await vi.waitFor(() => expect(widget.init).toHaveBeenCalledTimes(1));
			expect(host.querySelector('[role="status"]')).toBeNull();
			expect(calls.filter((call) => call.path === read)).toHaveLength(2);
			expect(
				calls.filter(
					(call) =>
						call.path ===
						(site === "organization"
							? "userSettings.getContext"
							: "organizations.get"),
				),
			).toHaveLength(1);
		},
	);

	it("explains exhausted credits and offers the trial owner's recovery links before any turn", async () => {
		const { listeners } = await mount();
		api.handlers["billing.getMyCredits"] = () => ({
			accountStatus: "trial",
			organizationTooLow: true,
			organizationCreditsExhausted: true,
		});
		const widget = document.createElement("div");
		widget.dataset.tedixWidget = "acme";
		document.body.append(widget);
		try {
			await act(async () => listeners.get("opened")!({}));
			await vi.waitFor(() => {
				expect(
					widget.querySelector('[slot="composer-notice"]')?.textContent,
				).toContain(
					"Tedix-funded replies need more credits before they can start.",
				);
				const links = widget.querySelectorAll('[slot="composer-notice"] a');
				expect(Array.from(links, (link) => link.textContent)).toEqual([
					"Buy credits",
					"Compare plans",
					"Use your own AI",
				]);
			});
		} finally {
			await act(async () => listeners.get("closed")!({}));
			widget.remove();
		}
	});

	it("mints an OS-authenticated embedded session for the configured tedi", async () => {
		const { options } = await mount();
		await options.session({ conversationId: "c-1", pathname: "/work" });
		const minted = calls.find(
			(call) => call.path === "tedis.createEmbeddedSession",
		)!.input as Record<string, unknown>;
		expect(minted.tediId).toBe("tedi-7");
		expect(minted.surface).toBe("os");
		expect(minted.allowedOrigin).toBe(window.location.origin);
		expect(minted.hostOrganizationId).toBe("org-1");
		expect(minted.hostUserId).toBe("ada@example.com");
		expect(minted.conversationId).toBe("c-1");
	});

	it("keeps a failed widget event when SDK metadata exceeds contract bounds", async () => {
		const { listeners } = await mount({ analyticsEnabled: true });
		listeners.get("answer-failed")!({
			durationMs: 312_500,
			code: "rate_limited",
			conversationId: "conversation-1",
			eventId: "sdk-request-id",
		});
		const batch = calls.find(
			(call) => call.path === "analytics.trackWidgetLifecycle",
		)?.input as { events: unknown[] } | undefined;
		expect(WidgetLifecycleEventSchema.array().parse(batch?.events)).toEqual([
			{
				event: "answer_failed",
				surface: "native_os",
				durationMs: 300_000,
				code: "rate_limited",
				conversationId: "conversation-1",
			},
		]);
	});

	it("uses a signed one-route capability for first-party portable tools", async () => {
		const {
			options: { portableTool },
		} = await mount();
		await expect(
			portableTool({ callable: "work.list_items", args: {} }),
		).rejects.toThrow();
		expect(portableFetch.requests).toHaveLength(0);
		await portableTool({
			callable: "work.list_items",
			args: {},
			routeCapability: { token: "signed", routeId: "route-1" },
		});
		expect(portableFetch.requests).toContain("/_tedix/webmcp/portable-call");
	});

	it("remembers the choice under an opaque per-organization, per-person key", async () => {
		async function keyFor(org: string, email: string) {
			const { options, unmount } = await mount({ org, email });
			await unmount();
			expect(options.preferenceKey).toBeTruthy();
			expect(options.preferenceKey).not.toMatch(/@|example|alice|robin|org-/i);
			return options.preferenceKey;
		}
		const key = await keyFor("org-1", "alice@example.com");
		expect(key).toBe(await keyFor("org-1", "alice@example.com"));
		expect(key).not.toBe(await keyFor("org-2", "alice@example.com"));
		expect(key).not.toBe(await keyFor("org-1", "robin@example.com"));
	});

	it("shuts down actor-scoped widget state before removing the loader", async () => {
		const { unmount, shutdown, script, listeners } = await mount();
		await unmount();
		expect(shutdown).toHaveBeenCalledOnce();
		expect(shutdown).toHaveReturnedWith(true);
		expect(script.isConnected).toBe(false);
		expect(listeners.size).toBe(0);
	});
});
