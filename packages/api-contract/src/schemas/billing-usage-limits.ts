/**
 * The plan limits on Usage > Limits: how much of each plan's allowance is
 * used and when it resets. A read of the latest readings only; it needs no
 * run or cost history.
 */

import * as z from "zod";
import { creditPoolReadingSchema } from "./runner-providers";

export const UsageLimitsSchema = z.object({
	checkedAt: z.iso.datetime(),
	/** One row per plan, in the order and under the names Usage > Limits shows. */
	plans: z.array(
		z.object({
			name: z.string(),
			/** The plan's own tier name, when the provider reports one. */
			plan: z.string().nullable(),
			observedAt: z.iso
				.datetime()
				.nullable()
				.describe("When the plan was last read; null when no reading exists"),
			windows: z.array(
				z.object({
					name: z.string(),
					usedPercent: z.number().min(0).max(100).nullable(),
					resetAt: z.iso.datetime().nullable(),
				}),
			),
			creditsRemaining: z.number().nonnegative().nullable(),
		}),
	),
	/** Prepaid provider credits; null when they could not be read. */
	providerCredits: z.array(creditPoolReadingSchema).nullable(),
});
export type UsageLimits = z.infer<typeof UsageLimitsSchema>;

/**
 * A workspace chat asks whether the person who sent the turn may read the
 * limits. The reply never carries a figure: other people can open the chat.
 */
export const WorkspaceUsageLimitsInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	userId: z.string().min(1),
	turnId: z.string().min(1),
});
export type WorkspaceUsageLimitsInput = z.input<
	typeof WorkspaceUsageLimitsInputSchema
>;

export type WorkspaceUsageLimitsResult =
	| { status: "available" }
	| { status: "refused"; message: string };
