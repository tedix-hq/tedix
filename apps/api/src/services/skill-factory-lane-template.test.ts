import { SkillWorkshopProposeInputSchema } from "@tedix/api-contract/schemas/cognitive-skills";
import { expect, it } from "vite-plus/test";

it("rejects write tools in deterministic gather steps", () => {
	expect(() =>
		SkillWorkshopProposeInputSchema.parse({
			slug: "dependency-refresh",
			template: "factory-lane",
			params: {
				ownerTediId: "8d0f3a52-1c7e-4e55-9a0d-5c1f0b6f2a11",
				gatherSteps: [
					{
						name: "write",
						tool: "work_item_create",
						args: { projectId: "11111111-1111-4111-8111-111111111111" },
					},
				],
				prompt: "Review dependency updates.",
				cycleKey: "2026-10-27",
				maxProposals: 2,
			},
		}),
	).toThrow();
});
