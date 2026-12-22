import { describe, expect, it } from "vite-plus/test";
import { ProposeWorkflowImprovementInputSchema } from "@tedix/api-contract/schemas/cognitive-skills";

const workflow = "scripts/workflow.ts";
const path = "p".repeat(300);
const files = {
	[workflow]: "x".repeat(500_000),
	[path]: "",
	...Object.fromEntries(Array.from({ length: 48 }, (_, i) => [`f${i}`, ""])),
};
const tag = "x".repeat(64);
const proposal = {
	baselineRunId: "run-1",
	reason: "Faster",
	content: "x".repeat(200_000),
	files,
	description: "x".repeat(2000),
	summary: "x".repeat(2000),
	tags: Array<string>(20).fill(tag),
};

describe("ProposeWorkflowImprovementInputSchema", () => {
	it("preserves the proposal at the payload limits", () => {
		expect(ProposeWorkflowImprovementInputSchema.parse(proposal)).toEqual(
			proposal,
		);
	});

	it("rejects each oversized text field independently", () => {
		for (const field of ["content", "description", "summary"] as const) {
			const result = ProposeWorkflowImprovementInputSchema.safeParse({
				...proposal,
				[field]: proposal[field] + "x",
			});
			expect(result.success, field).toBe(false);
		}
	});

	it.each([
		["file size", { files: { ...files, [workflow]: files[workflow] + "x" } }],
		["file count", { files: { ...files, extra: "" } }],
		["file path", { files: { [workflow]: files[workflow], [path + "x"]: "" } }],
		["tag count", { tags: [...proposal.tags, "t"] }],
		["tag length", { tags: [tag + "x"] }],
	])("rejects an oversized %s", (_name, override) => {
		expect(
			ProposeWorkflowImprovementInputSchema.safeParse({
				...proposal,
				...override,
			}).success,
		).toBe(false);
	});
});
