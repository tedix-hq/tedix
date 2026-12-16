import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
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
