import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ListInboundClientInventoryResult } from "@tedix/api-contract/schemas/mcp-grant";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationInboundClientsSection } from "./organization-inbound-clients-section";

const { listInventory, update } = vi.hoisted(() => ({
	listInventory: vi.fn(),
	update: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		organizations: { listInboundClientInventory: listInventory, update },
	},
}));

it("saves the policy after editing it through the app lists and the add form", async () => {
	const inventory: ListInboundClientInventoryResult = {
		policy: {
			mode: "audit",
			entries: [
				{ mcpServerId: "server", clientId: "https://old.example/client.json" },
			],
		},
		policyInvalid: false,
		items: [
			{
				mcpServerId: "server",
				serverSlug: "connect",
				clientId: "registered-app",
				clientName: "Recent app",
				clientKind: "opaque",
				connectedPeople: 1,
				lastGrantedAt: null,
				lastAttempt: null,
				listed: false,
				allowedNow: true,
			},
		],
	};
	listInventory.mockResolvedValue(inventory);
	update.mockResolvedValue({});

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	function button(label: string) {
		const match = Array.from(host.querySelectorAll("button")).find(
			(button) =>
				(button.getAttribute("aria-label") ?? button.textContent?.trim()) ===
				label,
		);
		if (!match) throw new Error(`Missing button: ${label}`);
		return match;
	}

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationInboundClientsSection organizationId="org-example" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(button("Save outside app list").disabled).toBe(true),
		);
		await act(async () =>
			button("Remove https://old.example/client.json").click(),
		);
		await act(async () => button("Allow Recent app").click());

		const appId = host.querySelector<HTMLInputElement>(
			'input[aria-label="App ID or address"]',
		);
		if (!appId) throw new Error("Missing app ID field");
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(appId, " https://new.example/client.json ");
			appId.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Add to the list").click());
		expect(appId.value).toBe("");
		expect(update).not.toHaveBeenCalled();

		await act(async () => button("Save outside app list").click());
		expect(update).toHaveBeenCalledExactlyOnceWith({
			organizationId: "org-example",
			metadata: {
				mcpInboundClientPolicy: {
					mode: "audit",
					entries: [
						{
							mcpServerId: "server",
							clientId: "registered-app",
							expiresAt: expect.any(String),
						},
						{
							mcpServerId: "server",
							clientId: "https://new.example/client.json",
						},
					],
				},
			},
		});
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
