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

function labelledField(host: HTMLElement, label: string) {
	const element = [...host.querySelectorAll("label")].find(
		({ textContent }) => textContent === label,
	);
	return element?.control as HTMLTextAreaElement | null | undefined;
}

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
		labelledField(host, "Cloudflare Gateway records (JSON)");
	try {
		await render(false);
		expect(host.querySelector('[role="status"]')).not.toBeNull();
		expect(host.querySelector("input")).toBeNull();

		await act(async () => firstRead.reject(new Error("Unavailable")));
		await vi.waitFor(() => expect(button("Try again")).toBeDefined());
		await act(async () => button("Try again")?.click());
		await vi.waitFor(() => expect(detections()?.disabled).toBe(true));
		expect(button("Check traffic")?.disabled).toBe(true);
		expect(mocks.configure).not.toHaveBeenCalled();

		await render(true);
		expect(detections()?.disabled).toBe(false);
		await act(async () => button("Check traffic")?.click());
		await vi.waitFor(() => {
			const findings = [...host.querySelectorAll("li")].map(
				(item) => item.textContent,
			);
			expect(findings).toEqual(
				expect.arrayContaining([
					expect.stringMatching(/portal\.example\.test.*Allowed/i),
					expect.stringMatching(/observed\.example\.test.*Reported only/i),
				]),
			);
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
		const hostnames = labelledField(host, "Portal hostnames")!;
		expect(hostnames.value.split(/\s+/)).toEqual(saved.portalHostnames);

		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(hostnames, "");
			hostnames.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(button("Save as report only")?.disabled).toBe(true);

		await act(async () => button("Switch to portal only…")!.click());
		expect(mocks.configure).not.toHaveBeenCalled();
		await act(async () => button("Confirm portal only")!.click());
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
