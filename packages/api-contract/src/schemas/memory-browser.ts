import * as z from "zod";
import { FactSchema } from "./memory-graph";

export const MemoryBrowseInputSchema = z.strictObject({
	view: z.enum(["observations", "stale", "contradictions", "gaps"]),
	factId: z.string().min(1).optional(),
	search: z.string().max(500).optional(),
	domainId: z.string().optional(),
	mine: z
		.boolean()
		.optional()
		.describe(
			"Only what was learned from you: in chats of private workspaces you own, and by your personal tedi",
		),
	minConfidence: z.number().min(0).max(1).optional(),
	orderBy: z.enum(["updated", "confidence"]).default("updated"),
	limit: z.number().int().min(1).max(25).default(20),
	offset: z.number().int().min(0).max(100_000).default(0),
});

export const BrowsedFactSchema = FactSchema.extend({
	own: z
		.boolean()
		.describe(
			"It came from a chat you can open or from your personal tedi, so you can correct or delete it",
		),
});
export type BrowsedFact = z.infer<typeof BrowsedFactSchema>;

export const MemoryBrowseOutputSchema = z.strictObject({
	facts: z.array(BrowsedFactSchema),
	nextOffset: z.number().nullable(),
});

export const CorrectMemoryInputSchema = z.strictObject({
	factId: z.string().min(1).describe("The fact to correct"),
	content: z
		.string()
		.trim()
		.min(1)
		.max(4000)
		.describe("The whole fact as it should read"),
});

export const ForgetMemoryInputSchema = z.strictObject({
	factId: z.string().min(1).describe("The fact to delete"),
});
