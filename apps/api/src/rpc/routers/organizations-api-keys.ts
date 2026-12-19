import { PLATFORM_ONLY_API_KEY_SCOPES } from "@tedix/api-contract/schemas/organization-api-keys";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	createApiKey as createApiKeyDb,
	deleteApiKey as deleteApiKeyDb,
	revokeApiKey as revokeApiKeyDb,
	rotateApiKey as rotateApiKeyDb,
} from "@tedix/db/queries/api-keys/lifecycle";
import { getApiKeyById } from "@tedix/db/queries/api-keys/reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireStepUp } from "../step-up";
import { auditedApiKeysOs } from "./organizations-api-keys-base";
import { mapApiKey } from "./organizations-api-keys-mappers";
import {
	requireAdminOrOwner,
	requireOrganizationAccess,
} from "./organizations-base";

export const createApiKeyContract = auditedApiKeysOs.createApiKey
	.use(AUTHZ.apiKeysAdmin)
	.handler(async ({ input, context }) => {
		const { db, user } = context;
		const { organizationId, ...keyData } = input;

		requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);
		// Creation follows the Cloudflare-style dashboard boundary: the active
		// authenticated admin session, explicit least-privilege scope selection,
		// and a client-side review step authorize issuance. Rotation remains
		// step-up gated because it replaces an already-deployed credential.

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		assertDelegatableApiKeyScopes(context, keyData.scopes ?? []);

		const result = await createApiKeyDb(db, {
			organizationId,
			name: keyData.name,
			description: keyData.description,
			scopes: keyData.scopes,
			environment: keyData.environment,
			ipAllowlist: keyData.ipAllowlist,
			expiresAt: keyData.expiresAt,
			rotationScheduleDays: keyData.rotationScheduleDays,
			createdBy: user?.sub,
		});

		return {
			rawKey: result.rawKey,
			apiKey: mapApiKey(result.apiKey),
		};
	});

export const revokeApiKeyContract = auditedApiKeysOs.revokeApiKey
	.use(AUTHZ.apiKeysAdmin)
	.handler(async ({ input, context }) => {
		const { db, user } = context;
		const { organizationId, keyId, reason } = input;

		requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		await requireApiKeyForOrganization(db, organizationId, keyId);

		const revoked = await revokeApiKeyDb(db, keyId, user?.sub, reason);
		return mapApiKey(revoked);
	});

export const deleteApiKeyContract = auditedApiKeysOs.deleteApiKey
	.use(AUTHZ.apiKeysAdmin)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, keyId } = input;

		requireOrganizationAccess(context, organizationId);

		if (context.userRole !== "owner") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only organization owners can delete API keys. Use revoke instead.",
			);
		}

		await requireApiKeyForOrganization(db, organizationId, keyId);
		await deleteApiKeyDb(db, keyId);

		return { success: true as const };
	});

/**
 * Rotation mints a new credential, so it requires step-up even though the
 * previous key remains valid for a 24-hour grace period.
 */
export const rotateApiKeyContract = auditedApiKeysOs.rotateApiKey
	.use(AUTHZ.apiKeysAdmin)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, keyId } = input;

		requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);
		requireStepUp(context, "Rotating an API key");

		const apiKey = await requireApiKeyForOrganization(
			db,
			organizationId,
			keyId,
		);
		if (apiKey.status !== "active") {
			throw createError(
				ErrorCodes.CONFLICT,
				`Cannot rotate a ${apiKey.status} API key`,
			);
		}

		const result = await rotateApiKeyDb(db, keyId);
		return {
			rawKey: result.rawKey,
			apiKey: mapApiKey(result.apiKey),
		};
	});

async function requireApiKeyForOrganization(
	db: BaseContext["db"],
	organizationId: string,
	keyId: string,
) {
	const org = await getOrganizationById(db, organizationId);
	if (!org) {
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	}

	const apiKey = await getApiKeyById(db, keyId);
	if (!apiKey) {
		throw createError(ErrorCodes.NOT_FOUND, "API key not found");
	}
	if (apiKey.organizationId !== organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"API key does not belong to this organization",
		);
	}
	return apiKey;
}

/**
 * The OS scope picker excludes the same platform-only scopes this guard checks.
 */
export function assertDelegatableApiKeyScopes(
	context: BaseContext,
	scopes: readonly string[],
): void {
	if (isPlatformPrincipal(context)) return;
	const forbidden = scopes.filter((scope) =>
		(PLATFORM_ONLY_API_KEY_SCOPES as readonly string[]).includes(scope),
	);
	if (forbidden.length > 0) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Platform authority is required to mint a key with: ${forbidden.join(", ")}`,
		);
	}
}
