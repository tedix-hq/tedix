import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";
import { BrainSharedKnowledge } from "./brain-shared-knowledge";

it("shows labelled skeleton rows while the report is pending", () => {
	const view = document.createElement("div");
	view.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			<BrainSharedKnowledge />
		</QueryClientProvider>,
	);

	expect(
		view.querySelector(
			'[role="status"][aria-label="Loading shared knowledge"]',
		),
	).not.toBeNull();
	expect(view.textContent).not.toContain("Loading shared knowledge…");
});

it("shows skill use and fact citations by owner, with directional peer runs", () => {
	const client = new QueryClient();
	client.setQueryData<unknown>(
		osQuery.flywheelHealth.getKnowledgeMarketReport.queryOptions({ input: {} })
			.queryKey,
		{
			window: { days: 14 },
			tedis: [
				{
					tediId: "owner",
					repute: {
						skillsUsedByOthers: 2,
						executionsByOthers: 7,
						factCitationsByOthers: 0,
					},
					localness: { selfShare: 0.75 },
				},
				{
					tediId: "peer",
					repute: {
						skillsUsedByOthers: 0,
						executionsByOthers: 0,
						factCitationsByOthers: 3,
					},
					localness: { selfShare: 0 },
				},
			],
			orgRollup: {
				pairFlows: [
					{ ownerTediId: "owner", userTediId: "peer", executions: 7 },
				],
			},
			caveats: ["Fact-citation scan truncated."],
		},
	);
	client.setQueryData<unknown>(tediNamesQueryOptions().queryKey, {
		data: [
			{ id: "owner", displayName: "Researcher" },
			{ id: "peer", name: "Writer" },
		],
	});
	const view = document.createElement("div");
	view.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<BrainSharedKnowledge />
		</QueryClientProvider>,
	);
	const rows = (label: string) =>
		Array.from(
			view.querySelectorAll(`table[aria-label="${label}"] tbody tr`),
			(row) =>
				Array.from(
					row.querySelectorAll("td > span:last-child"),
					(cell) => cell.textContent,
				),
		);

	expect(rows("Knowledge use by tedi")).toEqual([
		["Researcher", "2", "7", "0", "75%"],
		["Writer", "0", "0", "3", "0%"],
	]);
	expect(rows("Skill runs between tedis")).toEqual([
		["Researcher", "Writer", "7"],
	]);
	expect(view.textContent).toContain("Fact-citation scan truncated.");
});
