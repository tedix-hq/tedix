import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	MemoryGraphLearnInputSchema,
	MemoryGraphLearnOutputSchema,
} from "../schemas/memory-graph-learn";

export const memoryGraphLearning = {
	consolidateObservations: oc
		.route({
			description:
				"Consolidate repeated observations by topic or tedi and report overflow.",
			mcp: {
				tool: "consolidate_memory_observations",
				kind: "write",
				scope: "mcp:memory.write",
			},
		})
		.input(
			z.strictObject({
				topicKey: z.string().min(1).optional(),
				tediId: z.string().optional(),
			}),
		)
		.output(z.strictObject({ observations: z.number(), overflow: z.number() })),

	learn: oc
		.route({
			description: "Store a new fact or observation in the memory graph.",
			method: "POST",
			path: "/memory/learn",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(MemoryGraphLearnInputSchema)
		.output(MemoryGraphLearnOutputSchema),

	reflect: oc
		.route({
			description:
				"Review memories across a recent, full, or domain scope and consolidate facts and relationships.",
			method: "POST",
			path: "/memory/reflect",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				tediId: z.string().optional(),
				scope: z
					.enum(["full", "recent", "domain"])
					.optional()
					.default("recent"),
				domain: z.string().optional().describe("Required if scope=domain"),
			}),
		)
		.output(
			z.object({
				factsReviewed: z.number(),
				edgesCreated: z.number(),
				factsArchived: z.number(),
				confidenceUpdated: z.number(),
				summary: z.string(),
			}),
		),
};
