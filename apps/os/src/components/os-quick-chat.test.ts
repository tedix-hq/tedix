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
vi.mock("@/lib/error-reporting/install", () => ({
	reportOsIssue: () => {},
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
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	async function mount({
		analyticsEnabled = false,
		org = "org-1",
		email = "ada@example.com",
	} = {}) {
		identity.email = email;
		vi.stubEnv("MODE", "development");
		vi.stubGlobal("__LOCAL_DEMO_ENABLED__", false);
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
		const script = document.querySelector<HTMLScriptElement>(
			"script[data-tedix-os-quick-chat]",
		)!;
		(window as unknown as { Tedix?: unknown }).Tedix = widget;
		let mounted = true;
		const unmount = async () => {
			if (!mounted) return;
			mounted = false;
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { Tedix?: unknown }).Tedix;
		};
		cleanups.push(unmount);
		await act(async () => {
			script.dispatchEvent(new Event("load"));
			await vi.waitFor(() => expect(widget.init).toHaveBeenCalledTimes(1));
		});
		const options = widget.init.mock.calls[0]![0] as {
			session: (input: Record<string, unknown>) => Promise<unknown>;
			preferenceKey?: string;
			portableTool: (input: unknown) => Promise<unknown>;
		};
		return { shutdown, script, unmount, options, listeners };
	}

	it("offers the trial owner's credit links when the composer opens before any turn", async () => {
		const { listeners } = await mount();
		api.handlers["billing.getMyCredits"] = () => ({
			accountStatus: "trial",
			organizationTooLow: true,
		});
		const widget = document.createElement("div");
		widget.dataset.tedixWidget = "acme";
		document.body.append(widget);
		try {
			await act(async () => listeners.get("opened")!({}));
			await vi.waitFor(() => {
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
