import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { JsonValueSchema } from "../schemas/common";
import {
	OsBlueprintAppUpdatePreviewSchema,
	OsBlueprintAppUpdateDraftInputSchema,
	OsBlueprintAppUpdateDraftResultSchema,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetRevisionSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	OsCollaborationDocumentTypeSchema,
	OsCollaborationProposalSchema,
	OsCollaborationProposalStatusSchema,
	OsCollaborationSourceKindSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputRevisionSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	revisionConflictErrors,
	listLimitSchema,
	workspaceIdInput,
	gadgetIdInput,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

const proposalIdInput = z.object({ proposalId: z.string().uuid() });

const proposalDecisionInput = proposalIdInput.extend({
	expectedSequence: z.number().int().nonnegative(),
	rationale: z
		.string()
		.trim()
		.min(1)
		.max(4000)
		.describe("Auditable reason for the acceptance, rejection, or merge"),
	evidenceRefs: z.array(z.string().min(1).max(1024)).max(100).default([]),
});

export const collaborationContract = oc.router({
	previewBlueprintAppUpdate: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/blueprint-update",
			summary: "Check for an update to one app from its blueprint",
			mcp: {
				tool: "preview_blueprint_app_update",
				renameFrom: "collaboration_preview_blueprint_app_update",
				scope: "mcp:apps.write",
			},
		})
		.input(gadgetIdInput)
		.output(OsBlueprintAppUpdatePreviewSchema),
	createBlueprintAppUpdate: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/blueprint-update",
			summary: "Prepare a draft of an app update from its blueprint",
			mcp: {
				hidden: true,
				retired: true,
				tool: "create_blueprint_app_update",
				renameFrom: "collaboration_create_blueprint_app_update",
				scope: "mcp:apps.write",
			},
		})
		.input(gadgetIdInput.extend(OsBlueprintAppUpdateDraftInputSchema.shape))
		.output(OsBlueprintAppUpdateDraftResultSchema),
	list: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/collaboration-proposals",
			summary: "List agent collaboration proposals for a Canvas workspace",
			description:
				"Lists durable proposal previews independently from the live collaborative draft. Filters are tenant-scoped and a preview is never canonical artifact content.",
			mcp: {
				tool: "list_os_collaboration_proposals",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			z.strictObject({
				...workspaceIdInput.shape,
				documentType: OsCollaborationDocumentTypeSchema.optional().describe(
					"Optional document-kind filter; omitted lists both apps and outputs",
				),
				documentId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Optional document filter; omitted lists the whole workspace",
					),
				sourceKind: OsCollaborationSourceKindSchema.optional(),
				sourceId: z.string().min(1).max(200).optional(),
				statuses: z
					.array(OsCollaborationProposalStatusSchema)
					.max(4)
					.optional()
					.describe("Optional lifecycle filter; omitted includes every status"),
				limit: listLimitSchema,
				offset: z.coerce
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe("Use nextOffset from the previous page"),
			}),
		)
		.output(
			z.object({
				items: z.array(
					OsCollaborationProposalSchema.extend({
						createdByName: z.string().nullable().optional(),
					}),
				),
				truncated: z.boolean(),
				nextOffset: z.number().int().nonnegative().nullable(),
			}),
		),
	get: oc
		.route({
			method: "GET",
			path: "/collaboration-proposals/{proposalId}",
			summary: "Get one agent collaboration proposal",
			mcp: {
				tool: "get_os_collaboration_proposal",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(proposalIdInput)
		.output(z.object({ proposal: OsCollaborationProposalSchema })),
	create: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/collaboration-proposals",
			summary: "Create an agent collaboration proposal",
			description:
				"Preferred assistant editing path for an existing workspace document. The claimed source must exactly match the authenticated workflow run or external-agent session; chat lineage is unsupported until it has an attested transport identity. Pins the proposal to the current immutable revision and records a non-canonical preview. Use updatePreview from the same producer to refine it, then let the workspace Review UI apply it after any live draft is saved.",
			mcp: {
				tool: "create_os_collaboration_proposal",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			workspaceIdInput.extend({
				documentType: OsCollaborationDocumentTypeSchema,
				documentId: z.string().uuid(),
				sourceKind: OsCollaborationSourceKindSchema,
				sourceId: z.string().min(1).max(512),
				content: JsonValueSchema,
			}),
		)
		.output(z.object({ proposal: OsCollaborationProposalSchema })),
	updatePreview: oc
		.route({
			method: "POST",
			path: "/collaboration-proposals/{proposalId}/preview",
			summary: "Advance an agent collaboration proposal preview",
			description:
				"Replaces the latest full preview and increments its streaming sequence under compare-and-swap. Only the server-attested producer of an open proposal can advance it; this never writes a canonical revision.",
			mcp: {
				tool: "update_os_collaboration_proposal_preview",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			proposalIdInput.extend({
				expectedSequence: z.number().int().nonnegative(),
				content: JsonValueSchema,
			}),
		)
		.output(z.object({ proposal: OsCollaborationProposalSchema })),
	accept: oc
		.errors({
			CONFLICT: {
				data: z.object({ reason: z.literal("stale_base") }).optional(),
			},
		})
		.route({
			method: "POST",
			path: "/collaboration-proposals/{proposalId}/accept",
			summary: "Accept and freeze an agent collaboration proposal",
			description:
				"Freezes the preview for review with rationale and evidence. A stale app proposal is refused with reason stale_base when its changed files overlap mainline changes since its base. Disjoint file changes are rebased onto the current revision before acceptance. Acceptance alone is not canonical; merge is a separate explicit operation.",
			mcp: {
				tool: "accept_os_collaboration_proposal",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(proposalDecisionInput)
		.output(z.object({ proposal: OsCollaborationProposalSchema })),
	reject: oc
		.route({
			method: "POST",
			path: "/collaboration-proposals/{proposalId}/reject",
			summary: "Reject an agent collaboration proposal",
			description:
				"Rejects an open or accepted proposal with an auditable rationale and evidence without changing canonical content.",
			mcp: {
				tool: "reject_os_collaboration_proposal",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(proposalDecisionInput)
		.output(z.object({ proposal: OsCollaborationProposalSchema })),
	merge: oc
		.errors(revisionConflictErrors)
		.route({
			method: "POST",
			path: "/collaboration-proposals/{proposalId}/merge",
			summary: "Merge an accepted collaboration proposal",
			description:
				"Appends the accepted preview as the next immutable gadget/output revision and settles the proposal in one D1 batch. A changed canonical base fails with a typed revision conflict; the live collaborative draft is never overwritten. This API does not inspect unsaved editor changes: applying from the workspace Review UI is preferred because it checks draft state. A direct merge can leave an edited live draft requiring version comparison.",
			mcp: {
				tool: "merge_os_collaboration_proposal",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(proposalDecisionInput)
		.output(
			z.object({
				proposal: OsCollaborationProposalSchema,
				revision: z.union([OsGadgetRevisionSchema, OsOutputRevisionSchema]),
			}),
		),
});
