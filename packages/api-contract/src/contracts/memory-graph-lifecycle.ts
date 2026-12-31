import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	FactSchema,
	MemoryFactHistoryInputSchema,
	MemoryFactRollbackInputSchema,
	MemoryReviewStatusSchema,
	MemoryUsePolicySchema,
	PrioritySchema,
	RecentMemoryRevisionsInputSchema,
	RecentMemoryRevisionsOutputSchema,
	VisibilitySchema,
} from "../schemas/memory-graph";
import {
	CorrectMemoryInputSchema,
	ForgetMemoryInputSchema,
} from "../schemas/memory-browser";
import { MemoryGraphReviewInputSchema } from "../schemas/memory-graph-review";
import {
	MemoryImportInputSchema,
	MemoryImportOutputSchema,
} from "../schemas/memory-import";
import {
	MemoryRevisionReceiptSchema,
	OrganizationFactRevisionHistorySchema,
} from "../schemas/memory-revision";

export const memoryGraphLifecycle = {
	correct: oc
		.route({
			summary: "Correct something Tedix remembers",
			description:
				"Replace the words of one fact with what the person says is right. A fact from a chat can be corrected by the people who can open that chat; one the whole organization uses needs permission to manage tedis. The earlier words are not learned again.",
			method: "POST",
			path: "/memory/facts/correct",
			tags: ["memory-graph"],
			mcp: { tool: "correct_memory", scope: "mcp:memory.write" },
		})
		.input(CorrectMemoryInputSchema)
		.output(z.object({ fact: FactSchema })),

	forget: oc
		.route({
			summary: "Delete something Tedix remembers",
			description:
				"Erase the words of one fact and its earlier versions, so that no tedi uses it. The chat or task it came from stays. This cannot be undone. The same rules as for correcting a fact decide who can do it.",
			method: "POST",
			path: "/memory/facts/forget",
			tags: ["memory-graph"],
			mcp: { tool: "forget_memory", scope: "mcp:memory.write" },
		})
		.input(ForgetMemoryInputSchema)
		.output(z.object({ factId: z.string() })),

	promote: oc
		.route({
			description:
				"Change a fact’s visibility or priority, with optional changes to its topic and review status.",
			method: "POST",
			path: "/memory/promote",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				factId: z.string().describe("Fact to promote"),
				visibility: VisibilitySchema.describe("Target visibility level"),
				priority: PrioritySchema.optional().describe(
					"Set priority level (core: max 20 per domain, protected from decay)",
				),
				topicKey: z.string().optional(),
				usePolicy: MemoryUsePolicySchema.optional(),
				reviewStatus: MemoryReviewStatusSchema.optional(),
			}),
		)
		.output(
			z.object({
				fact: FactSchema,
			}),
		),

	review: oc
		.route({
			description: "Update a fact’s review and lifecycle fields.",
			method: "POST",
			path: "/memory/review",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(MemoryGraphReviewInputSchema)
		.output(
			z.object({
				fact: FactSchema,
			}),
		),

	listRevisions: oc
		.route({
			method: "GET",
			path: "/memory/revisions",
			summary: "List organization fact revision receipts, newest first",
			mcp: { tool: "list_memory_graph_revisions", scope: "mcp:memory.read" },
		})
		.input(MemoryFactHistoryInputSchema)
		.output(OrganizationFactRevisionHistorySchema),
	listRecentRevisions: oc
		.route({
			method: "GET",
			path: "/memory/revisions/recent",
			summary: "List recorded organization memory revisions, newest first",
			mcp: { endpointScope: true, scope: "mcp:memory.read" },
		})
		.input(RecentMemoryRevisionsInputSchema)
		.output(RecentMemoryRevisionsOutputSchema),
	importBundle: oc
		.route({
			method: "POST",
			path: "/memory/bundles/import",
			summary: "Import reviewed revisions into a workspace or tedi",
			description:
				"Needs an organization owner's or admin's sign-in. An agent on that sign-in may import. An import cannot write team rules.",
			mcp: { endpointScope: "mcp:memory.admin" },
		})
		.input(MemoryImportInputSchema)
		.output(MemoryImportOutputSchema),
	rollbackRevision: oc
		.route({
			method: "POST",
			path: "/memory/revisions/rollback",
			summary:
				"Restore a prior organization fact revision without inheriting its approval",
			mcp: {
				tool: "rollback_memory_graph_revision",
				scope: "mcp:memory.write",
			},
		})
		.input(MemoryFactRollbackInputSchema)
		.output(MemoryRevisionReceiptSchema),
};
