import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { cognitiveRouter } from "@tedix/api-contract/contracts/cognitive";
import * as z from "zod";
import {
	CognitiveVisibilitySchema,
	KnowledgeEntrySchema,
	KnowledgeEntryTypeSchema,
} from "@tedix/api-contract/schemas/cognitive";

export const knowledgeContract = cognitiveRouter("knowledge").router({
	synthesize: oc
		.route({
			method: "POST",
			path: "/knowledge/synthesize",
			tags: ["cognitive"],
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
		.route({ method: "POST", path: "/knowledge/opine", tags: ["cognitive"] })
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
		.route({ method: "POST", path: "/knowledge/list", tags: ["cognitive"] })
		.input(
			z.object({
				domain: z.string().optional(),
				tediId: z.string().optional(),
				entryType: KnowledgeEntryTypeSchema.optional(),
				query: z.string().optional().describe("Text search"),
				limit: z.number().optional(),
			}),
		)
		.output(z.object({ entries: z.array(KnowledgeEntrySchema) })),

	get: oc
		.route({ method: "GET", path: "/knowledge/get", tags: ["cognitive"] })
		.input(z.object({ id: z.string() }))
		.output(z.object({ entry: KnowledgeEntrySchema.nullable() })),
});
