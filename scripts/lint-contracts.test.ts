import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { classify, evaluateStrictness } from "./lint-contracts";

const loose = z.object({ id: z.string() });
const strict = z.strictObject({ native: z.string() });

describe("contract input strictness", () => {
	test("rejects new loose union debt without a baseline entry", () => {
		const findings = evaluateStrictness(
			[
				{
					file: "example.ts",
					procedure: "example.list",
					method: "GET",
					strictness: classify(z.union([strict, loose])),
				},
			],
			[],
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toContain("new loose collection-read input");
	});
});
