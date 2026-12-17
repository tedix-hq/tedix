import { describe, expect, it } from "bun:test";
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

	expect(decisions).toEqual([
		{ ...candidate, decision: entry.decision, because: "" },
	]);
	expect(decisionLog(decisions).map(({ count }) => count)).toEqual([1]);
});

describe("syncSource", () => {
	/** Runs the Code Mode program against an in-memory board as one person. */
	async function run(
		source: string,
		rows: any[] | { ok: false; error: string },
		me: { id: string; name: string } | null = {
			id: "Uaaaaaaa1xyz",
			name: "Ada Lovelace",
		},
	) {
		const calls: string[] = [];
		const written: string[] = [];
		const work = {
			list_work_items: async (input: { titleContains: string }) => {
				calls.push(`list:${input.titleContains}`);
				return Array.isArray(rows) ? { data: rows } : rows;
			},
			update_work_item_specification: async (input: {
				id: string;
				description: string;
			}) => {
				calls.push(`update:${input.id}`);
				written.push(input.description);
				return {};
			},
			create_work_items: async (input: {
				sourceIntentId: string;
				description: string;
			}) => {
				calls.push(`create:${input.sourceIntentId}`);
				written.push(input.description);
				return { id: "new" };
			},
		};
		const user = {
			get_mine: async () => me,
		};
		const program = new Function(
			"work",
			"organizations",
			`return (${source})();`,
		);
		return { result: await program(work, user), calls, written };
	}
	const want = {
		title: CATEGORIES.friction.title,
		intent: CATEGORIES.friction.intent,
		intro: categoryIntro("friction"),
		section: "Source: 2 local sessions.\n\n1. Failing: x",
		projectId: "11111111-2222-4333-8444-555555555555",
		create: true,
	};
	const existing = {
		id: "w-1",
		title: want.title,
		sourceIntentId: want.intent,
		disposition: "proposed",
	};

	it("writes only the caller's own section and keeps everyone else's", async () => {
		const other = `${want.intro}\n\n## Grace Hopper (Ubbbbbbb)\nSource: 9 local sessions.\n\n1. Failing: y`;
		const first = await run(syncSource(want), [
			{ ...existing, description: other },
		]);
		expect(first.result).toEqual({ id: "w-1", action: "updated" });
		expect(first.written[0]).toContain("## Grace Hopper (Ubbbbbbb)\nSource: 9");
		expect(first.written[0]).toContain(
			"## Ada Lovelace (Uaaaaaaa)\nSource: 2 local sessions.",
		);
		// A re-run with the same list changes nothing.
		expect(
			(
				await run(syncSource(want), [
					{ ...existing, description: first.written[0] },
				])
			).result,
		).toEqual({ id: "w-1", action: "unchanged" });
		// Another person's run never touches this person's section.
		const second = await run(
			syncSource({ ...want, section: "Source: 3\n\n1. Failing: z" }),
			[{ ...existing, description: first.written[0] }],
			{ id: "Ubbbbbbb9", name: "Grace Hopper" },
		);
		expect(second.written[0]).toContain(
			"## Ada Lovelace (Uaaaaaaa)\nSource: 2",
		);
		expect(second.written[0]).toContain(
			"## Grace Hopper (Ubbbbbbb)\nSource: 3",
		);
		expect(second.written[0]).not.toContain("Failing: y");
	});
});
