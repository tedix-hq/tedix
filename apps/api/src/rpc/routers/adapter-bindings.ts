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
import type { AdapterType } from "@tedix/api-contract/schemas/adapters";
import {
	deleteBinding,
	listAdaptersUsingSecret,
	setBinding,
} from "@tedix/db/queries/app-adapter-secret-bindings/mutations";
import {
	getBindingScope,
	listBindingsForApp,
} from "@tedix/db/queries/app-adapter-secret-bindings/reads";
import { getAppSecretById } from "@tedix/db/queries/app-secrets";
import { getOrgSecretById } from "@tedix/db/queries/organization-secrets";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { withAuth } from "../orpc-forwarded-identity";
import {
	auditBindingChange,
	requireAdapterAccess,
	requireAdminOrOwner,
	requireAppAccess,
	validateBindingSlots,
	validateBindingTarget,
} from "./adapter-bindings-helpers";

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

		await validateBindingTarget(
			context,
			adapter.adapterType as AdapterType,
			input,
		);

		// Create/update the binding
		const binding = await setBinding(
			db,
			adapterId,
			appId,
			configPath,
			secretId,
			secretScope,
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

/**
 * Validate bindings for an adapter against ADAPTER_TYPE_SPECS
 */
export const validateBindingsProcedure = readAdapterBindingsOs.validate.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { adapterId } = input;

		const { adapter, scope } = await requireAdapterAccess(context, adapterId);

		const bindings = await listBindingsForApp(db, scope);
		const result = validateBindingSlots(
			adapter.adapterType as AdapterType,
			bindings,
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
