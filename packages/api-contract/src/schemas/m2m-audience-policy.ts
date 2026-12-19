import * as z from "zod";

/**
 * Per-server audience enforcement for AIH client-credentials (M2M) tokens.
 *
 * Set `enforceAll` after migrating the resource's clients to require its
 * exact URL audience for both issuer forms. During migration `enforce`
 * applies the same rule to clients resolved against this server's
 * registrations. Other clients are audited; `auditRetiresAt` flags overdue
 * audit-only decisions in `auth_audience` events.
 */
export const M2mAudiencePolicySchema = z
	.object({
		/** Bumped on every change, so events name the policy they ran under. */
		revision: z.number().int().min(1),
		enforceAll: z.boolean().optional(),
		enforce: z
			.array(
				z
					.object({
						clientId: z.string().min(1).max(200),
						/** When telemetry showed this client sending the URL audience. */
						verifiedAt: z.iso.datetime(),
					})
					.strict(),
			)
			.max(500)
			.default([]),
		auditRetiresAt: z.iso.datetime().optional(),
	})
	.strict();
export type M2mAudiencePolicy = z.infer<typeof M2mAudiencePolicySchema>;
