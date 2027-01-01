import * as z from "zod";
import { CreditCountSchema } from "./billing-credits";

const CreditRunSchema = z.object({
	runId: z.string().nullable(),
	kind: z.enum(["work", "tedi", "chat", "background"]),
	/** The task's title; other runs have no name of their own. */
	title: z.string().nullable(),
	workItemId: z.string().nullable(),
	/** What started a background run, e.g. `capability-distill`. */
	source: z.string().nullable(),
	tedi: z.string().nullable(),
	person: z.string().nullable(),
	calls: z.number().int().positive(),
	/** When the run's newest listed AI call started. */
	ranAt: z.iso.datetime(),
});
export type CreditRun = z.infer<typeof CreditRunSchema>;

/** Runs that hold estimated credits, and runs charged lately; newest first. */
export const BillingCreditRunsSchema = z.object({
	scope: z.enum(["organization", "own"]),
	pending: z.object({
		items: z.array(
			CreditRunSchema.extend({
				estimatedCredits: CreditCountSchema,
				reportedAt: z.iso.datetime(),
			}),
		),
		hasMore: z.boolean(),
	}),
	charged: z.object({
		items: z.array(
			CreditRunSchema.extend({
				/** Null when a call was charged before it reported an estimate. */
				estimatedCredits: CreditCountSchema.nullable(),
				chargedCredits: CreditCountSchema,
				chargedAt: z.iso.datetime(),
			}),
		),
		hasMore: z.boolean(),
		since: z.iso.datetime(),
	}),
});
export type BillingCreditRuns = z.infer<typeof BillingCreditRunsSchema>;
