import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Secrets Contracts for oRPC
 * Type-safe API contracts for Organization and App secrets endpoints
 *
 * These contracts define encrypted secrets management for:
 * - Organization-level API keys and credentials
 * - App-level API keys and credentials
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";
import {
	AppIdParamSchema,
	OrgIdParamSchema,
	PaginationMetaSchema,
} from "../schemas/common";

// =============================================================================
// SHARED SCHEMAS
// =============================================================================

/**
 * Secret ID parameter schema
 */
export const SecretIdParamSchema = z.object({
	secretId: z.uuid("Secret ID must be a valid UUID"),
});

/**
 * Secret name validation schema
 * Must be uppercase with underscores (e.g., SHOPIFY_TOKEN)
 */
export const SecretNameSchema = z
	.string()
	.min(1)
	.max(100)
	.regex(
		/^[A-Z][A-Z0-9_]*$/,
		"Secret name must be uppercase with underscores (e.g., SHOPIFY_TOKEN)",
	);

/**
 * Secret list item (safe for dashboard display - no decrypted value)
 */
export const SecretListItemSchema = z.object({
	id: z.string(),
	name: z.string(),
	hint: z.string().nullable(),
	keyVersion: z.number(),
	createdBy: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

/**
 * Full secret (with decrypted value - only returned on explicit request)
 */
export const SecretWithValueSchema = z.object({
	id: z.string(),
	name: z.string(),
	value: z.string(),
	hint: z.string().nullable(),
	keyVersion: z.number(),
	createdBy: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

/**
 * Secrets list response with standard pagination
 */
export const SecretsListResponseSchema = z.object({
	data: z.array(SecretListItemSchema),
	pagination: PaginationMetaSchema,
});

/**
 * Success response for delete operations
 */
export const SecretDeleteResponseSchema = z.object({
	success: z.boolean(),
});

// =============================================================================
// TYPE EXPORTS
// =============================================================================

/** One Worker's view of its `SECRETS_MASTER_KEY` rotation window; never key material. */
export const WorkerMasterKeyFingerprintSchema = z.object({
	worker: z.string(),
	/** First 12 hex chars of SHA-256 per key, in window order (index 0 encrypts). */
	fingerprints: z.array(z.string()),
	/** Set when the Worker could not report: `unset`, `unreachable`, `timeout`, ... */
	error: z.string().optional(),
});

export const MasterKeyFingerprintsResponseSchema = z.object({
	workers: z.array(WorkerMasterKeyFingerprintSchema),
	/** True when every Worker reported and all agree on the encrypting key. */
	consistent: z.boolean(),
});

export type WorkerMasterKeyFingerprint = z.infer<
	typeof WorkerMasterKeyFingerprintSchema
>;
export type MasterKeyFingerprintsResponse = z.infer<
	typeof MasterKeyFingerprintsResponseSchema
>;

export type SecretIdParam = z.infer<typeof SecretIdParamSchema>;
export type SecretName = z.infer<typeof SecretNameSchema>;
export type SecretListItem = z.infer<typeof SecretListItemSchema>;
export type SecretWithValue = z.infer<typeof SecretWithValueSchema>;
export type SecretsListResponse = z.infer<typeof SecretsListResponseSchema>;
export type SecretDeleteResponse = z.infer<typeof SecretDeleteResponseSchema>;

// =============================================================================
// ORGANIZATION SECRETS CONTRACT
// =============================================================================

/**
 * Organization Secrets Contract - defines the shape of all organization secrets endpoints
 * Tagged as internal since these are sensitive operations
 */
export const organizationSecretsContract = {
	/**
	 * GET /organizations/{organizationId}/secrets - List all secrets for an organization
	 */
	list: oc
		.errors(baseErrors)
		.route({
			method: "GET",
			path: "/organizations/{organizationId}/secrets",
			tags: ["organization-secrets"],
			summary: "List organization secrets",
			description:
				"List all secrets for an organization (without decrypted values)",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(z.strictObject(OrgIdParamSchema.shape))
		.output(SecretsListResponseSchema),

	/**
	 * GET /organizations/{organizationId}/secrets/{secretId} - Get a secret by ID (with decrypted value)
	 */
	get: oc
		.errors({
			...baseErrors,
			PRECONDITION_FAILED: {
				message:
					"This secret cannot be decrypted with the current key; set it again",
			},
		})
		.route({
			method: "GET",
			path: "/organizations/{organizationId}/secrets/{secretId}",
			tags: ["organization-secrets"],
			summary: "Get organization secret",
			description: "Get a secret by ID with its decrypted value",
			mcp: { hidden: true, retired: true, audience: "platform" },
		})
		.input(OrgIdParamSchema.extend(SecretIdParamSchema.shape))
		.output(SecretWithValueSchema),

	/**
	 * PUT /organizations/{organizationId}/secrets - Create or update a secret
	 */
	set: oc
		.errors(baseErrors)
		.route({
			method: "PUT",
			path: "/organizations/{organizationId}/secrets",
			tags: ["organization-secrets"],
			summary: "Set organization secret",
			description: "Create or update a secret (upsert by name)",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			OrgIdParamSchema.extend({
				name: SecretNameSchema,
				value: z.string().min(1).max(10000),
			}),
		)
		.output(SecretListItemSchema),

	/**
	 * DELETE /organizations/{organizationId}/secrets/{secretId} - Delete a secret
	 */
	delete: oc
		.errors(baseErrors)
		.route({
			method: "DELETE",
			path: "/organizations/{organizationId}/secrets/{secretId}",
			tags: ["organization-secrets"],
			summary: "Delete organization secret",
			description: "Permanently delete a secret",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.admin" },
		})
		.input(OrgIdParamSchema.extend(SecretIdParamSchema.shape))
		.output(SecretDeleteResponseSchema),

	/**
	 * GET /secrets/master-key-fingerprints - Platform-operator fleet check.
	 *
	 * `SECRETS_MASTER_KEY` is set by hand per Worker; a divergent copy makes
	 * every secret on that Worker silently fail to decrypt. Each Worker reports
	 * a non-reversible fingerprint per key in its rotation window.
	 */
	masterKeyFingerprints: oc
		.errors(baseErrors)
		.route({
			method: "GET",
			path: "/secrets/master-key-fingerprints",
			tags: ["organization-secrets"],
			summary: "Compare master key fingerprints across Workers",
			description:
				"Platform operator read: a non-reversible fingerprint of each SECRETS_MASTER_KEY rotation-window entry per Worker, and whether the fleet agrees on the encrypting key.",
			mcp: {
				tool: "compare_master_key_fingerprints",
				renameFrom: "master_key_fingerprints",
				audience: "platform",
			},
		})
		.input(z.object({}).strict())
		.output(MasterKeyFingerprintsResponseSchema),
};

export type OrganizationSecretsContract = typeof organizationSecretsContract;

// =============================================================================
// APP SECRETS CONTRACT
// =============================================================================

/**
 * App Secrets Contract - defines the shape of all app secrets endpoints
 * Tagged as internal since these are sensitive operations
 */
export const appSecretsContract = {
	/**
	 * GET /apps/{appId}/secrets - List all secrets for an app
	 */
	list: oc
		.errors(baseErrors)
		.route({
			method: "GET",
			path: "/apps/{appId}/secrets",
			tags: ["app-secrets"],
			summary: "List app secrets",
			description: "List all secrets for an app (without decrypted values)",
			mcp: { scope: "mcp:apps.read" },
		})
		.input(z.strictObject(AppIdParamSchema.shape))
		.output(SecretsListResponseSchema),

	/**
	 * GET /apps/{appId}/secrets/{secretId} - Get a secret by ID (with decrypted value)
	 */
	get: oc
		.errors(baseErrors)
		.route({
			method: "GET",
			path: "/apps/{appId}/secrets/{secretId}",
			tags: ["app-secrets"],
			summary: "Get app secret",
			description: "Get a secret by ID with its decrypted value",
			mcp: { hidden: true, retired: true, audience: "platform" },
		})
		.input(AppIdParamSchema.extend(SecretIdParamSchema.shape))
		.output(SecretWithValueSchema),

	/**
	 * PUT /apps/{appId}/secrets - Create or update a secret
	 */
	set: oc
		.errors(baseErrors)
		.route({
			method: "PUT",
			path: "/apps/{appId}/secrets",
			tags: ["app-secrets"],
			summary: "Set app secret",
			description: "Create or update a secret (upsert by name)",
			mcp: { scope: "mcp:apps.write" },
		})
		.input(
			AppIdParamSchema.extend({
				name: SecretNameSchema,
				value: z.string().min(1).max(10000),
			}),
		)
		.output(SecretListItemSchema),

	/**
	 * DELETE /apps/{appId}/secrets/{secretId} - Delete a secret
	 */
	delete: oc
		.errors(baseErrors)
		.route({
			method: "DELETE",
			path: "/apps/{appId}/secrets/{secretId}",
			tags: ["app-secrets"],
			summary: "Delete app secret",
			description: "Permanently delete a secret",
			mcp: { hidden: true, retired: true, scope: "mcp:apps.admin" },
		})
		.input(AppIdParamSchema.extend(SecretIdParamSchema.shape))
		.output(SecretDeleteResponseSchema),
};

export type AppSecretsContract = typeof appSecretsContract;
