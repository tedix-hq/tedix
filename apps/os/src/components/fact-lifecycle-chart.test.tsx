import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { FactLifecycleChart } from "./fact-lifecycle-chart";

function renderChart(counts: {
	totalFacts: number;
	probationCount: number;
	goldCount: number;
}) {
	const client = new QueryClient();
	client.setQueryData(
		osQuery.flywheelHealth.factLifecycle.queryOptions({ input: {} }).queryKey,
		{ ...counts, tiers: [], confidenceHistogram: [] },
	);
	const view = document.createElement("div");
	view.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<FactLifecycleChart />
		</QueryClientProvider>,
	);
	return view;
}

it("shows zero Active facts and a zero-width fill when stage counts exceed the total", () => {
	const view = renderChart({ totalFacts: 3, probationCount: 2, goldCount: 2 });
	const active = Array.from(view.querySelectorAll("li")).find(
		(row) => row.firstElementChild?.textContent === "Active",
	);

	expect(active?.lastElementChild?.textContent).toBe("0");
	expect(active?.querySelector<HTMLElement>("[style]")?.style.width).toBe("0%");
});

it("shows the empty state instead of stage bars when there are no facts", () => {
	const view = renderChart({ totalFacts: 0, probationCount: 0, goldCount: 0 });

	expect(view.textContent).toContain("No facts yet");
	expect(view.querySelector("ul")).toBeNull();
});
