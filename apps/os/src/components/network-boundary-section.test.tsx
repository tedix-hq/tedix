import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { McpNetworkControlConfig } from "@tedix/api-contract/schemas/mcp-network-security";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { mcpNetworkConfigQueryOptions } from "@/lib/query-options/connections";
import { NetworkBoundarySection } from "./network-boundary-section";

const mocks = vi.hoisted(() => ({
	getConfig: vi.fn(),
	configure: vi.fn(),
	reconcile: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { mcpNetworkSecurity: mocks },
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.resetAllMocks());

it("loads the settings, retries a failed read, and describes the resulting findings", async () => {
	const firstRead = Promise.withResolvers<never>();
	mocks.getConfig.mockReturnValueOnce(firstRead.promise).mockResolvedValue({
		config: {
			provider: "cloudflare_one",
			mode: "observe_only",
			cloudflareAccountId: "test-account",
			cloudflareConnectionId: "cloudflare",
			portalHostnames: ["portal.example.test"],
			directAccessExceptions: [],
		},
	});
	mocks.reconcile.mockResolvedValue({
		approvedDestinationCount: 1,
		counts: { unknownServer: 1 },
		findings: [
			{
				requestId: "allowed",
				destinationOrigin: "https://portal.example.test",
				classification: "approved_portal_route",
				disposition: "allow",
			},
			{
				requestId: "reported",
				destinationOrigin: "https://observed.example.test",
				classification: "unknown_server",
				disposition: "observe",
			},
		],
	});

	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const button = (label: string) =>
		[...host.querySelectorAll("button")].find(
			(element) => element.textContent === label,
		);
	const render = (canManage: boolean) =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<NetworkBoundarySection
						organizationId="test-org"
						canManage={canManage}
					/>
				</QueryClientProvider>,
			),
		);
	const detections = () =>
		host.querySelector<HTMLTextAreaElement>(
			'textarea[aria-label="Gateway detections (JSON, optional)"]',
		);
	try {
		await render(false);
		expect(
			host.querySelector('[role="status"] [data-slot="skeleton"]'),
		).not.toBeNull();
		expect(host.querySelector("input")).toBeNull();

		await act(async () => firstRead.reject(new Error("Unavailable")));
		await vi.waitFor(() => expect(button("Retry")).toBeDefined());
		await act(async () => button("Retry")?.click());
		await vi.waitFor(() => expect(detections()?.disabled).toBe(true));
		expect(button("Reconcile")?.disabled).toBe(true);

		await render(true);
		expect(detections()?.disabled).toBe(false);
		await vi.waitFor(() => expect(button("Reconcile")?.disabled).toBe(false));
		expect(mocks.getConfig).toHaveBeenCalledTimes(2);
		expect(mocks.configure).not.toHaveBeenCalled();

		await act(async () => button("Reconcile")?.click());
		await vi.waitFor(() => {
			expect(
				[...host.querySelectorAll('[aria-label="Reconcile findings"] li')].map(
					(item) => item.textContent,
				),
			).toEqual([
				"https://portal.example.test — approved portal route (Allowed)",
				"https://observed.example.test — unknown server (Reported only)",
			]);
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("confirms portal-only using saved settings even when the form has unsaved edits", async () => {
	const saved: McpNetworkControlConfig = {
		provider: "cloudflare_one",
		mode: "observe_only",
		cloudflareAccountId: "test-account",
		cloudflareConnectionId: "test-connection",
		portalHostnames: ["portal.example.test", "backup.example.test"],
		directAccessExceptions: [
			{ hostname: "exception.example.test", reason: "Test exception" },
		],
	};
	mocks.getConfig.mockResolvedValue({ config: saved });
	mocks.configure.mockResolvedValue(undefined);

	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	client.setQueryData(mcpNetworkConfigQueryOptions("test-org").queryKey, {
		config: saved,
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(element) => element.textContent === label,
		);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<NetworkBoundarySection organizationId="test-org" canManage />
				</QueryClientProvider>,
			),
		);
		const hostnames = host.querySelector<HTMLTextAreaElement>(
			'[aria-label="Portal hostnames"]',
		)!;
		expect(hostnames.value).toBe(saved.portalHostnames.join("\n"));

		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(hostnames, "");
			hostnames.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(button("Save (observe-only)")?.disabled).toBe(true);

		await act(async () => button("Switch to portal-only…")!.click());
		await act(async () => button("Confirm portal-only")!.click());
		expect(mocks.configure).toHaveBeenCalledExactlyOnceWith({
			organizationId: "test-org",
			config: { ...saved, mode: "portal_only" },
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
