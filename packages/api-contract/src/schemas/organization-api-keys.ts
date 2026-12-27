/**
 * API key schemas for oRPC contracts
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";

export const ApiKeyPurposeSchema = z.enum([
	"general",
	"external_agent_bootstrap",
]);
export type ApiKeyPurpose = z.infer<typeof ApiKeyPurposeSchema>;

/**
 * API key environment
 * Must match packages/db/src/schema/api-keys.ts
 */
export const ApiKeyEnvironmentSchema = z.enum(["test", "live"]);
export type ApiKeyEnvironment = z.infer<typeof ApiKeyEnvironmentSchema>;

/**
 * API key status
 */
export const ApiKeyStatusSchema = z.enum(["active", "revoked", "expired"]);
export type ApiKeyStatus = z.infer<typeof ApiKeyStatusSchema>;

/**
 * API key scopes
 */
export const ApiKeyScopeSchema = z.enum([
	"apps:read",
	"apps:write",
	"apps:delete",
	"tools:read",
	"tools:write",
	"analytics:read",
	"adapters:read",
	"adapters:write",
	"billing:read",
	"team:read",
	"team:write",
	"tedis:read",
	"tedis:write",
	"embedded:session",
	"earned-delegation:govern",
	"work:read",
	"work:write",
	"work:accept",
	"work:cancel",
	"work:review",
	"work:complete",
	"os:fleet-run",
	"platform:admin",
	"*",
]);
export type ApiKeyScope = z.infer<typeof ApiKeyScopeSchema>;

/**
 * Scopes only a platform principal may put on a key.
 *
 * `*` satisfies wildcard-aware machine-scope guards; `platform:admin` grants
 * explicit cross-org platform authority without implying other machine scopes.
 * Neither may be delegated by a tenant principal. `os:fleet-run` drives a
 * fleet deployment runner and is provisioned, never self-served.
 *
 * This is the single list the server guard enforces AND the list the OS admin UI
 * subtracts to build its scope picker, so the UI cannot offer a scope the API
 * will reject. That divergence is exactly what broke tenant key creation: the
 * create dialog hardcoded `["*"]`, which the guard refuses for every
 * non-platform caller, so an ordinary admin could not mint a key at all.
 */
export const PLATFORM_ONLY_API_KEY_SCOPES = [
	"*",
	"platform:admin",
	"os:fleet-run",
] as const satisfies readonly ApiKeyScope[];

export type PlatformOnlyApiKeyScope =
	(typeof PLATFORM_ONLY_API_KEY_SCOPES)[number];

/** Scopes a tenant owner or admin may delegate to a key they create. */
export const TENANT_DELEGABLE_API_KEY_SCOPES = ApiKeyScopeSchema.options.filter(
	(scope): scope is Exclude<ApiKeyScope, PlatformOnlyApiKeyScope> =>
		!(PLATFORM_ONLY_API_KEY_SCOPES as readonly string[]).includes(scope),
);

export type TenantDelegableApiKeyScope =
	(typeof TENANT_DELEGABLE_API_KEY_SCOPES)[number];

/** Coarse grouping used to section a rendered scope picker. */
export const API_KEY_SCOPE_GROUPS = [
	"apps",
	"tedis",
	"organization",
	"automation",
] as const;
export type ApiKeyScopeGroup = (typeof API_KEY_SCOPE_GROUPS)[number];

export interface ApiKeyScopeMetadata {
	label: string;
	description: string;
	group: ApiKeyScopeGroup;
	/** True when the scope permits writes, so a picker can warn on it. */
	write: boolean;
}

export const API_KEY_SCOPE_METADATA: Record<ApiKeyScope, ApiKeyScopeMetadata> =
	{
		"apps:read": {
			label: "Read apps",
			description: "Read apps and how they are set up.",
			group: "apps",
			write: false,
		},
		"apps:write": {
			label: "Write apps",
			description: "Create and update apps.",
			group: "apps",
			write: true,
		},
		"apps:delete": {
			label: "Delete apps",
			description: "Permanently delete apps.",
			group: "apps",
			write: true,
		},
		"tools:read": {
			label: "Read tools",
			description: "Read the tools an app exposes.",
			group: "apps",
			write: false,
		},
		"tools:write": {
			label: "Write tools",
			description: "Create and update app tools.",
			group: "apps",
			write: true,
		},
		"adapters:read": {
			label: "Read service connections",
			description: "Read how outside services are connected.",
			group: "apps",
			write: false,
		},
		"adapters:write": {
			label: "Change service connections",
			description: "Set up connections to outside services.",
			group: "apps",
			write: true,
		},
		"analytics:read": {
			label: "Read analytics",
			description: "Read organization activity, runs, and usage.",
			group: "organization",
			write: false,
		},
		"billing:read": {
			label: "Read billing",
			description: "Read subscription, usage, and invoices.",
			group: "organization",
			write: false,
		},
		"team:read": {
			label: "Read team",
			description: "Read organization members and their roles.",
			group: "organization",
			write: false,
		},
		"team:write": {
			label: "Write team",
			description: "Invite, remove, and change the role of a member.",
			group: "organization",
			write: true,
		},
		"tedis:read": {
			label: "Read tedis",
			description: "Read tedis and their activity.",
			group: "tedis",
			write: false,
		},
		"tedis:write": {
			label: "Write tedis",
			description: "Create and update tedis.",
			group: "tedis",
			write: true,
		},
		"embedded:session": {
			label: "Start tedi chats on your website",
			description:
				"Let a customer chat with a tedi on one website for a short time.",
			group: "tedis",
			write: true,
		},
		"earned-delegation:govern": {
			label: "Review earned permissions",
			description:
				"Decide which permissions a tedi has earned from its checked work.",
			group: "automation",
			write: true,
		},
		"work:accept": {
			label: "Accept tasks",
			description:
				"Agree what counts as done for a task, so that work on it can start. Choose this with care: an app or agent with this key can approve its own tasks to start.",
			group: "automation",
			write: true,
		},
		"work:read": {
			label: "Read tasks",
			description: "Read tasks, their runs and their supporting records.",
			group: "automation",
			write: false,
		},
		"work:write": {
			label: "Work on tasks",
			description:
				"Create tasks, work on them, finish them and add supporting records.",
			group: "automation",
			write: true,
		},
		"work:cancel": {
			label: "Cancel tasks",
			description: "Cancel tasks the organization no longer needs.",
			group: "automation",
			write: true,
		},
		"work:review": {
			label: "Review finished tasks",
			description:
				"Accept or reject the supporting records of tasks assigned for review.",
			group: "automation",
			write: true,
		},
		"work:complete": {
			label: "Complete tasks",
			description: "Mark a task as done once it meets what was agreed.",
			group: "automation",
			write: true,
		},
		"os:fleet-run": {
			label: "Release Tedix OS",
			description: "Run a release of Tedix OS. Only Tedix can give this.",
			group: "automation",
			write: true,
		},
		"platform:admin": {
			label: "Administer the platform",
			description: "Run Tedix itself for every organization.",
			group: "automation",
			write: true,
		},
		"*": {
			label: "Full access",
			description:
				"All access, including access added later. Only for Tedix itself.",
			group: "automation",
			write: true,
		},
	};

// =============================================================================
// API KEY SCHEMAS
// =============================================================================

/**
 * API Key schema (response - never includes full key)
 */
export const ApiKeySchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	name: z.string(),
	description: z.string().nullable(),
	keyPreview: z.string(),
	purpose: ApiKeyPurposeSchema.optional(),
	scopes: z.array(ApiKeyScopeSchema).nullable(),
	descopeClientId: z.string().nullable(),
	environment: ApiKeyEnvironmentSchema.nullable(),
	lastUsedAt: z.string().nullable(),
	requestsThisMonth: z.number().nullable(),
	totalRequests: z.number().nullable(),
	ipAllowlist: z.array(z.string()).nullable(),
	expiresAt: z.string().nullable(),
	status: ApiKeyStatusSchema.nullable(),
	rotatedAt: z.string().nullable(),
	rotationScheduleDays: z.number().nullable(),
	previousKeyExpiresAt: z.string().nullable(),
	revokedAt: z.string().nullable(),
	revokedBy: z.string().nullable(),
	revokeReason: z.string().nullable(),
	metadata: z.record(z.string(), JsonValueSchema).nullable(),
	createdBy: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

/**
 * Create API key input schema
 */
export const CreateApiKeyInputSchema = z
	.object({
		name: z.string().min(1).max(100),
		description: z.string().max(500).optional(),
		purpose: z.literal("general").optional(),
		scopes: z.array(ApiKeyScopeSchema).optional(),
		environment: ApiKeyEnvironmentSchema.optional(),
		ipAllowlist: z.array(z.string()).optional(),
		expiresAt: z.iso.datetime().optional(),
		rotationScheduleDays: z.number().positive().optional(),
	})
	.strict();
export type CreateApiKeyInput = z.infer<typeof CreateApiKeyInputSchema>;
