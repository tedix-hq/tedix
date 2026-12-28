import { describe, expect, it } from "vite-plus/test";
import { WorkspaceSkillDraftInputSchema } from "@tedix/api-contract/schemas/cognitive";
import {
	ProposeWorkflowImprovementInputSchema,
	SkillWorkshopReviseInputSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";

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

describe("skill files", () => {
	it.each([
		["a proposed workflow", ProposeWorkflowImprovementInputSchema, proposal],
		["a revised proposal", SkillWorkshopReviseInputSchema, { id: "skill-1" }],
		[
			"a Workspace draft",
			WorkspaceSkillDraftInputSchema,
			{
				workspaceId: "6d2c1f5e-6f0b-4b5e-9d39-1f2a3b4c5d6e",
				resourceId: "0e9d8c7b-6a5f-4e3d-8c2b-1a0f9e8d7c6b",
				requestId: "7b1f0c52-3a4d-4e6f-9a8b-2c3d4e5f6a7b",
				expectedSourceRevision: 1,
				content: "# Draft",
				reason: "Clearer steps",
			},
		],
	])("refuses a second SKILL.md in %s", (_name, schema, input) => {
		const save = (extra: Record<string, string>) =>
			schema.safeParse({ ...input, files: { [workflow]: "", ...extra } });
		expect(save({}).success).toBe(true);
		expect(save({ "SKILL.md": "# Other" }).success).toBe(false);
	});
});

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
