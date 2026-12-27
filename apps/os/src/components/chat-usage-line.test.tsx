import type { CreditAllowance } from "@tedix/api-contract/schemas/billing-credits";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import { ConversationUsageRing } from "./chat-usage-line";

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		isSuccess: true,
		data: {
			authority: { permissions: [] },
			panelAccess: { myCredits: true, agentSessions: false },
		},
	}),
}));

it("shows usage and renewal in chat for a member without a credit cap or billing access", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-19T00:00:00Z"));
	const allowance: CreditAllowance = {
		accountStatus: "active",
		periodStart: "2026-11-18T00:00:00.000Z",
		periodEnd: "2026-12-18T00:00:00.000Z",
		usedCredits: 42,
		capCredits: null,
		remainingCredits: null,
	};
	const client = new QueryClient();
	client.setQueryData(myCreditsQueryOptions().queryKey, allowance);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ConversationUsageRing conversationId="chat" settledRunCount={0} />
				</QueryClientProvider>,
			);
		});
		const trigger = host.querySelector<HTMLButtonElement>(
			'button[aria-label^="Your credits"]',
		);
		expect(trigger).not.toBeNull();
		await act(async () => trigger?.click());
		const panel = document.querySelector('[role="dialog"]');
		expect(panel?.textContent).toContain("42 credits used, no monthly cap");
		expect(panel?.textContent).toContain("Period ended December 18, 2026");
		expect(panel?.querySelector('[role="meter"]')).toBeNull();
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	}
});
