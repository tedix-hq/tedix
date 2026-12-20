import {
	getBindingByConfigKey,
	validateBindings,
} from "@tedix/api-contract/schemas/adapter-bindings";
import type { AdapterType } from "@tedix/api-contract/schemas/adapters";
import { getAdapterById } from "@tedix/db/queries/adapters";
import { getAppById } from "@tedix/db/queries/app-records";
import { getAppSecretById } from "@tedix/db/queries/app-secrets";
import { getOrgSecretById } from "@tedix/db/queries/organization-secrets";
import type { AppAdapterSecretBinding } from "@tedix/db/schema/app-adapter-secret-bindings";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { OrgContext } from "../org-scope";

export function auditBindingChange(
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

export async function requireAppAccess(context: OrgContext, appId: string) {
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

export async function requireAdapterAccess(
	context: OrgContext,
	adapterId: string,
) {
	const adapter = await getAdapterById(context.db, adapterId);
	if (!adapter) {
		throw createError(ErrorCodes.NOT_FOUND, "Adapter not found");
	}
	const app = await requireAppAccess(context, adapter.appId);
	return { adapter, scope: { ...app, adapterId } };
}

export function requireAdminOrOwner(context: BaseContext): void {
	if (context.authType !== "user") return;

	if (context.userRole !== "admin" && context.userRole !== "owner") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only admins and owners can manage bindings",
		);
	}
}

export async function validateBindingTarget(
	{ db, organizationId }: OrgContext,
	adapterType: AdapterType,
	{
		appId,
		configPath,
		secretId,
		secretScope,
	}: Pick<
		AppAdapterSecretBinding,
		"appId" | "configPath" | "secretId" | "secretScope"
	>,
): Promise<void> {
	if (!getBindingByConfigKey(adapterType, configPath)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Invalid config path '${configPath}' for adapter type '${adapterType}'. ` +
				`Check ADAPTER_TYPE_SPECS for valid binding slots.`,
		);
	}

	if (!["app", "organization"].includes(secretScope)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Invalid secret scope: ${secretScope}. Must be 'app' or 'organization'`,
		);
	}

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
		const secret = await getOrgSecretById(db, organizationId, secretId);
		if (!secret) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization secret not found");
		}
	}
}

export function validateBindingSlots(
	adapterType: AdapterType,
	bindings: readonly Pick<AppAdapterSecretBinding, "configPath">[],
) {
	// Validate binding presence without reading secret values.
	const bindingsMap: Record<string, string | undefined> = {};
	for (const binding of bindings) {
		bindingsMap[binding.configPath] = "bound";
	}

	return validateBindings(adapterType, bindingsMap, { includeWarnings: true });
}
