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
import {
	brokerStatusQueryOptions,
	OS_SILENT_RESUME_GUARD_KEY,
} from "@/shared/session-status";

vi.mock("@descope/react-sdk/flows", () => ({
	AuthProvider: (props: { children?: React.ReactNode }) => props.children,
	SignUpOrInFlow: () => <div data-descope-flow />,
}));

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
			expect(container.querySelector('[role="alert"]')?.textContent).toContain(
				"We couldn't verify your Tedix session.",
			);
		}
	},
);

describe("SessionBoundary silent session resume", () => {
	it("attempts one silent broker pass instead of rendering the login form", async () => {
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
		// The guard is committed BEFORE navigating, so a broker that bounces us
		// straight back cannot earn a second unattended attempt.
		expect(window.sessionStorage.getItem(OS_SILENT_RESUME_GUARD_KEY)).not.toBe(
			null,
		);
	});

	it("renders the login form when the tab already spent its silent attempt", async () => {
		window.sessionStorage.setItem(OS_SILENT_RESUME_GUARD_KEY, "1");
		stubBrokerStatus({ authenticated: false });
		await renderBoundary();

		expect(replaceSpy).not.toHaveBeenCalled();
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
			await vi.waitFor(() =>
				expect(
					frames.querySelector('iframe[src="/auth/session-broker/renew"]'),
				).not.toBeNull(),
			);
			const status =
				outcome === "renewed"
					? { ...active, expiresAt: now + 300 }
					: { authenticated: false };
			fetchStatus.mockResolvedValueOnce(Response.json(status));
			await act(async () => {
				frames
					.querySelector('iframe[src="/auth/session-broker/renew"]')
					?.dispatchEvent(new Event("load"));
			});
			await vi.waitFor(() => {
				expect(container.querySelector("[data-authenticated-child]")).toBe(
					chat,
				);
				expect(Boolean(container.querySelector('a[target="_blank"]'))).toBe(
					outcome !== "renewed",
				);
			});
			expect(fetchStatus).toHaveBeenCalledTimes(3);
			expect(replaceSpy).not.toHaveBeenCalled();
		},
	);
});
