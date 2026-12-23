import { expect, test } from "bun:test";
import { z } from "zod";
import { classify, evaluateStrictness } from "./lint-contracts";

test("flags a new collection read whose union can silently drop filters", () => {
	const input = z.union([
		z.strictObject({ native: z.string() }),
		z.object({ id: z.string() }),
	]);
	const findings = evaluateStrictness(
		[
			{
				file: "example.ts",
				procedure: "example.list",
				method: "GET",
				strictness: classify(input),
			},
		],
		[],
	);
	expect(findings).toMatchObject([{ severity: "error" }]);
});
