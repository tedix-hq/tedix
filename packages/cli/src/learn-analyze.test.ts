import { expect, it, mock } from "bun:test";
import { CATEGORIES, categoryIntro, syncSource } from "./learn-analyze";
import { decisionLog, extractDecisions } from "./learn-analyze-decisions";
import { errorLine } from "./learn-analyze-signals";

it("summarizes a 200 KB dotted error line in under 100 ms", () => {
	const line = "a.".repeat(100_000);
	const start = performance.now();
	const summary = errorLine(line);
	const elapsed = performance.now() - start;

	expect(summary).toStartWith("a.a.a.");
	expect(elapsed).toBeLessThan(100);
});

it("counts a repeated model index once in the decision log", async () => {
	const candidate = {
		text: "Let's use D1 batches",
		session: "session-1",
		at: "2026-01-01T00:00:00Z",
	};
	const entry = { i: 1, decision: "Use D1 batches" };
	const decisions = await extractDecisions([candidate], async () =>
		JSON.stringify([entry, entry]),
	);

	expect(decisionLog(decisions).map(({ count }) => count)).toEqual([1]);
});

it("syncs each caller's section without overwriting another caller or rewriting on replay", async () => {
	const ada = { id: "Uaaaaaaa1xyz", name: "Ada Lovelace" };
	const grace = { id: "Ubbbbbbb9", name: "Grace Hopper" };
	const oldGraceSection =
		"## Grace Hopper (Ubbbbbbb)\nSource: 9\n\n1. Failing: y";
	const adaReport = "Source: 2\n\n1. Failing: x";
	const want = {
		title: CATEGORIES.friction.title,
		intent: CATEGORIES.friction.intent,
		intro: categoryIntro("friction"),
		projectId: "11111111-2222-4333-8444-555555555555",
		create: true,
	};
	const existing = {
		id: "w-1",
		title: want.title,
		sourceIntentId: want.intent,
		disposition: "proposed",
		description: `${want.intro}\n\n${oldGraceSection}`,
	};
	const work = {
		list_work_items: () => ({ data: [existing] }),
		update_work_item_specification: mock(
			(input: { id: string; description: string }) => {
				expect(input.id).toBe(existing.id);
				existing.description = input.description;
			},
		),
	};
	function sync(me: typeof ada, section: string) {
		const source = syncSource({ ...want, section });
		return new Function("work", "organizations", `return (${source})();`)(
			work,
			{ get_mine: () => me },
		);
	}

	expect(await sync(ada, adaReport)).toEqual({
		id: existing.id,
		action: "updated",
	});
	expect(existing.description).toContain(oldGraceSection);
	expect(await sync(ada, adaReport)).toEqual({
		id: existing.id,
		action: "unchanged",
	});
	expect(work.update_work_item_specification).toHaveBeenCalledTimes(1);

	const graceReport = "Source: 3\n\n1. Failing: z";
	await sync(grace, graceReport);
	expect(existing.description).toContain(
		`## Ada Lovelace (Uaaaaaaa)\n${adaReport}`,
	);
	expect(existing.description).toContain(
		`## Grace Hopper (Ubbbbbbb)\n${graceReport}`,
	);
	expect(existing.description).not.toContain("Failing: y");
});
