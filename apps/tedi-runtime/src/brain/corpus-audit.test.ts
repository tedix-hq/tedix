import { expect, test } from "bun:test";
import { auditRationaleCorpus } from "./corpus-audit.js";

test("corpus audit excludes invalid timestamps only from the age stats", async () => {
	const now = Date.now();
	const result = await auditRationaleCorpus({
		getRationaleChain: async () => ({
			data: [
				new Date(now - 8 * 86_400_000).toISOString(),
				"invalid",
				new Date(now - 2 * 86_400_000).toISOString(),
			].map((createdAt, index) => ({
				id: `record-${index}`,
				action: "Review",
				rationale: "Check the evidence.",
				category: "review",
				confidence: 1,
				outcome: null,
				outcomeStatus: "pending",
				createdAt,
			})),
		}),
	});

	expect(result.ageStats).toEqual({
		oldestDays: 8,
		newestDays: 2,
		medianAgeDays: 5,
	});
	expect(result.totalRecords).toBe(3);
	expect(result.outcomeDistribution.pending).toBe(3);
});
