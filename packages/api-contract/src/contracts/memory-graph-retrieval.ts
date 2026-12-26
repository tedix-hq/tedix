import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	FactSchema,
	FactTypeSchema,
	MemoryFeedbackSignalSchema,
	MemoryQuestionInputSchema,
	MemoryQuestionOutputSchema,
	RecallProvenanceSchema,
} from "../schemas/memory-graph";
import {
	MemoryGraphAuditInputSchema,
	MemoryGraphAuditOutputSchema,
	MemoryGraphSearchInputSchema,
	MemoryGraphSearchOutputSchema,
} from "../schemas/memory-graph-search";
import {
	MemoryBrowseInputSchema,
	MemoryBrowseOutputSchema,
} from "../schemas/memory-browser";

export const memoryGraphRetrieval = {
	browse: oc
		.route({
			description: "Browse memories by scope and filter.",
			mcp: { tool: "browse_memories", kind: "read", scope: "mcp:memory.read" },
		})
		.input(MemoryBrowseInputSchema)
		.output(MemoryBrowseOutputSchema),

	listObservations: oc
		.route({
			description:
				"List observations by topic or tedi, optionally including history.",
			mcp: {
				tool: "list_memory_observations",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.strictObject({
				topicKey: z.string().min(1).optional(),
				tediId: z.string().optional(),
				includeHistory: z.boolean().optional(),
				limit: z.number().int().min(1).max(100).optional(),
			}),
		)
		.output(z.strictObject({ facts: z.array(FactSchema) })),

	ask: oc
		.route({
			description:
				"Answer a question using facts from the memory graph and recorded decisions.",
			mcp: { scope: "mcp:memory.read" },
		})
		.input(MemoryQuestionInputSchema)
		.output(MemoryQuestionOutputSchema),

	search: oc
		.route({
			description:
				"Search the memory graph for relevant facts and their sources.",
			method: "POST",
			path: "/memory/search",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.read" },
		})
		.input(MemoryGraphSearchInputSchema)
		.output(MemoryGraphSearchOutputSchema),

	audit: oc
		.route({
			description: "Inspect exact memory facts and their stored details.",
			method: "POST",
			path: "/memory/audit",
			tags: ["memory-graph"],
		})
		.input(MemoryGraphAuditInputSchema)
		.output(MemoryGraphAuditOutputSchema),

	assemble: oc
		.route({
			description:
				"Assemble a tedi’s memory context for a query within a token budget, with links to the source facts.",
			method: "POST",
			path: "/memory/assemble",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				kind: "read",
				scope: "mcp:memory.write",
			},
		})
		.input(
			z.object({
				query: z
					.string()
					.min(1)
					.describe("Natural language query to assemble context for"),
				tediId: z
					.string()
					.min(1)
					.describe("Tedi whose scoped memory context is assembled"),
				maxTokens: z.number().min(100).max(32000).optional().default(4000),
				domains: z
					.array(z.string())
					.optional()
					.describe("Filter by domain names"),
				factTypes: z
					.array(FactTypeSchema)
					.optional()
					.describe("Filter by fact types"),
			}),
		)
		.output(
			z.object({
				context: z
					.string()
					.describe("Structured context block ready for LLM consumption"),
				factCount: z.number(),
				sources: z.array(
					z.object({
						factId: z.string(),
						domain: z.string(),
						confidence: z.number(),
						provenance: RecallProvenanceSchema.optional(),
					}),
				),
			}),
		),

	feedback: oc
		.route({
			description:
				"Record how retrieved facts were used or whether they were outdated, incorrect, or failed to help.",
			method: "POST",
			path: "/memory/feedback",
			tags: ["memory-graph"],
			mcp: {
				tool: "record_memory_feedback",
				renameFrom: "feedback_memory_graph",
				scope: "mcp:memory.write",
			},
		})
		.input(
			z.strictObject({
				factIds: z
					.array(z.string())
					.min(1)
					.max(50)
					.describe("IDs of facts to provide feedback on"),
				signal: MemoryFeedbackSignalSchema.describe(
					"Usage signal: used (fact influenced response), not_used (retrieved but unused), outdated (stale info), wrong (incorrect fact), failed (tool using this fact failed)",
				),
				tediId: z.string().optional().describe("Tedi providing feedback"),
				sessionId: z
					.string()
					.optional()
					.describe("Session where feedback was generated"),
			}),
		)
		.output(z.object({ updated: z.number() })),
};
