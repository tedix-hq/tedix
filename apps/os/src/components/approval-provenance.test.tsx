import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { ApprovalProvenanceHistory } from "./approval-provenance";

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
