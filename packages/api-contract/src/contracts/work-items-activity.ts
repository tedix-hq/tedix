import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { WorkItemIdOrPrefixSchema } from "../schemas/work-item-id";
import {
	WorkWaitInputSchema,
	WorkWaitResultSchema,
} from "../schemas/work-wait";
import { WorkEventSchema } from "@tedix/api-contract/schemas/work-activity";
import {
	ResolvedWorkEvidenceSchema,
	WorkEvidenceKindSchema,
	WorkEvidencePreviewSchema,
	WorkEvidenceUriSchema,
} from "@tedix/api-contract/schemas/work-evidence";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import * as z from "zod";

const JsonRecordSchema = z.record(z.string(), z.unknown());

export const workItemActivityProcedures = {
	submitEvidence: oc
		.route({
			mcp: {
				tool: "submit_work_evidence",
				kind: "write",
				renameFrom: "submit_work_item_evidence",
				nameScopes: { submit_work_evidence: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/evidence",
			summary: "Submit Work Item evidence",
			successStatus: 201,
		})
		.input(
			z.object({
				id: z.uuid().describe("Work Item the evidence is submitted on."),
				attemptId: z
					.uuid()
					.optional()
					.describe(
						"Your active Attempt on this Work Item. Omit only when the accountable owner or the system adds evidence without an Attempt; other callers are refused.",
					),
				claimKey: z
					.string()
					.min(1)
					.max(120)
					.describe(
						"Key of the acceptance claim this evidence supports, for example verification.",
					),
				kind: WorkEvidenceKindSchema.describe(
					"Evidence type in lowercase snake_case, for example commit, test_report or screenshot.",
				),
				uri: WorkEvidenceUriSchema.describe(
					"Locator of the evidence, such as artifact://<artifact-id>, a tedix:// workspace file or an https URL.",
				),
				digest: z
					.string()
					.max(300)
					.optional()
					.describe(
						"Content digest of the evidence, to let readers confirm it is unchanged.",
					),
				mediaType: z
					.string()
					.max(200)
					.optional()
					.describe("MIME type of the evidence, for example image/png."),
				label: z
					.string()
					.max(500)
					.optional()
					.describe("Short human-readable title shown with the evidence."),
				metadata: JsonRecordSchema.optional().describe(
					"Extra JSON details about the evidence, such as a run or commit reference.",
				),
			}),
		)
		.output(ResolvedWorkEvidenceSchema),

	listEvidence: oc
		.route({
			mcp: {
				tool: "list_work_evidence",
				kind: "read",
				renameFrom: "list_work_item_evidence",
				nameScopes: { list_work_evidence: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/evidence",
			summary: "List Work Item evidence",
		})
		.input(
			z.strictObject({
				id: WorkItemIdOrPrefixSchema,
				cursor: WorkFactoryProjectionCursorSchema.optional().describe(
					"Opaque evidence-ledger cursor; omit to read the newest bounded page.",
				),
				limit: z.number().int().min(1).max(100).default(50),
			}),
		)
		.output(
			z.object({
				data: z.array(ResolvedWorkEvidenceSchema),
				nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
					"Null when the Work Item has no further evidence page.",
				),
			}),
		),

	previewEvidence: oc
		.route({
			method: "GET",
			path: "/{id}/evidence/{evidenceId}/preview",
			summary: "Preview governed Work Item evidence",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(
			z.object({
				id: z.uuid(),
				evidenceId: z.uuid(),
				agentRunScreenshot: z.literal(true).optional(),
			}),
		)
		.output(WorkEvidencePreviewSchema),

	wait: oc
		.route({
			mcp: {
				tool: "wait_work_item",
				renameFrom: "wait_work_items",
				endpointScope: "mcp:work.read",
			},
			method: "POST",
			path: "/wait",
			summary: "Wait for Work changes or answers",
		})
		.input(WorkWaitInputSchema)
		.output(WorkWaitResultSchema),

	listEvents: oc
		.route({
			mcp: {
				tool: "list_work_item_events",
				kind: "read",
				nameScopes: { list_work_item_events: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/events",
			summary: "List immutable Work Item events",
		})
		.input(
			z.strictObject({
				id: WorkItemIdOrPrefixSchema,
				afterSequence: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Return only events with a sequence greater than this. Omit to start from the first event; when reading oldest first, pass the previous page's nextSequence to read the next page.",
					),
				beforeSequence: z
					.number()
					.int()
					.positive()
					.optional()
					.describe(
						"Return only events with a sequence smaller than this. When reading newest first, pass the previous page's nextSequence to read the next, older page.",
					),
				order: z
					.enum(["oldest_first", "newest_first"])
					.default("oldest_first")
					.describe(
						"Order of the events. Use newest_first to see the latest events of a long history (default oldest_first).",
					),
				limit: z
					.number()
					.int()
					.min(1)
					.max(200)
					.default(100)
					.describe("Maximum number of events to return (1-200, default 100)."),
			}),
		)
		.output(
			z.object({
				events: z.array(WorkEventSchema),
				nextSequence: z
					.number()
					.int()
					.positive()
					.nullable()
					.describe(
						"Pass this as afterSequence, or as beforeSequence when reading newest first, to read the next page. Null means there are no more events in that direction.",
					),
			}),
		),
};
