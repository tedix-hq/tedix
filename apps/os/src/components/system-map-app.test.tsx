import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { SystemMapApp } from "./system-map-app";

vi.mock("@/lib/query-options/tedis", () => ({
	tediRosterQueryOptions: (limit: number) => ({ queryKey: ["tedis", limit] }),
}));
vi.mock("@/lib/query-options/skills", () => ({
	skillCatalogQueryOptions: (limit: number) => ({
		queryKey: ["skills", limit],
	}),
}));
vi.mock("@/lib/query-options/connections", () => ({
	connectionsOverviewQueryOptions: () => ({ queryKey: ["connections"] }),
}));
vi.mock("@/lib/query-options/workspaces", () => ({
	activeWorkspacesQueryOptions: () => ({ queryKey: ["workspaces"] }),
}));

function renderMap(skillCount: number) {
	const client = new QueryClient();
	const entries = Array.from({ length: 100 }, (_, index) => ({
		id: `skill-${index + 1}`,
		title: `Skill ${index + 1}`,
	}));
	client.setQueryData(["tedis", 100], {
		data: [{ id: "reader", name: "Reader", installedSkills: ["skill-101"] }],
		pagination: { hasMore: false },
	});
	client.setQueryData(["skills", 100], { entries, total: skillCount });
	client.setQueryData(["connections"], { rows: [], hasMore: false });
	client.setQueryData(["workspaces"], { items: [], truncated: false });
	return new DOMParser().parseFromString(
		renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<SystemMapApp config={{ version: 1, showSharedWorkspaces: false }} />
			</QueryClientProvider>,
		),
		"text/html",
	);
}

it("does not report missing or unused items when the referenced skill is on the next page", () => {
	const map = renderMap(101);
	expect(
		map.querySelector('[data-testid="system-map-tedi"]')?.textContent,
	).toContain("Reader");
	expect(map.body.textContent).toContain("only part of your team’s setup");
	expect(map.querySelector('[data-testid="system-map-finding"]')).toBeNull();
	expect(map.body.textContent).not.toContain("no longer exists");
});

it("still reports a missing skill when the full catalog has exactly 100 skills", () => {
	const map = renderMap(100);
	expect(
		map.querySelector('[data-testid="system-map-finding"]')?.textContent,
	).toContain("Reader lists the skill “skill-101”, which no longer exists.");
});
