/**
 * oRPC Adapter Bindings Router
 * Explicit bindings between adapter config paths and secrets
 *
 * This router enables:
 * - Explicit binding of secrets to adapter config paths
 * - Validation against ADAPTER_TYPE_SPECS
 * - Querying which secrets are used by which adapters
 *
 * Security:
 * - All endpoints require authentication
 * - Access is scoped to user's organization
 * - Secrets are never exposed (only metadata returned)
 */

import { implement } from "@orpc/server";
import { adapterBindingsContract } from "@tedix/api-contract/contracts/adapter-bindings";
import type { AdapterType } from "@tedix/api-contract/schemas/adapter-bindings";
import {
	getBindingByConfigKey,
	validateBindings,
} from "@tedix/api-contract/schemas/adapter-bindings";
import { getAdapterById } from "@tedix/db/queries/adapters";
import {
	deleteBinding,
	getBindingScope,
	listAdaptersUsingSecret,
	listBindingsForApp,
	setBinding,
} from "@tedix/db/queries/app-adapter-secret-bindings";
import { getAppById } from "@tedix/db/queries/app-records";
import { getAppSecretById } from "@tedix/db/queries/app-secrets";
import { getOrgSecretById } from "@tedix/db/queries/organization-secrets";
import type {
	AppAdapterSecretBinding,
	SecretScope,
} from "@tedix/db/schema/app-adapter-secret-bindings";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { type OrgContext, withOrg } from "../org-scope";
import { withAuth } from "../orpc-forwarded-identity";

/**
 * Create the contract implementer with base context
 */
const adapterBindingsOs = implement(
	adapterBindingsContract,
).$context<BaseContext>();

/**
 * Create authenticated implementer - ALL procedures inherit auth
 */
const authedAdapterBindingsOs = adapterBindingsOs.use(withAuth);
const readAdapterBindingsOs = authedAdapterBindingsOs
	.use(AUTHZ.appsRead)
	.use(withOrg);
const manageAdapterBindingsOs = authedAdapterBindingsOs
	.use(AUTHZ.appsWrite)
	.use(withOrg);

// =============================================================================
// PROCEDURE IMPLEMENTATIONS
// =============================================================================

/**
 * List all bindings for an adapter
 */
export const listByAdapterProcedure =
	readAdapterBindingsOs.listByAdapter.handler(async ({ input, context }) => {
		const { db } = context;
		const { adapterId } = input;

		const { scope } = await requireAdapterAccess(context, adapterId);
		return { bindings: await listBindingsForApp(db, scope) };
	});

/**
 * List all bindings for an app (across all adapters)
 */
export const listByAppProcedure = readAdapterBindingsOs.listByApp.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const scope = await requireAppAccess(context, appId);
		return { bindings: await listBindingsForApp(db, scope) };
	},
);

/**
 * Get a single binding by ID
 */
export const getBindingProcedure = readAdapterBindingsOs.get.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { bindingId } = input;

		const scope = await getBindingScope(db, context.organizationId, bindingId);
		if (!scope) {
			return null;
		}

		const bindings = await listBindingsForApp(db, scope);
		return bindings.find((b) => b.id === bindingId) ?? null;
	},
);

/**
 * Set a binding (create or update)
 * Upserts by adapterId + configPath
 */
export const setBindingProcedure = manageAdapterBindingsOs.set.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { adapterId, appId, configPath, secretId, secretScope } = input;

		requireAdminOrOwner(context);

		const { adapter, scope } = await requireAdapterAccess(context, adapterId);
		if (adapter.appId !== appId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Adapter does not belong to this app",
			);
		}

		// Validate configPath against ADAPTER_TYPE_SPECS
		const bindingSlot = getBindingByConfigKey(
			adapter.adapterType as AdapterType,
			configPath,
		);
		if (!bindingSlot) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Invalid config path '${configPath}' for adapter type '${adapter.adapterType}'. ` +
					`Check ADAPTER_TYPE_SPECS for valid binding slots.`,
			);
		}

		// Validate secret scope enum value at runtime
		if (!["app", "organization"].includes(secretScope)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Invalid secret scope: ${secretScope}. Must be 'app' or 'organization'`,
			);
		}

		// Verify secret exists and belongs to the correct scope/entity
		if (secretScope === "app") {
			const secret = await getAppSecretById(db, secretId);
			if (!secret) {
				throw createError(ErrorCodes.NOT_FOUND, "App secret not found");
			}
			if (secret.appId !== appId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Secret does not belong to this app",
				);
			}
		} else {
			const secret = await getOrgSecretById(db, scope.organizationId, secretId);
			if (!secret) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Organization secret not found",
				);
			}
		}

		// Create/update the binding
		const binding = await setBinding(
			db,
			adapterId,
			appId,
			configPath,
			secretId,
			secretScope as SecretScope,
		);

		await auditBindingChange(context, "adapter_binding.set", binding);

		// Get full metadata for response
		const bindings = await listBindingsForApp(db, scope);
		const fullBinding = bindings.find((b) => b.id === binding.id);

		if (!fullBinding) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to create binding",
			);
		}

		return fullBinding;
	},
);

/**
 * Delete a binding by ID
 */
export const deleteBindingProcedure = manageAdapterBindingsOs.delete.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { bindingId } = input;

		requireAdminOrOwner(context);

		const scope = await getBindingScope(db, context.organizationId, bindingId);
		if (!scope) {
			throw createError(ErrorCodes.NOT_FOUND, "Binding not found");
		}

		const deleted = await deleteBinding(db, { ...scope, bindingId });
		if (deleted) {
			await auditBindingChange(context, "adapter_binding.deleted", deleted);
		}
		return { success: !!deleted };
	},
);

/**
 * Delete a binding by adapter and config path
 */
export const deleteByPathProcedure =
	manageAdapterBindingsOs.deleteByPath.handler(async ({ input, context }) => {
		const { db } = context;
		const { adapterId, configPath } = input;

		requireAdminOrOwner(context);
		const { scope } = await requireAdapterAccess(context, adapterId);
		const deleted = await deleteBinding(db, { ...scope, configPath });
		if (deleted) {
			await auditBindingChange(context, "adapter_binding.deleted", deleted);
		}
		return { success: !!deleted };
	});

function auditBindingChange(
	context: OrgContext,
	action: "adapter_binding.set" | "adapter_binding.deleted",
	{
		id,
		adapterId,
		configPath,
		secretScope,
		secretId,
	}: Pick<
		AppAdapterSecretBinding,
		"id" | "adapterId" | "configPath" | "secretScope" | "secretId"
	>,
) {
	const { actorId, actorType } = auditActor(context);
	return emitAuditEvent(context.db, {
		organizationId: context.organizationId,
		actorId,
		actorType,
		action,
		resourceType: "adapter_binding",
		resourceId: id,
		metadata: { adapterId, configPath, secretScope, secretId },
	});
}

/**
 * Validate bindings for an adapter against ADAPTER_TYPE_SPECS
 */
export const validateBindingsProcedure = readAdapterBindingsOs.validate.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { adapterId } = input;

		const { adapter, scope } = await requireAdapterAccess(context, adapterId);

		// Get current bindings
		const bindings = await listBindingsForApp(db, scope);

		// Build bindings map for validation (configPath → value placeholder)
		// We only check if bindings exist, not if values are set
		const bindingsMap: Record<string, string | undefined> = {};
		for (const binding of bindings) {
			bindingsMap[binding.configPath] = "bound"; // Placeholder - binding exists
		}

		// Validate against ADAPTER_TYPE_SPECS
		const result = validateBindings(
			adapter.adapterType as AdapterType,
			bindingsMap,
			{ includeWarnings: true },
		);

		return {
			valid: result.valid,
			missing: result.missing,
			warnings: result.warnings,
			errors: result.errors,
		};
	},
);

/**
 * List adapters using a specific secret
 */
export const listAdaptersUsingSecretProcedure =
	readAdapterBindingsOs.listAdaptersUsingSecret.handler(
		async ({ input, context }) => {
			const { db, organizationId } = context;
			const { secretId, secretScope } = input;

			// Verify secret exists and belongs to caller's organization
			if (secretScope === "app") {
				const secret = await getAppSecretById(db, secretId);
				if (!secret) {
					throw createError(ErrorCodes.NOT_FOUND, "Secret not found");
				}
				const scope = await requireAppAccess(context, secret.appId);
				return {
					adapterIds: await listAdaptersUsingSecret(db, {
						...scope,
						secretId,
						secretScope,
					}),
				};
			}
			const secret = await getOrgSecretById(db, organizationId, secretId);
			if (!secret) throw createError(ErrorCodes.NOT_FOUND, "Secret not found");
			return {
				adapterIds: await listAdaptersUsingSecret(db, {
					organizationId,
					secretId,
					secretScope,
				}),
			};
		},
	);

// =============================================================================
// CONTRACT ROUTER
// =============================================================================

/**
 * Contract-based router using os.router() pattern
 */
export const adapterBindingsContractRouter = authedAdapterBindingsOs.router({
	listByAdapter: listByAdapterProcedure,
	listByApp: listByAppProcedure,
	get: getBindingProcedure,
	set: setBindingProcedure,
	delete: deleteBindingProcedure,
	deleteByPath: deleteByPathProcedure,
	validate: validateBindingsProcedure,
	listAdaptersUsingSecret: listAdaptersUsingSecretProcedure,
});

// =============================================================================
// HELPERS
// =============================================================================

async function requireAppAccess(context: OrgContext, appId: string) {
	const { db, organizationId } = context;

	const app = await getAppById(db, appId);
	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "App not found");
	}

	if (app.organizationId !== organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App does not belong to your organization",
		);
	}
	return { organizationId, appId };
}

async function requireAdapterAccess(context: OrgContext, adapterId: string) {
	const adapter = await getAdapterById(context.db, adapterId);
	if (!adapter) {
		throw createError(ErrorCodes.NOT_FOUND, "Adapter not found");
	}
	const app = await requireAppAccess(context, adapter.appId);
	return { adapter, scope: { ...app, adapterId } };
}

function requireAdminOrOwner(context: BaseContext): void {
	if (context.authType !== "user") return;

	if (context.userRole !== "admin" && context.userRole !== "owner") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only admins and owners can manage bindings",
		);
	}
}
