import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { brokerStatusQueryOptions } from "@/shared/session-status";

// The capability lifecycle owns module-level realtime singletons; this suite
// exercises only the broker boundary, so keep the lifecycle inert.
vi.mock("@/lib/capability-lifecycle", () => ({
	disposeOsCapabilities: () => {},
	installOsCapabilityPageLifecycle: () => () => {},
	installOsRealtimeWakeProbes: () => () => {},
}));

// happy-dom hosts resolve "local", which mounts no broker boundary at all.
// Silent resume only exists on deployed hosts, so pin a tenant host here.
vi.mock("@/shared/os-tenant", () => ({
	resolveOsTenant: () => ({ kind: "tenant", slug: "tedix" }),
}));

import { SessionBoundary } from "./session-boundary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let replaceSpy: ReturnType<typeof vi.spyOn>;

function stubBrokerStatus(body: unknown) {
	vi.stubGlobal(
		"fetch",
		vi.fn(() =>
			Promise.resolve(
				new Response(JSON.stringify(body), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		),
	);
}

async function renderBoundary() {
	await act(async () => {
		root.render(
			<QueryClientProvider client={queryClient}>
				<SessionBoundary renderLogin={() => <div data-descope-flow />}>
					<div data-authenticated-child />
				</SessionBoundary>
			</QueryClientProvider>,
		);
	});
	// One more turn so the status effect commits and the resume effect runs.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

beforeEach(() => {
	window.sessionStorage.clear();
	window.history.replaceState({}, "", "/workspace/workspace-1?tab=docs");
	replaceSpy = vi
		.spyOn(window.location, "replace")
		.mockImplementation(() => {});
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	queryClient = new QueryClient();
});

afterEach(() => {
	act(() => root.unmount());
	queryClient.clear();
	container.remove();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	window.sessionStorage.clear();
	window.history.replaceState({}, "", "/");
});

it.each(["recovers", "fails again"] as const)(
	"shares one startup retry with the boundary when the session check %s",
	async (outcome) => {
		const fetchStatus = vi
			.fn<typeof fetch>()
			.mockRejectedValue(new TypeError("Failed to fetch"));
		if (outcome === "recovers") {
			fetchStatus
				.mockRejectedValueOnce(new TypeError("Failed to fetch"))
				.mockResolvedValueOnce(Response.json({ authenticated: true }));
		}
		vi.stubGlobal("fetch", fetchStatus);
		const startup = queryClient.prefetchQuery(
			brokerStatusQueryOptions("/auth/session-broker"),
		);
		await renderBoundary();
		expect(container.querySelector('[role="alert"]')).toBeNull();
		await act(async () => {
			await startup;
			await new Promise((resolve) => setTimeout(resolve, 0));
		});

		expect(fetchStatus).toHaveBeenCalledTimes(2);
		expect(replaceSpy).not.toHaveBeenCalled();
		if (outcome === "recovers") {
			expect(
				container.querySelector("[data-authenticated-child]"),
			).not.toBeNull();
			expect(container.querySelector('[role="alert"]')).toBeNull();
		} else {
			expect(container.querySelector('[role="alert"] button')).not.toBeNull();
			expect(container.querySelector("[data-authenticated-child]")).toBeNull();
			fetchStatus.mockResolvedValueOnce(Response.json({ authenticated: true }));
			await act(async () => {
				queryClient.getQueryCache().onOnline();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(
				container.querySelector("[data-authenticated-child]"),
			).not.toBeNull();
		}
	},
);

describe("SessionBoundary silent session resume", () => {
	it("tries the broker once and shows login if the tab returns signed out", async () => {
		stubBrokerStatus({ authenticated: false });
		await renderBoundary();

		expect(replaceSpy).toHaveBeenCalledTimes(1);
		const target = new URL(
			String(replaceSpy.mock.calls[0]?.[0]),
			window.location.origin,
		);
		expect(target.pathname).toBe("/auth/session-broker/start");
		expect(target.searchParams.get("redirect_to")).toBe(
			"/workspace/workspace-1?tab=docs",
		);
		expect(container.querySelector("[data-descope-flow]")).toBeNull();

		// A broker round trip keeps the tab's storage but loses React and query state.
		act(() => root.render(null));
		queryClient.clear();
		await renderBoundary();

		expect(replaceSpy).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-descope-flow]")).not.toBeNull();
	});

	it.each(["renewed", "missing refresh cookie"] as const)(
		"keeps the mounted chat when background renewal reports %s",
		async (outcome) => {
			const frames = document.createDocumentFragment();
			vi.spyOn(document.body, "append").mockImplementation((...nodes) => {
				frames.append(...nodes);
			});
			const now = Math.floor(Date.now() / 1000);
			const active = {
				authenticated: true,
				subject: "user-1",
				expiresAt: now + 30,
			};
			stubBrokerStatus(active);
			const fetchStatus = vi.mocked(fetch);
			await renderBoundary();
			const chat = container.querySelector("[data-authenticated-child]");
			expect(chat).not.toBeNull();
			const frame = await vi.waitUntil(() =>
				frames.querySelector('iframe[src="/auth/session-broker/renew"]'),
			);
			const status =
				outcome === "renewed"
					? { ...active, expiresAt: now + 300 }
					: { authenticated: false };
			fetchStatus.mockResolvedValueOnce(Response.json(status));
			await act(async () => {
				frame.dispatchEvent(new Event("load"));
			});
			await vi.waitFor(() => {
				const { queryKey } = brokerStatusQueryOptions("/auth/session-broker");
				expect(queryClient.getQueryData(queryKey)).toMatchObject(status);
				expect(container.querySelector("[data-authenticated-child]")).toBe(
					chat,
				);
				expect(Boolean(container.querySelector('a[target="_blank"]'))).toBe(
					outcome !== "renewed",
				);
			});
			expect(replaceSpy).not.toHaveBeenCalled();
		},
	);

	it.each(["just before", "after"] as const)(
		"notices on wake that the computer slept until %s the session ended",
		async (moment) => {
			// The renewal timeout stays real and never fires, as during sleep.
			vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
			const frames = document.createDocumentFragment();
			vi.spyOn(document.body, "append").mockImplementation((...nodes) => {
				frames.append(...nodes);
			});
			const now = Math.floor(Date.now() / 1000);
			stubBrokerStatus({
				authenticated: true,
				subject: "user-1",
				expiresAt: now + 3600,
			});
			await renderBoundary();
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(fetch).toHaveBeenCalledTimes(1);

			const ended = moment === "after";
			if (ended) stubBrokerStatus({ authenticated: false });
			vi.setSystemTime((now + (ended ? 7200 : 3550)) * 1000);
			await act(() => vi.advanceTimersByTimeAsync(15_000));
			await vi.waitFor(() => {
				expect(Boolean(frames.querySelector("iframe"))).toBe(!ended);
				expect(Boolean(container.querySelector('a[target="_blank"]'))).toBe(
					ended,
				);
			});
			expect(
				container.querySelector("[data-authenticated-child]"),
			).not.toBeNull();
		},
	);
});
