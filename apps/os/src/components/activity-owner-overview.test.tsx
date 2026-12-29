import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ProjectPortfolioEntry } from "@tedix/api-contract/contracts/projects";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { ActivityOwnerOverview } from "./activity-owner-overview";

it("shows readable health labels and shows when health has not been reported", () => {
	const areas = [
		{
			name: "Delivery",
			health: "on_track",
			status: "active",
			label: "On track",
		},
		{ name: "Review", health: "at_risk", status: "active", label: "At risk" },
		{
			name: "Planning",
			health: "off_track",
			status: "active",
			label: "Off track",
		},
		{ name: "Research", health: "paused", status: "active", label: "Paused" },
		{
			name: "Support",
			health: null,
			status: "active",
			label: "Support",
		},
	] as const;
	const client = new QueryClient();
	const data: ProjectPortfolioEntry[] = areas.map(
		({ name, health, status }) => ({
			project: {
				id: name.toLowerCase(),
				orgId: "test-org",
				key: name.toLowerCase(),
				name,
				description: null,
				status,
				leadTediId: null,
				ownerUserId: null,
				objectiveId: null,
				targetDate: null,
				metadata: null,
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: null,
				archivedAt: null,
				archivedFromStatus: null,
			},
			leadTediName: null,
			total: 5,
			byDisposition: { completed: 2, accepted: 1, proposed: 2 },
			next: null,
			health,
			lastActivityAt: null,
		}),
	);
	client.setQueryData(
		osQuery.projects.getPortfolio.queryOptions({ input: {} }).queryKey,
		{ data },
	);
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<ActivityOwnerOverview />
		</QueryClientProvider>,
	);
	client.clear();

	const rows = [...host.querySelectorAll('section[aria-label="By area"] li')];
	for (const [index, area] of areas.entries()) {
		const row = rows[index]!;
		expect(row.textContent).toContain(area.label);
		expect(row.textContent).toContain("2 of 3 tasks complete");
		const progress = row.querySelector('[role="progressbar"]');
		expect(progress?.getAttribute("aria-valuenow")).toBe("2");
		expect(progress?.getAttribute("aria-valuemax")).toBe("3");
	}
	expect(host.textContent).not.toContain("No health report");
});
