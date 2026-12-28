/** Connection inventory: account rows, their references and list filters. */

import * as z from "zod";
import {
	ConnectionAllowedResourcesSchema,
	ConnectionConsumerGrantsSchema,
	SelectedConnectionCredentialSchema,
} from "./connection-credentials";
import {
	ConnectionCapabilitySchema,
	ConnectionProviderSchema,
	ConnectionToolCapabilitySchema,
	UserConnectionSchema,
} from "./connections";
import { UpstreamHealthSchema } from "./upstream-health";

/** Credential state is independent of installation, assignment and provider health. */
export const ConnectionAccountStateSchema = z.enum([
	"present",
	"missing",
	"expired",
	"restricted",
	"unknown",
]);
export const ConnectionInventoryInputSchema = z
	.object({
		scope: z
			.enum(["organization", "personal", "my_accounts"])
			.default("organization")
			.describe(
				"Personal shows usage in this organization. My accounts lists your personal accounts with usage and grants in the organizations selected for this connection.",
			),
		q: z.string().max(200).default(""),
		connectionInstanceId: z
			.uuid()
			.nullable()
			.optional()
			.describe(
				"Limit rows to this named account, or null for the default account.",
			),
		providerTemplateId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Limit accounts to this provider template, including its outbound app aliases.",
			),
		providerId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Omit to list relevant accounts; provide an ID to inspect a catalog provider explicitly.",
			),
		appId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Limit accounts to those one installed app uses, itself or through the apps it includes. Only these are checked.",
			),
		status: z
			.enum(["all", "attention", "unchecked", "in_use", "unused"])
			.default("all")
			.describe(
				"attention: confirmed missing or expired credentials, or an account its provider no longer accepts; unchecked: restricted or unknown accounts whose status could not be checked.",
			),
		accountChecks: z
			.enum(["now", "later"])
			.optional()
			.describe(
				"Accounts are checked now unless this says later. later: list the recorded accounts and those apps need without checking any of them, so each accountState is unknown. Use it to show a list while the full read runs, or with status attention to list the personal accounts whose last check found a problem (recordedState).",
			),
		limit: z.number().int().min(1).max(100).default(50),
		offset: z.number().int().min(0).default(0),
	})
	.strict();
export const ConnectionReferenceSchema = z.object({
	appId: z.string(),
	appSlug: z.string(),
	/** Human app name for display; the slug stays the stable identifier. */
	appName: z.string().optional(),
	source: z.enum(["app", "tool", "aggregate"]),
	accountScopes: z
		.array(z.enum(["tenant", "user", "hybrid"]))
		.optional()
		.describe(
			"The accounts of this provider the app uses: tenant is the shared one, user is each person's own, hybrid is either of the two.",
		),
	/** Recent calls to this app's upstream MCP server; absent when never called. */
	upstreamHealth: UpstreamHealthSchema.optional(),
});
/** "Check each person's access" on one organization account. */
export const ConnectionAccessCheckSchema = z.object({
	checkEachPersonsAccess: z.boolean(),
	source: z
		.enum(["default", "admin"])
		.describe(
			"default: from the provider kind (on for document stores, off for service accounts); admin: an org admin override",
		),
});
export type ConnectionAccessCheck = z.infer<typeof ConnectionAccessCheckSchema>;
const PersonalAccountUsageSchema = z.enum([
	"referenced",
	"not_used_here",
	"unknown",
]);
export const ConnectionInventoryRowSchema = z.object({
	provider: ConnectionProviderSchema,
	selectedCredential: SelectedConnectionCredentialSchema.optional(),
	connectionInstanceId: z.uuid().optional(),
	instanceLabel: z.string().optional(),
	hasStoredGrant: z
		.boolean()
		.optional()
		.describe(
			"Whether Tedix has this account recorded as connected: a stored grant ID for a named account, the last known state for an unnamed one. Absent when nothing is recorded yet. Its current validity has not been established by this field.",
		),
	allowedResources: ConnectionAllowedResourcesSchema.nullable().optional(),
	scope: z.enum(["tenant", "user"]),
	accountState: ConnectionAccountStateSchema,
	recordedState: z
		.enum(["missing", "expired"])
		.optional()
		.describe(
			"With accountChecks later, the problem Tedix last recorded for this account. It can be hours old; absent means no problem was recorded.",
		),
	limitedAccess: z
		.boolean()
		.optional()
		.describe(
			"With accountChecks later, true when the last check found that this connected account lacks a permission.",
		),
	refusedAt: z
		.string()
		.optional()
		.describe(
			"Since when the provider answers calls with this account as not accepted (HTTP 401). The account must be connected again or its key replaced. Cleared by the next call that works.",
		),
	accountLabel: z
		.string()
		.nullable()
		.describe(
			"Current credential owner label when known; null does not identify an external provider account.",
		),
	accountEmail: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Provider account address read live from the provider, such as the Gmail address; absent when the provider was not asked or did not say.",
		),
	isDefault: z
		.boolean()
		.optional()
		.describe(
			"True for the unlabeled default sign-in, or the named account that adopted it: apps without a chosen account use it.",
		),
	connection: UserConnectionSchema.nullable().describe(
		"Credential metadata only when a token was observed; null may mean missing, restricted, or unknown, as accountState specifies.",
	),
	references: z.array(ConnectionReferenceSchema),
	/** Direct, same-provider apps that can bind this slot; not proof of a binding. */
	bindingTargets: z.array(ConnectionReferenceSchema).optional(),
	capabilities: z.array(ConnectionCapabilitySchema).default([]),
	toolCapabilities: z.array(ConnectionToolCapabilitySchema).optional(),
	/** False when any referenced tool lacked valid policy metadata or traversal was partial. */
	toolCapabilitiesComplete: z.boolean().optional(),
	referencesComplete: z.boolean(),
	personalUsage: PersonalAccountUsageSchema.optional(),
	organizationUsage: z
		.array(
			z.object({
				organizationId: z.string(),
				organizationSlug: z.string(),
				usage: PersonalAccountUsageSchema,
				providerGrant: ConnectionConsumerGrantsSchema.nullable(),
				accountGrant: ConnectionConsumerGrantsSchema.nullable(),
				resourceConsents: z.array(
					z.object({
						tediId: z.uuid(),
						skillId: z.uuid(),
						skillRevision: z.number().int().positive(),
					}),
				),
				resourceConsentsComplete: z.boolean(),
			}),
		)
		.optional()
		.describe(
			"Stored rules and current resource-consent records. A reference does not guarantee a credential or tool permission.",
		),
	/** Organization accounts only: whether app reads check the reader's own provider access. */
	accessCheck: ConnectionAccessCheckSchema.optional(),
	access: z.literal("not_evaluated"),
	health: z.literal("not_checked"),
});
export const ConnectionInventorySchema = z.object({
	organizationId: z.string(),
	scope: z.enum(["organization", "personal", "my_accounts"]),
	observedAt: z.string(),
	rows: z.array(ConnectionInventoryRowSchema),
	total: z.number().int().nonnegative(),
	hasMore: z.boolean(),
	verificationComplete: z.boolean(),
	referencesComplete: z.boolean(),
	issues: z.array(
		z.object({
			source: z.enum(["credentials", "references"]),
			message: z.string(),
		}),
	),
});
export type ConnectionInventoryInput = z.infer<
	typeof ConnectionInventoryInputSchema
>;
export type ConnectionInventory = z.infer<typeof ConnectionInventorySchema>;
export type ConnectionInventoryRow = z.infer<
	typeof ConnectionInventoryRowSchema
>;
