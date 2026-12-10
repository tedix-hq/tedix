import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { NetworkBoundarySection } from "./network-boundary-section";

const ORG = "11111111-1111-4111-8111-111111111111";
const api = vi.hoisted(() => ({
	getConfig: vi.fn(),
	configure: vi.fn(),
	reconcile: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { mcpNetworkSecurity: api } }));

const config = (mode: "observe_only" | "portal_only") => ({
	provider: "cloudflare_one" as const,
	mode,
	cloudflareAccountId: "acct-1",
	cloudflareConnectionId: "cloudflare",
	portalHostnames: ["mcp.example.com"],
	directAccessExceptions: [],
});

let cleanup: (() => void) | undefined;
afterEach(() => {
	cleanup?.();
	vi.clearAllMocks();
});

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<NetworkBoundarySection organizationId={ORG} canManage />
			</QueryClientProvider>,
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	cleanup = () => {
		act(() => root.unmount());
		host.remove();
	};
}
const button = (text: string) =>
	[...document.querySelectorAll("button")].find((b) =>
		b.textContent?.includes(text),
	) as HTMLButtonElement;
const click = async (el: HTMLElement) => {
	await act(async () => {
		el.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
};

describe("NetworkBoundarySection", () => {
	it("loads the saved config, saves observe-only, and confirms before portal-only", async () => {
		api.getConfig.mockResolvedValue({ config: config("observe_only") });
		api.configure.mockImplementation(async (input) => ({
			config: input.config,
		}));
		await mount();

		expect(api.getConfig.mock.calls[0]![0]).toEqual({ organizationId: ORG });
		expect(document.body.textContent).toContain("Current mode: Observe-only");
		expect(
			(
				document.querySelector(
					'[aria-label="Cloudflare account ID"]',
				) as HTMLInputElement
			).value,
		).toBe("acct-1");

		await click(button("Save (observe-only)"));
		expect(api.configure).toHaveBeenCalledTimes(1);
		expect(api.configure.mock.calls[0]![0]).toEqual({
			organizationId: ORG,
			config: config("observe_only"),
		});

		// Portal-only waits for the confirm step.
		await click(button("Switch to portal-only"));
		expect(api.configure).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Switch to portal-only?");
		await click(button("Confirm portal-only"));
		expect(api.configure).toHaveBeenCalledTimes(2);
		expect(api.configure.mock.calls[1]![0].config.mode).toBe("portal_only");
	});

	it("lists findings from Reconcile", async () => {
		api.getConfig.mockResolvedValue({ config: config("observe_only") });
		api.reconcile.mockResolvedValue({
			mode: "observe_only",
			approvedDestinationCount: 2,
			counts: {
				approvedPortalRoute: 0,
				approvedServerDirect: 0,
				approvedServerPortalBypass: 0,
				approvedException: 0,
				unknownServer: 1,
			},
			findings: [
				{
					requestId: "r1",
					observedAt: "2026-12-10T00:00:00Z",
					destinationOrigin: "https://rogue.example.com",
					trafficSource: "device_client",
					classification: "unknown_server",
					disposition: "observe",
					approvedAppSlugs: [],
				},
			],
			enforcementPlan: {},
		});
		await mount();
		await click(button("Reconcile"));
		expect(api.reconcile).toHaveBeenCalledWith({
			organizationId: ORG,
			detections: [],
		});
		expect(document.body.textContent).toContain("https://rogue.example.com");
		expect(document.body.textContent).toContain("unknown server");
	});
});
