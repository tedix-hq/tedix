import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import {
	ApprovalProvenanceDisclosure,
	ApprovalProvenanceHistory,
} from "./approval-provenance";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("labels each past decision badge Approved, Rejected, Cancelled or Expired", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	const statuses = ["approved", "rejected", "cancelled", "expired"] as const;
	for (const status of statuses) {
		client.setQueryData(
			osQuery.tediApprovals.list.queryOptions({
				input: { status, offset: 0, limit: 10 },
			}).queryKey,
			{
				data: [
					{ id: `${status}-id`, description: `A ${status} request`, status },
				],
				pagination: { limit: 10, offset: 0, total: 1, hasMore: false },
			} as never,
		);
	}
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ApprovalProvenanceHistory />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector<HTMLElement>("button")!.click());
		const badges = () =>
			Array.from(
				host.querySelectorAll(
					'[aria-label="Past runtime approval requests"] li',
				),
				(item) => item.querySelector("strong + *")?.textContent,
			);
		const labels = ["Approved", "Rejected", "Cancelled", "Expired"];
		for (const [index, status] of statuses.entries()) {
			if (index > 0) {
				await act(async () =>
					host
						.querySelector<HTMLElement>(
							`[aria-label="Show ${status} requests"]`,
						)!
						.click(),
				);
			}
			expect(badges()).toEqual([labels[index]]);
		}
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("shows plain-word receipt outcomes and keeps the JSON behind Raw receipt", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(
		osQuery.tediApprovals.getProvenance.queryOptions({
			input: {
				approvalRequestId: "approval-1",
				executionReceipts: { limit: 10, cursor: undefined },
			},
		}).queryKey,
		{
			approvalRequestId: "approval-1",
			executionReceipts: {
				nextCursor: null,
				records: [
					{
						id: "receipt-1",
						outcome: "succeeded",
						baselineFenceOutcome: "not_checked",
						executedAt: "2026-12-01T10:00:00.000Z",
						observedResult: {},
						observedError: null,
					},
				],
			},
		} as never,
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ApprovalProvenanceDisclosure approvalRequestId="approval-1" />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector<HTMLElement>("button")!.click());
		expect(host.textContent).toContain("Succeeded");
		expect(host.textContent).toContain("Baseline: Not checked");
		expect(host.textContent).not.toContain("not_checked");
		expect(host.textContent).not.toContain("observedResult");
		const raw = Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Raw receipt",
		)!;
		await act(async () => raw.click());
		expect(host.textContent).toContain("observedResult");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
