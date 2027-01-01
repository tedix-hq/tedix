import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceStandingAccess } from "./workspace-standing-access";

const api = vi.hoisted(() => ({
	reviewStandingAccess: vi.fn(),
	revokeStandingAccess: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { osWorkspaces: { resources: api } } }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: { role: "owner" } } }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("reviews the configured actions before confirming once and withdrawing the grant", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const review = {
		account: "Shared account",
		review: "reviewed",
		actions: [{ tool: "add_draft", label: "Add a draft" }],
	};
	api.reviewStandingAccess
		.mockResolvedValueOnce(review)
		.mockResolvedValueOnce({
			...review,
			actions: [{ ...review.actions[0], grantId: "grant" }],
		})
		.mockResolvedValueOnce(review);
	const click = (name: string) =>
		act(async () => {
			const button = [...host.querySelectorAll("button")].find(
				(b) => b.textContent === name,
			);
			expect(button).toBeDefined();
			button!.click();
		});
	try {
		act(() =>
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<WorkspaceStandingAccess
						workspaceId="workspace"
						resourceId="account"
					/>
				</QueryClientProvider>,
			),
		);
		expect(api.reviewStandingAccess).not.toHaveBeenCalled();
		await click("Review automatic actions");
		expect(host.textContent).toContain("Add a draft");
		expect(api.reviewStandingAccess).toHaveBeenCalledExactlyOnceWith({
			workspaceId: "workspace",
			resourceId: "account",
		});
		await click("Allow these actions");
		expect(api.reviewStandingAccess).toHaveBeenLastCalledWith({
			workspaceId: "workspace",
			resourceId: "account",
			tools: ["add_draft"],
			expectedReview: "reviewed",
		});
		await click("Withdraw permission");
		expect(api.revokeStandingAccess).toHaveBeenCalledExactlyOnceWith({
			workspaceId: "workspace",
			grantId: "grant",
		});
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
