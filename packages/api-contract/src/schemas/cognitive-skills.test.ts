import { describe, expect, it } from "vite-plus/test";
import { ProposeWorkflowImprovementInputSchema } from "@tedix/api-contract/schemas/cognitive-skills";

const valid = {
	baselineRunId: "run-1",
	reason: "Faster",
	content: "# Skill",
	files: { "scripts/workflow.ts": "export {};" },
};

describe("ProposeWorkflowImprovementInputSchema", () => {
	it("accepts a proposal at every limit", () => {
		const files: Record<string, string> = {
			"scripts/workflow.ts": "x".repeat(500_000),
		};
		for (let i = 1; i < 50; i++) files[`f${i}`] = "";
		expect(
			ProposeWorkflowImprovementInputSchema.safeParse({
				...valid,
				content: "x".repeat(200_000),
				files,
				description: "x".repeat(2000),
				summary: "x".repeat(2000),
				tags: Array.from({ length: 20 }, () => "x".repeat(64)),
			}).success,
		).toBe(true);
	});

	it.each([
		["content", { content: "x".repeat(200_001) }],
		[
			"file size",
			{ files: { ...valid.files, "scripts/workflow.ts": "x".repeat(500_001) } },
		],
		[
			"file count",
			{
				files: {
					...valid.files,
					...Object.fromEntries(
						Array.from({ length: 50 }, (_, i) => [`f${i}`, ""]),
					),
				},
			},
		],
		["file path", { files: { ...valid.files, ["p".repeat(301)]: "" } }],
		["description", { description: "x".repeat(2001) }],
		["summary", { summary: "x".repeat(2001) }],
		["tag count", { tags: Array.from({ length: 21 }, () => "t") }],
		["tag length", { tags: ["x".repeat(65)] }],
	])("rejects an oversized %s", (_name, override) => {
		expect(
			ProposeWorkflowImprovementInputSchema.safeParse({
				...valid,
				...override,
			}).success,
		).toBe(false);
	});
});
