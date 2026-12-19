import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { RankedTable } from "./cost-drilldown-panel";
import { CostLedgerTable } from "./cost-ledger-table";

it("shows one full-width empty row when there are no model costs", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<RankedTable title="Cost by model" nameHeader="Model" rows={[]} />,
	);

	const rows = container.querySelectorAll("table tbody > tr");
	expect(rows).toHaveLength(1);
	const cells = rows[0]?.querySelectorAll("td");
	expect(cells).toHaveLength(1);
	const cell = cells?.[0];
	expect(cell?.textContent).toBe("No model cost in this period");
	expect(cell?.getAttribute("colspan")).toBe("3");
});

it("shows a busy skeleton instead of text while recent calls load", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			<CostLedgerTable organizationId="org_example" period="7d" />
		</QueryClientProvider>,
	);

	const status = container.querySelector('[role="status"]');
	expect(status?.getAttribute("aria-busy")).toBe("true");
	expect(status?.getAttribute("aria-label")).toBe("Loading recent calls");
	expect(container.textContent).not.toContain("Loading recent calls…");
});

it("keeps Retry busy until the failed calls load resolves to an empty period", async () => {
	const retry = Promise.withResolvers<{ rows: [] }>();
	const load = vi
		.fn()
		.mockRejectedValueOnce(new Error("Unavailable"))
		.mockReturnValueOnce(retry.promise);
	const billing = await import("@/lib/query-options/billing");
	const options = billing.costLedgerQueryOptions("org_example", "7d");
	const ledger = vi.spyOn(billing, "costLedgerQueryOptions").mockReturnValue({
		...options,
		queryFn: load,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		root.render(
			<QueryClientProvider client={client}>
				<CostLedgerTable organizationId="org_example" period="7d" />
			</QueryClientProvider>,
		);
		const button = await vi.waitFor(() => {
			const retryButton = Array.from(container.querySelectorAll("button")).find(
				(button) => button.textContent === "Retry",
			);
			expect(retryButton).toBeDefined();
			return retryButton!;
		});
		button.click();
		await vi.waitFor(() => {
			expect(container.contains(button)).toBe(true);
			expect(button.disabled).toBe(true);
			expect(button.textContent).toBe("Trying again…");
		});
		retry.resolve({ rows: [] });
		await vi.waitFor(() => {
			expect(
				container.querySelector('[data-slot="empty"][data-appearance="inline"]')
					?.textContent,
			).toBe("No calls in this period.");
		});
	} finally {
		root.unmount();
		client.clear();
		ledger.mockRestore();
	}
});
