import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MatchWorkRulesResult } from "@tedix/api-contract/schemas/work-rules";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkItemRulesSection } from "./work-item-rules-section";

const matchRules = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ osApi: { workItems: { matchRules } } }));

it("shows only the checks returned by the matcher for this Work Item", async () => {
	const workItemId = "11111111-1111-4111-8111-111111111111";
	matchRules.mockResolvedValue({
		workItemId,
		checked: 4,
		rules: [
			{
				id: "verify-imports",
				area: { id: "engineering", name: "Engineering" },
				appliesWhen: "Importing a spreadsheet",
				check: "Open the saved sheet and check its totals.",
				reasons: ["Work text contains spreadsheet"],
				sources: [{ label: "Import dropped totals", ref: "incident-1" }],
			},
		],
	} satisfies MatchWorkRulesResult);
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemRulesSection itemId={workItemId} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(host.querySelectorAll("ul > li")).toHaveLength(1),
		);
		expect(matchRules.mock.calls[0]?.[0]).toEqual({ id: workItemId });
		expect(host.textContent).toContain(
			"Open the saved sheet and check its totals.",
		);
		expect(host.textContent).toContain("Work text contains spreadsheet");
		expect(host.textContent).toContain("Import dropped totals · incident-1");
		matchRules.mockResolvedValue({ workItemId, checked: 4, rules: [] });
		await act(async () => {
			await client.refetchQueries();
		});
		await vi.waitFor(() => expect(host.childElementCount).toBe(0));
	} finally {
		act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
