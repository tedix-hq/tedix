import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { SkillFolderPathSchema } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import {
	SkillMoveToTediInputSchema,
	SkillMoveToTediResultSchema,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import { SkillWorkflowInputDataSchema } from "@tedix/api-contract/schemas/cognitive-skills";
import {
	StatelessDestructiveConfirmationShape,
	destructiveAuditReason,
} from "@tedix/api-contract/schemas/destructive-confirmation";
import { SkillEntrySchema } from "@tedix/api-contract/schemas/cognitive";

export function createSkillMoveProcedures() {
	return {
		move: oc
			.route({
				method: "POST",
				path: "/skills/move",
				tags: ["cognitive"],
				summary: "Move a skill within the catalog hierarchy",
			})
			.input(
				z.object({
					id: z.string(),
					folderPath: SkillFolderPathSchema.nullable().describe(
						"Destination catalog folder, or null for the catalog root. The immutable skill slug and URI are preserved.",
					),
				}),
			)
			.output(z.object({ entry: SkillEntrySchema })),

		moveToTedi: oc
			.route({
				method: "POST",
				path: "/skills/move-to-tedi",
				tags: ["cognitive"],
				summary: "Move a skill and its schedule to another tedi",
				description:
					"Transfers ownership of a skill to another active tedi in the same organization and moves its schedule with it (cron, enabled state, next run, revision and app bindings stay). Defaults to a dry run that reports every check: target active, no run in flight, the target's gateway access and the `tedi` namespace the skill's manifest declares, and owner consent that would not carry over. A real move is refused while any check fails. It writes one audit event naming the previous owner; moving the skill back with the returned rollback call reverses it.",
				mcp: {
					tool: "move_skill_to_tedi",
					kind: "write",
					scope: "mcp:skills.write",
					endpointScope: true,
					approvedMachineScopes: ["tedis:write"],
				},
			})
			.input(SkillMoveToTediInputSchema)
			.output(SkillMoveToTediResultSchema),
	};
}

export function createSkillWorkflowEventProcedures() {
	return {
		runWorkflowSendEvent: oc
			.route({
				description:
					"Send an event and its payload to a running skill workflow.",
				method: "POST",
				path: "/skills/run-workflow-send-event",
				tags: ["cognitive"],
				mcp: {
					tool: "send_skill_workflow_event",
					kind: "destructive",
					nameScopes: { send_skill_workflow_event: "mcp:skills" },
					scope: "mcp:skills.write",
					endpointScope: true,
					approvedMachineScopes: ["tedis:write"],
				},
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed workflow event",
					),
					runId: z.string().max(128),
					tediId: z.string().max(128).optional(),
					type: z
						.string()
						.min(1)
						.max(128)
						.describe(
							"Event type matched by step.waitForEvent (e.g. 'content-approved')",
						),
					payload: SkillWorkflowInputDataSchema.optional().describe(
						"Event payload, up to 64 KiB of serialized UTF-8 JSON",
					),
				}),
			)
			.output(z.object({ ok: z.boolean() })),
	};
}
