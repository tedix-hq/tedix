import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	CuriosityItemSchema,
	CuriositySourceSchema,
} from "../schemas/memory-graph";

export const memoryGraphOptimization = oc
	.route({ tags: ["memory-graph"] })
	.router({
		/** Scan for improvement opportunities — both curiosity suggestions and optimization signals. */
		scan: oc
			.route({
				method: "GET",
				path: "/memory/optimize/scan",
				tags: ["memory-graph"],
				mcp: { scope: "mcp:memory.read" },
			})
			.input(
				z.object({
					tediId: z.string().optional(),
					domain: z
						.string()
						.optional()
						.describe("Focus scan on a specific domain"),
				}),
			)
			.output(
				z.object({
					signals: z.array(
						z.object({
							id: z.string(),
							type: z.string(),
							source: z.string(),
							domain: z.string(),
							evidence: z.array(z.string()),
							suggestedAction: z.string(),
							estimatedImpact: z.number(),
							estimatedEffort: z.number(),
							roi: z.number(),
							status: z.string(),
							createdAt: z.string().nullable().optional(),
						}),
					),
					curiosities: z.array(
						z.object({
							topic: z.string(),
							domain: z.string(),
							reason: z.string(),
							priority: z.number(),
						}),
					),
				}),
			),

		/** List all pending improvement items (curiosity queue + optimization backlog). */
		backlog: oc
			.route({
				method: "GET",
				path: "/memory/optimize/backlog",
				tags: ["memory-graph"],
				mcp: { scope: "mcp:memory.read" },
			})
			.input(
				z.object({
					tediId: z.string().optional(),
					type: z
						.enum(["curiosity", "optimization", "all"])
						.optional()
						.default("all"),
					status: z
						.string()
						.optional()
						.describe(
							"Filter by status (queued/exploring/completed/deferred for curiosity, detected/proposed/approved/executing/completed/dismissed for optimization)",
						),
					limit: z.number().int().min(1).max(100).optional(),
				}),
			)
			.output(
				z.object({
					curiosityItems: z.array(CuriosityItemSchema),
					optimizationSignals: z.array(
						z.object({
							id: z.string(),
							type: z.string(),
							source: z.string(),
							domain: z.string(),
							evidence: z.array(z.string()),
							suggestedAction: z.string(),
							estimatedImpact: z.number(),
							estimatedEffort: z.number(),
							roi: z.number(),
							status: z.string(),
							createdAt: z.string().nullable().optional(),
						}),
					),
				}),
			),

		/** Execute improvement lifecycle: create curiosity items, get next, complete, execute optimization, review results. */
		execute: oc
			.route({
				method: "POST",
				path: "/memory/optimize/execute",
				tags: ["memory-graph"],
				mcp: { scope: "mcp:memory.write" },
			})
			.input(
				z.object({
					action: z
						.enum([
							"create_curiosity",
							"next_curiosity",
							"complete_curiosity",
							"execute_signal",
							"review",
						])
						.describe("Lifecycle action to perform"),
					// For create_curiosity
					topic: z.string().optional(),
					domain: z.string().optional(),
					reason: z.string().optional(),
					tediId: z.string().optional(),
					priority: z.number().min(0).max(1).optional(),
					source: CuriositySourceSchema.optional(),
					// For complete_curiosity / execute_signal
					id: z.string().optional(),
					factsLearned: z.number().optional(),
					gapsFound: z.number().optional(),
				}),
			)
			.output(
				z.object({
					success: z.boolean(),
					item: CuriosityItemSchema.nullable().optional(),
					review: z
						.object({
							completed: z.number(),
							averageRoi: z.number(),
							topImprovements: z.array(
								z.object({
									id: z.string(),
									type: z.string(),
									domain: z.string(),
									suggestedAction: z.string(),
									roi: z.number(),
								}),
							),
						})
						.nullable()
						.optional(),
				}),
			),
	});
