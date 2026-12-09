import * as z from "zod";

/** System policy slug naming the AWS accounts whose Bedrock usage is metered. */
export const BEDROCK_USAGE_METER_POLICY_SLUG = "bedrock-usage-meter";

/**
 * One AWS account whose direct Bedrock calls (for example OpenCode on a
 * runner machine) are metered from CloudWatch into the organization's cost
 * ledger. The account's own AWS bill pays those calls, so the rows are cost
 * evidence and never charge Tedix credits.
 */
export const BedrockUsageMeterAccountSchema = z.strictObject({
	accountId: z.string().regex(/^\d{12}$/),
	organizationId: z.string().min(1).max(200),
	/** Regions the calls are made from; CloudWatch publishes usage there. */
	regions: z
		.array(z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/))
		.min(1)
		.max(10),
});
export type BedrockUsageMeterAccount = z.infer<
	typeof BedrockUsageMeterAccountSchema
>;

export const BedrockUsageMeterPolicySchema = z
	.strictObject({
		version: z.literal(1),
		accounts: z.array(BedrockUsageMeterAccountSchema).max(20),
	})
	.refine(
		(policy) =>
			new Set(policy.accounts.map((account) => account.accountId)).size ===
			policy.accounts.length,
		"Each AWS account is listed once",
	);
export type BedrockUsageMeterPolicy = z.infer<
	typeof BedrockUsageMeterPolicySchema
>;
