import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { AgentRequestApprovalSettingsApp } from "./agent-request-approval-settings-app";

vi.mock("@/lib/api", () => ({
	osApi: { organizations: { get: vi.fn(), update: vi.fn() } },
}));

it("loads the saved approval policy and lets the owner turn it off and back on", async () => {
	const organizationId = "org";
	type Organization = Awaited<ReturnType<typeof osApi.organizations.get>>;
	let metadata: Organization["metadata"] = {
		agentRequestApprovals: { approver: "org_admin" },
	};
	const organization = () => ({ id: organizationId, metadata }) as Organization;
	const get = vi
		.mocked(osApi.organizations.get)
		.mockImplementation(async () => organization());
	const update = vi
		.mocked(osApi.organizations.update)
		.mockImplementation(async (input) => {
			metadata = {
				agentRequestApprovals: input.metadata?.agentRequestApprovals,
			};
			return organization();
		});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const control = () => host.querySelector<HTMLElement>('[role="switch"]');
	const expectChecked = (checked: boolean) =>
		vi.waitFor(() =>
			expect(control()?.getAttribute("aria-checked")).toBe(String(checked)),
		);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AgentRequestApprovalSettingsApp organizationId={organizationId} />
				</QueryClientProvider>,
			);
		});
		await expectChecked(true);
		expect(update).not.toHaveBeenCalled();

		for (const enabled of [false, true]) {
			await act(async () => control()?.click());
			await vi.waitFor(() => {
				expect(update).toHaveBeenLastCalledWith({
					organizationId,
					metadata: {
						agentRequestApprovals: enabled ? { approver: "org_admin" } : null,
					},
				});
				expect(client.isMutating()).toBe(0);
			});
			await expectChecked(enabled);
		}
		expect(get).toHaveBeenCalledTimes(3);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
