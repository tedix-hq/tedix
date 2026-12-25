import { expect, it } from "vite-plus/test";
import { workHomeSearch, workHref } from "@/lib/work-home-search";
import { insightWindow } from "./work-insights";

it("reopens a saved Insights scope and includes the whole final UTC day", () => {
	const project = "fa774221-d865-430c-be98-969ec3d01ffe";
	const search = workHomeSearch({
		tab: "insights",
		period: "custom",
		from: "2026-12-24",
		until: "2026-12-25",
		metric: "work.completed",
		actor: "agent",
		project,
	});
	const restored = workHomeSearch(
		Object.fromEntries(
			new URL(workHref(search), "https://example.org").searchParams,
		),
	);
	expect(restored).toMatchObject({
		tab: "insights",
		metric: "work.completed",
		actor: "agent",
		project,
	});
	expect(insightWindow(restored, 0)).toEqual({
		from: "2026-12-24T00:00:00.000Z",
		until: "2026-12-26T00:00:00.000Z",
	});
	expect(insightWindow({ ...restored, from: "2026-10-01" }, 0)).toBeNull();
});

it("never silently substitutes a day for a missing or stale last visit", () => {
	const now = Date.parse("2026-12-25T05:30:00Z");
	const search = workHomeSearch({ tab: "insights", period: "visit" });
	expect(insightWindow(search, now)).toBeNull();
	expect(insightWindow(search, now, now - 33 * 86400000)).toBeNull();
	expect(insightWindow(search, now, now - 60000)?.from).toBe(
		"2026-12-25T05:29:00.000Z",
	);
});
