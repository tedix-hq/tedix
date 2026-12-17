import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	OsBlueprintDefinitionSchema,
	type OsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { describe, expect, it } from "vite-plus/test";
import { planBlueprintApply } from "./blueprint-provisioning";

const ORGANIZATION_ID = "org-fiction-tenant";
const BLUEPRINT_ID = "7b4c9a10-2d3e-4f50-8a6b-1c2d3e4f5a6b";
const REVISION_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const INSTANCE_KEY = "pod-1";

/**
 * A small fictional blueprint: one app, a project with a parameter-bound
 * target, one milestone, two linked Work templates, a document template and
 * an unbound schedule. `{{teamName}}` placeholders sit in a plain string, an
 * array element and a nested object; `seats` is optional and unreferenced.
 */
function definition(): OsBlueprintDefinition {
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: "Board",
				manifest: { entry: "board.ts", capabilities: ["work:read"] },
			},
		],
		requirements: null,
		provisioning: {
			version: 1,
			parameters: {
				teamName: { type: "string", required: true },
				kickoff: { type: "string", required: true },
				seats: { type: "number", required: false },
			},
			project: {
				key: "pod",
				name: "{{teamName}} pod",
				targetAt: { parameter: "kickoff", offsetMinutes: 60 },
			},
			milestones: [{ key: "launch", title: "Launch {{teamName}}" }],
			workItems: [
				{
					key: "setup",
					title: "Set up {{teamName}}",
					description: "Stand up the {{teamName}} workspace.",
					doneWhen: "Workspace is usable",
				},
				{
					key: "review",
					title: "Review setup",
					description: "Check the setup results.",
					doneWhen: "Setup is reviewed",
					dependsOn: ["setup"],
					milestone: "launch",
					suggestedOwners: ["tedi-review"],
				},
			],
			documents: [
				{
					key: "brief",
					title: "{{teamName}} brief",
					text: "Notes for {{teamName}}.",
				},
			],
			schedules: [
				{
					key: "digest",
					name: "Weekly digest",
					cron: "0 9 * * 1",
					procedure: "Summarize the week",
					params: {
						label: "{{teamName}}",
						tags: ["fixed", "{{teamName}}"],
						nested: { owner: "{{teamName}}" },
					},
				},
			],
		},
	});
}

function planInput(
	overrides: {
		parameters?: Record<string, JsonValue>;
		definition?: OsBlueprintDefinition;
		instanceKey?: string;
	} = {},
) {
	return {
		organizationId: ORGANIZATION_ID,
		blueprintId: BLUEPRINT_ID,
		revisionId: REVISION_ID,
		instanceKey: INSTANCE_KEY,
		workspaceName: "Quokka Workspace",
		parameters: {
			teamName: "Quokka",
			kickoff: "2026-11-02T09:00:00.000Z",
			seats: 3,
		},
		definition: definition(),
		...overrides,
	};
}

describe("planBlueprintApply", () => {
	it("replays identically and isolates instances by instance key", async () => {
		const first = await planBlueprintApply(planInput());
		const replay = await planBlueprintApply(planInput());
		expect(replay.receipt).toEqual(first.receipt);

		const other = await planBlueprintApply(planInput({ instanceKey: "pod-2" }));
		expect(other.receipt.workspaceId).not.toBe(first.receipt.workspaceId);
		expect(other.receipt.planSha256).toBe(first.receipt.planSha256);
	});
});
