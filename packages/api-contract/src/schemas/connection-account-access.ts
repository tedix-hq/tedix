import * as z from "zod";
import { ConnectionConsumerGrantsSchema } from "./connection-credentials";

/** An account with no recorded use for this long counts as stale. */
export const STALE_ACCOUNT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isStaleAccount(lastUsedAt: string | null, now: Date) {
	if (!lastUsedAt) return true;
	return now.getTime() - Date.parse(lastUsedAt) > STALE_ACCOUNT_DAYS * DAY_MS;
}

export const OrganizationAccountAccessInputSchema = z.strictObject({
	limit: z.number().int().min(1).max(100).default(50),
	offset: z.number().int().min(0).default(0),
});

const OrganizationAccountAccessRowSchema = z.object({
	providerId: z.string(),
	providerName: z.string().describe("The connected app or server's name."),
	accountId: z.uuid().nullable(),
	label: z.string().nullable(),
	credentialEvidence: z.enum(["recorded_grant", "vault_present"]),
	ownerClass: z.enum(["organization", "personal"]),
	ownerUserId: z.string().nullable(),
	providerGrants: ConnectionConsumerGrantsSchema,
	accountGrants: ConnectionConsumerGrantsSchema.nullable().describe(
		"When present, a consumer must satisfy both the provider and account policy. Each selected policy permits the named tedi or verified skill revision.",
	),
	resourceConsents: z
		.array(
			z.object({
				tediId: z.uuid(),
				skillId: z.uuid(),
				skillRevision: z.number().int().positive(),
				expiresAt: z.iso.datetime(),
			}),
		)
		.describe(
			"Active owner consents that satisfy the stored policies and apply only to their authorized resources.",
		),
	lastUsedAt: z.iso
		.datetime()
		.nullable()
		.describe(
			"Most recent recorded provider response for this account in this organization. Null means no retained observation.",
		),
});

export type OrganizationAccountAccessRow = z.infer<
	typeof OrganizationAccountAccessRowSchema
>;

export const OrganizationAccountAccessSchema = z.object({
	organizationId: z.uuid(),
	accounts: z.array(OrganizationAccountAccessRowSchema),
	hasMore: z.boolean(),
	verificationComplete: z
		.boolean()
		.describe(
			"Whether the reference and consent inventory and the default-account vault checks needed for this page completed.",
		),
});
