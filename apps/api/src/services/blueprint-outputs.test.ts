import { OsBlueprintOutputRequirementSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { describe, expect, it } from "vite-plus/test";
import { buildBlueprintOutputRows } from "./blueprint-outputs";

const workspace = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: "org_test",
	createdByKind: "user",
	createdById: "user_1",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
} as never;
const gadgets = [{ id: "g1", name: "Review" }] as never;

describe("blueprint sheet outputs", () => {
	it("seeds declared columns and starter rows", async () => {
		const requirement = OsBlueprintOutputRequirementSchema.parse({
			gadget: "Review",
			kind: "sheet",
			title: "Reviews",
			columns: ["Name", "Status"],
			rows: [["Ada", "open"]],
		});
		const { outputRevisions } = await buildBlueprintOutputRows(
			{ requirements: { outputs: [requirement] } } as never,
			workspace,
			gadgets,
		);
		const content = JSON.parse(String(outputRevisions[0]?.content));
		expect(content.columns).toEqual(["Name", "Status"]);
		expect(content.rows).toEqual([["Ada", "open"]]);
	});

	it("refuses columns on a non-sheet output", () => {
		expect(
			OsBlueprintOutputRequirementSchema.safeParse({
				gadget: "Review",
				kind: "document",
				title: "Doc",
				columns: ["A"],
			}).success,
		).toBe(false);
	});
});
