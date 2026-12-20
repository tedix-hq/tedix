import type { FactoryScoreboardEntry } from "@tedix/api-contract/contracts/projects";
import { expect, test } from "vite-plus/test";
import {
	factoryFailureHref,
	factoryStatus,
	factoryStatusFilterOptions,
	filterFactoriesByStatus,
	groupFactories,
	isIdleTemplate,
} from "./work-portfolio-factory-helpers";

function factory(
	overrides: Partial<FactoryScoreboardEntry> = {},
): FactoryScoreboardEntry {
	return {
		kind: "skill_loop",
		id: "skill-id",
		name: "Scheduled skill",
		tediId: "tedi-id",
		tediName: "First tedi",
		cron: null,
		runs: 0,
		succeeded: 0,
		lastRunAt: null,
		outputs: 0,
		workClosed: 0,
		lastResult: null,
		paused: false,
		idle: false,
		verdict: null,
		verdictReason: null,
		slug: null,
		...overrides,
	};
}

test("the portfolio groups active factories in server order after filtering by status", () => {
	const failing = factory({ verdict: "failing" });
	const healthy = factory({ id: "healthy", verdict: "healthy" });
	const unassigned = factory({
		id: "unassigned",
		tediId: null,
		tediName: null,
		verdict: "not_firing",
	});
	const anotherFailure = factory({ id: "another-failure", verdict: "failing" });
	const unusedTemplate = factory({ id: "template", kind: "blueprint" });
	const rows = [failing, healthy, unassigned, anotherFailure, unusedTemplate];
	const active = rows.filter((row) => !isIdleTemplate(row));

	expect(active).toEqual([failing, healthy, unassigned, anotherFailure]);
	expect(factoryStatusFilterOptions(active).map(({ value }) => value)).toEqual([
		"all",
		"problems",
		"failing",
		"not_firing",
	]);
	expect(groupFactories(filterFactoriesByStatus(active, "problems"))).toEqual([
		{ tedi: "First tedi", factories: [failing, anotherFailure] },
		{ tedi: "No tedi", factories: [unassigned] },
	]);
});

test("a health verdict takes precedence and a failed run links to that run", () => {
	const runId = "e73d5964-5538-4b57-9a0a-a925d1a17c1e";
	const failing = factory({
		verdict: "failing",
		verdictReason: `Run ${runId} failed`,
		paused: true,
	});

	expect(factoryStatus(failing)?.variant).toBe("error");
	expect(factoryStatus(factory({ paused: true }))?.variant).toBe("outline");
	expect(factoryFailureHref(failing)).toBe(`/work/runs/${runId}`);
	expect(factoryFailureHref(factory({ verdict: "not_firing" }))).toBe(
		"/skills/skill-id/runs",
	);
});
