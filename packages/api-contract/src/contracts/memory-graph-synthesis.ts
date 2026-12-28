import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { EdgeSchema, RelationTypeSchema } from "../schemas/memory-graph";

export const memoryGraphSynthesis = {
	// ---- Link ----
	link: oc
		.route({
			description:
				"Link two facts manually or propose links for a domain. Use dry run to preview automatic links.",
			method: "POST",
			path: "/memory/link",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				mode: z.enum(["manual", "auto"]).default("manual"),
				// Manual mode
				sourceFactId: z.string().optional(),
				targetFactId: z.string().optional(),
				relationType: RelationTypeSchema.optional(),
				context: z.string().optional(),
				// Auto mode
				domain: z.string().optional(),
				dryRun: z.boolean().optional().default(false),
			}),
		)
		.output(
			z.object({
				edges: z.array(EdgeSchema).optional(),
				proposals: z
					.array(
						z.object({
							sourceFactId: z.string(),
							targetFactId: z.string(),
							relationType: RelationTypeSchema,
							context: z.string(),
						}),
					)
					.optional(),
			}),
		),

	// ---- Synthesize ----
	synthesize: oc
		.route({
			description:
				"Summarize what the memory graph knows about a domain and count its gaps.",
			method: "POST",
			path: "/memory/synthesize",
			tags: ["memory-graph"],
			mcp: { hidden: true, retired: true, scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				domain: z.string().describe("Domain to synthesize"),
				tediId: z.string().optional(),
			}),
		)
		.output(
			z.object({
				domain: z.string(),
				narrative: z.string(),
				factCount: z.number(),
				gapCount: z.number(),
			}),
		),
};
