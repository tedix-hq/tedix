import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { MembershipReconciliationSummary } from "./membership-reconciliation-summary";

const readMembership = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/admin", () => ({
	membershipReconciliationQueryOptions: ({
		organizationId,
	}: {
		organizationId: string;
	}) => ({
		queryKey: ["membership-reconciliation", organizationId],
		queryFn: readMembership,
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows three stat placeholders while loading and recovers from a failed read via Retry", async () => {
	const read = Promise.withResolvers<never>();
	readMembership.mockReturnValueOnce(read.promise).mockResolvedValueOnce({
		matchedCount: 7,
		divergences: [],
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MembershipReconciliationSummary organizationId="test-org" />
				</QueryClientProvider>,
			);
		});
		const loading = container.querySelector(
			'[role="status"][aria-label="Checking membership"]',
		);
		expect(loading?.children).toHaveLength(3);
		expect(loading?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(6);

		await act(async () => read.reject(new Error("Membership read failed")));
		const retry = await vi.waitFor(() => {
			const button = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			expect(button).toBeDefined();
			return button;
		});
		expect(readMembership).toHaveBeenCalledTimes(1);
		await act(async () => retry?.click());
		await vi.waitFor(() => {
			expect(container.textContent).toContain(
				"No differences found: 7 matched.",
			);
		});
		expect(readMembership).toHaveBeenCalledTimes(2);
		expect(container.textContent).not.toContain("Membership check unavailable");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	}
});
