import { describe, expect, test } from "vite-plus/test";
import { SetPayAsYouGoInputSchema } from "./billing-credits";
import { HistoricalExposureInputSchema } from "./billing-historical-exposure";

describe("Tedix credit schemas", () => {
	test("requires a monthly cap to turn on pay-as-you-go", () => {
		expect(() =>
			SetPayAsYouGoInputSchema.parse({ enabled: true, monthlyCapMicros: null }),
		).toThrow();
		expect(
			SetPayAsYouGoInputSchema.parse({
				enabled: false,
				monthlyCapMicros: null,
			}),
		).toEqual({ enabled: false, monthlyCapMicros: null });
	});
});

describe("historical record strict inputs", () => {
	const input = {
		tediId: "00000000-0000-4000-8000-000000000001",
		operationId: "audit",
		rootObjectId: "a".repeat(64),
		targetPath: [],
		objectId: "a".repeat(64),
		expectedGeneration: 1,
		snapshotId: "b".repeat(64),
		sourceHash: "c".repeat(64),
	};
	test("rejects caller-supplied human attribution, costs, unknown hashes and provider facts", () => {
		expect(HistoricalExposureInputSchema.safeParse(input).success).toBe(true);
		for (const extra of [
			{ approverId: "human" },
			{ costMicros: 0 },
			{ manifestHash: "d".repeat(64) },
			{ usage: 0 },
			{ providerRows: [] },
		])
			expect(
				HistoricalExposureInputSchema.safeParse({ ...input, ...extra }).success,
			).toBe(false);
		expect(
			HistoricalExposureInputSchema.safeParse({
				...input,
				sourceHash: "unknown",
			}).success,
		).toBe(false);
	});
});
