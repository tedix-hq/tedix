import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { routeTree } from "@/routeTree.gen";
import { workHomeSearch } from "@/lib/work-home-search";
import {
	WORK_VIEW_GROUPS,
	WORK_VIEWS,
	openableWorkViews,
	workViewHref,
	workViewsByGroup,
} from "./work-views";

const routePaths = new Set(
	Object.values(
		createRouter({ routeTree, context: { queryClient: new QueryClient() } })
			.routesById as unknown as Record<string, { fullPath: string }>,
	).map((route) => route.fullPath),
);

describe("Work views registry", () => {
	it("gives each view a unique id and a valid group", () => {
		expect(new Set(WORK_VIEWS.map((view) => view.id)).size).toBe(
			WORK_VIEWS.length,
		);
		for (const view of WORK_VIEWS) {
			expect(
				WORK_VIEW_GROUPS.some((group) => group.id === view.group),
				view.id,
			).toBe(true);
		}
	});

	it("points only at routes that exist and search the Work entry validates", () => {
		for (const view of WORK_VIEWS) {
			expect(routePaths, view.id).toContain(view.to);
			if (view.to === "/work")
				expect(workHomeSearch(view.search), view.id).toEqual(view.search);
		}
	});

	it("never promotes Feed or Deck into the secondary list", () => {
		expect(WORK_VIEWS.map(workViewHref)).not.toContain("/work?view=feed");
		expect(WORK_VIEWS.map(workViewHref)).not.toContain("/work?view=deck");
	});

	it("groups views in the declared order and drops empty groups", () => {
		const groups = workViewsByGroup();
		expect(groups.map((group) => group.id)).toEqual([
			"planning",
			"reviews",
			"operations",
			"history",
		]);
		expect(groups.flatMap((group) => group.views)).toHaveLength(
			WORK_VIEWS.length,
		);
	});

	it("offers an app view only when the organization has that app", () => {
		const ids = (entries: string[]) =>
			openableWorkViews(
				entries.map((entry) => ({
					gadget: { id: entry },
					manifest: { entry },
				})),
			).map((view) => view.id);
		const withoutApps = WORK_VIEWS.filter((view) => !view.requiresApp).map(
			(view) => view.id,
		);
		expect(ids([])).toEqual(withoutApps);
		expect(withoutApps).toEqual(
			expect.arrayContaining(["projects", "goals", "admission"]),
		);
		expect(ids(["tedix:app/outbound-review"])).toContain("outbound");
		expect(ids(["tedix:app/outbound-review"])).not.toContain("office");
		expect(
			ids([
				"tedix:app/agents",
				"tedix:app/office",
				"tedix:app/outbound-review",
			]),
		).toEqual(WORK_VIEWS.map((view) => view.id));
	});
});
