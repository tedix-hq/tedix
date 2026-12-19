import { describe, expect, it } from "vite-plus/test";
import type { JsonValue } from "../schemas/common";
import { tediObjectivesContract } from "./tedi-objectives";

const goalId = "00000000-0000-4000-8000-000000000001";
const validConfigs = {
	gateConfig: {
		autonomyLevel: "supervised",
		gateType: "first_n",
		graduationCriteria: { consecutiveSuccesses: 3, minComplexity: 2 },
	},
	budgetConfig: { maxTokens: 1_000, maxTimeMs: 30_000, maxActions: 10 },
};

describe("Goal contract inputs", () => {
	it.each([
		["create", { orgId: goalId, title: "Review project milestones" }],
		["update", { id: goalId, progress: { milestones: [{ done: true }] } }],
	] as const)(
		"%s accepts current payloads and bounds both configs",
		(name, base) => {
			const schema = tediObjectivesContract[name]["~orpc"].inputSchemas[0]!;
			const valid = { ...base, ...validConfigs };
			const oversized = { notes: "x".repeat(40 * 1024) };

			expect(schema.safeParse(valid).success).toBe(true);
			expect(
				schema.safeParse({ ...valid, gateConfig: oversized }).success,
			).toBe(false);
			expect(
				schema.safeParse({ ...valid, budgetConfig: oversized }).success,
			).toBe(false);
			const retiredCostLimit = schema.safeParse({
				...valid,
				budgetConfig: { maxCostCents: 100 },
			});
			expect(retiredCostLimit.error?.issues).toEqual([
				expect.objectContaining({
					path: ["budgetConfig"],
					message: expect.stringContaining("maxCostCents is no longer used"),
				}),
			]);
		},
	);

	it("rejects progress nested nine levels deep", () => {
		const schema = tediObjectivesContract.update["~orpc"].inputSchemas[0]!;
		let progress: JsonValue = null;
		for (let level = 0; level < 9; level++) progress = { next: progress };

		expect(schema.safeParse({ id: goalId, progress }).success).toBe(false);
	});
});
