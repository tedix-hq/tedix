import { expect, spyOn, test } from "bun:test";
import { runMemoryExpertise } from "./memory-expertise";
import { parseOptions } from "./options";

test("memory expertise groups named people and tedis with evidence in text and JSON", async () => {
	const tedis = {
		list_tedis: ({ offset }: { offset: number }) => ({
			data: [
				{ id: offset ? "second" : "first", name: offset ? "Ledger" : "Writer" },
			],
			pagination: { hasMore: !offset },
		}),
	};
	const memory = {
		expertise_memory_graph: (input: { tediId: string }) => {
			expect(input).not.toHaveProperty("domain");
			return {
				expertise: [
					{
						domainName:
							input.tediId === "second" ? "Billing plans" : "Release notes",
						expertiseLevel: "familiar",
						factCount: 6,
					},
				],
			};
		},
	};
	const work = {
		list_work_items: (input: {
			titleContains: string;
			disposition: string;
		}) => {
			expect(input.titleContains).toBe("billing plans");
			expect(input.disposition).toBe("completed");
			return {
				data: [
					{
						id: "work-1",
						orgId: "test-org",
						title: "Review billing plans",
						accountableOwnerId: "person-1",
						accountableOwnerType: "user",
					},
				],
			};
		},
	};
	const members = {
		list_members: () => ({
			data: [{ id: "member-1", userId: "person-1", name: "Sam" }],
		}),
	};
	const client = {
		runCode: async (source: string) => ({
			result: await new Function(
				"tedis",
				"memory",
				"work",
				"organizations",
				`return (${source})();`,
			)(tedis, memory, work, members),
		}),
	};
	const output = spyOn(console, "log").mockImplementation(() => {});
	try {
		const { command, options } = parseOptions([
			"-w",
			"connect",
			"memory",
			"expertise",
			"billing plans",
			"--json",
		]);
		expect(command).toBe("memory");
		const ctx = {
			client,
			positionals: options.positionals ?? [],
			json: options.json,
		};
		expect(await runMemoryExpertise(ctx)).toBe(0);
		expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual({
			topic: "billing plans",
			matches: [
				{
					kind: "tedi",
					id: "second",
					name: "Ledger",
					evidence: [
						{
							kind: "memory",
							domain: "Billing plans",
							level: "familiar",
							factCount: 6,
						},
					],
				},
				{
					kind: "person",
					id: "person-1",
					name: "Sam",
					evidence: [
						{
							kind: "completed-work",
							workItemId: "work-1",
							title: "Review billing plans",
						},
					],
				},
			],
		});
		output.mockClear();
		expect(await runMemoryExpertise({ ...ctx, json: false })).toBe(0);
		expect(output.mock.calls.flat()).toEqual([
			"Ledger (tedi)",
			"  - Memory domain “Billing plans”, familiar (6 facts)",
			"Sam (person)",
			"  - Owned completed Work “Review billing plans” (/work/items/work-1)",
		]);
	} finally {
		output.mockRestore();
	}
});
