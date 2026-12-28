import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { cognitiveRouter } from "@tedix/api-contract/contracts/cognitive";
import * as z from "zod";
import {
	CognitiveVisibilitySchema,
	KnowledgeEntrySchema,
	KnowledgeEntryTypeSchema,
} from "@tedix/api-contract/schemas/knowledge-entry";

export const knowledgeContract = cognitiveRouter("knowledge").router({
	synthesize: oc
		.route({
			description: "Summarize knowledge for the requested topic or domain.",
			method: "POST",
			path: "/knowledge/synthesize",
			tags: ["cognitive"],
			mcp: { hidden: true, retired: true, scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				title: z.string().min(1),
				content: z.string().min(1),
				entryType: KnowledgeEntryTypeSchema,
				domain: z.string().describe("Domain name"),
				tediId: z.string().optional(),
				sourceFactIds: z.array(z.string()).optional(),
				confidence: z.number().min(0).max(1).optional().default(0.8),
				visibility: CognitiveVisibilitySchema.optional(),
				tags: z.array(z.string()).optional(),
			}),
		)
		.output(z.object({ entry: KnowledgeEntrySchema })),

	opine: oc
		.route({
			description:
				"Form an opinion on a question using the available knowledge and its supporting evidence.",
			method: "POST",
			path: "/knowledge/opine",
			tags: ["cognitive"],
			mcp: { hidden: true, retired: true, scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				title: z.string().min(1),
				content: z.string().min(1).describe("The opinion content"),
				domain: z.string(),
				tediId: z.string().optional(),
				sourceFactIds: z.array(z.string()).optional(),
				confidence: z.number().min(0).max(1).optional().default(0.7),
				tags: z.array(z.string()).optional(),
			}),
		)
		.output(z.object({ entry: KnowledgeEntrySchema })),

	list: oc
		.route({
			description: "List knowledge entries visible to the caller.",
			method: "POST",
			path: "/knowledge/list",
			tags: ["cognitive"],
			mcp: { scope: "mcp:memory.read" },
		})
		.input(
			z.strictObject({
				domain: z.string().optional(),
				tediId: z.string().optional(),
				entryType: KnowledgeEntryTypeSchema.optional(),
				query: z.string().optional().describe("Text search"),
				organizationVisibleOnly: z.boolean().optional(),
				limit: z.number().int().min(1).max(200).optional(),
			}),
		)
		.output(z.object({ entries: z.array(KnowledgeEntrySchema) })),

	get: oc
		.route({
			description: "Read one knowledge entry.",
			method: "GET",
			path: "/knowledge/get",
			tags: ["cognitive"],
			mcp: { scope: "mcp:memory.read" },
		})
		.input(z.object({ id: z.string() }))
		.output(z.object({ entry: KnowledgeEntrySchema.nullable() })),
});
