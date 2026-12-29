/**
 * Connection credential identity, resource limits and consumer grants.
 * Never holds a credential secret.
 */

import * as z from "zod";

/** Identity of the vault selection, never the credential or its secret.
 * An absent instance ID alone does not identify a stable external account.
 * A default API-key reference additionally pins its server-derived revision. */
export const SelectedConnectionCredentialSchema = z.discriminatedUnion(
	"scope",
	[
		z
			.object({
				organizationId: z.string().min(1),
				providerId: z.string().min(1),
				scope: z.literal("tenant"),
				connectionInstanceId: z.uuid().optional(),
				accountRevisionDigest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
			})
			.strict(),
		z
			.object({
				organizationId: z.string().min(1),
				providerId: z.string().min(1),
				scope: z.literal("user"),
				userId: z.string().min(1),
				connectionInstanceId: z.uuid().optional(),
				accountRevisionDigest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
			})
			.strict(),
	],
);
export type SelectedConnectionCredential = z.infer<
	typeof SelectedConnectionCredentialSchema
>;

/**
 * Data on a refused credential lookup: the accounts that can fix it, in the
 * order the lookup tries them. For an expired sign-in it is the one account
 * that was selected.
 */
export const CredentialLookupErrorDataSchema = z.object({
	accountScopes: z.array(z.enum(["tenant", "user"])).min(1),
});
export type CredentialAccountScope = z.infer<
	typeof CredentialLookupErrorDataSchema
>["accountScopes"][number];

/** Null means whole account; an empty list denies all resources. */
export const ConnectionAllowedResourcesSchema = z
	.array(
		z.discriminatedUnion("resourceType", [
			z.strictObject({
				resourceType: z.literal("google_task_list"),
				resourceId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
			}),
			z
				.object({
					resourceType: z.literal("notion_page"),
					resourceId: z.uuid(),
				})
				.strict(),
			z
				.object({
					resourceType: z.literal("github_repository"),
					resourceId: z
						.string()
						.regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9_.-]{1,100}$/)
						.refine((id) => ![".", ".."].includes(id.split("/")[1]!)),
				})
				.strict(),
		]),
	)
	.max(100)
	.refine(
		(resources) =>
			resources.every(
				(resource) => resource.resourceType === resources[0]?.resourceType,
			),
		"Use one resource type per connection",
	);
export type ConnectionAllowedResources = z.infer<
	typeof ConnectionAllowedResourcesSchema
>;

export const ConnectionConsumerGrantsSchema = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("all") }),
	z.object({
		mode: z.literal("selected"),
		tediIds: z.array(z.uuid()).max(100),
		skills: z
			.array(z.object({ id: z.uuid(), revision: z.number().int().positive() }))
			.max(100),
	}),
]);

export type ConnectionConsumerGrants = z.infer<
	typeof ConnectionConsumerGrantsSchema
>;

/** A selected list can allow either the tedi or the exact verified skill revision. */
export function connectionPolicyAllows(
	policy: ConnectionConsumerGrants | null,
	{
		tediId,
		skill,
	}: {
		tediId?: string | null;
		skill?: { id: string; revision: number | null };
	},
) {
	return (
		!policy ||
		policy.mode === "all" ||
		Boolean(tediId && policy.tediIds.includes(tediId)) ||
		policy.skills.some(
			(item) => item.id === skill?.id && item.revision === skill.revision,
		)
	);
}

/**
 * The two lists that can each refuse an account: one for every account of its
 * app, one for the account alone. Both must allow a tedi or skill.
 */
export const ConnectionAccessListSchema = z.enum(["app", "account"]);
export type ConnectionAccessList = z.infer<typeof ConnectionAccessListSchema>;

/** The lists' headings under "Who can use this account". */
export const CONNECTION_ACCESS_LIST_NAMES: Record<
	ConnectionAccessList,
	string
> = {
	app: "All accounts of this app",
	account: "Only this account",
};

export const ConnectionAccessRequestSchema = z.object({
	organizationId: z.string().min(1),
	providerId: z.string().min(1),
	scope: z.enum(["tenant", "user"]),
	ownerUserId: z.string().min(1),
	connectionInstanceId: z.uuid().optional(),
	tediId: z.uuid(),
	skill: z
		.object({ id: z.uuid(), revision: z.number().int().positive() })
		.optional(),
});
export type ConnectionAccessRequest = z.infer<
	typeof ConnectionAccessRequestSchema
>;

export const CONNECTION_ACCESS_REQUEST_SUBJECT = "requests connection access";

/** Opaque API key value stored in the token vault. */
export const StoredApiKeySchema = z.string().min(1).max(8192);

/** Provider-specific credential field values stored in the token vault. */
export const StoredCredentialFieldsSchema = z
	.record(z.string().min(1).max(100), z.string().max(8192))
	.refine((fields) => Object.keys(fields).length <= 20, {
		message: "At most 20 credential fields are allowed",
	});
