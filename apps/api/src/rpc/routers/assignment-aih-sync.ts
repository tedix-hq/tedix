import type { TediAppAssignmentAihClientSyncResult } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { getManagementClient } from "@tedix/auth/client";
import type { getAppById } from "@tedix/db/queries/app-records";
import type { getTediById } from "@tedix/db/queries/tedi-reads";
import {
	deleteTediAihClientForAssignment,
	syncTediAihClientForAssignment,
} from "../../services/tedi-mcp-access";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function getMgmtClient(context: BaseContext) {
	if (!context.env.DESCOPE_MANAGEMENT_KEY) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"DESCOPE_MANAGEMENT_KEY not configured",
		);
	}
	return getManagementClient(context.env);
}

export async function auditAssignmentChange(
	context: BaseContext,
	organizationId: string,
	action:
		| "tedi_app_assignment.grant_requested"
		| "tedi_app_assignment.granted"
		| "tedi_app_assignment.revoke_requested"
		| "tedi_app_assignment.revoked"
		| "tedi_app_assignment.role_change_requested"
		| "tedi_app_assignment.role_change_rolled_back"
		| "tedi_app_assignment.role_change_recovery_failed"
		| "tedi_app_assignment.role_changed",
	app: { id: string; slug: string },
	tedi: { id: string },
	roles: {
		previousRole?: "operator" | "observer" | null;
		role?: "operator" | "observer";
	},
): Promise<void> {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "tedi_app_assignment",
		resourceId: `fga:${tedi.id}:${app.id}`,
		metadata: {
			...actor.actorMetadata,
			appId: app.id,
			appSlug: app.slug,
			tediId: tedi.id,
			...roles,
		},
	});
}

export function requireAihManagementEnv(context: BaseContext) {
	if (!context.env.DESCOPE_PROJECT_ID || !context.env.DESCOPE_MANAGEMENT_KEY) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Descope AIH management credentials are not configured",
		);
	}
	return {
		DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
	};
}

export function requireSecretsMasterKey(context: BaseContext): string {
	if (!context.env.SECRETS_MASTER_KEY) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"SECRETS_MASTER_KEY not configured",
		);
	}
	return context.env.SECRETS_MASTER_KEY;
}

export async function syncAihClientForAssignment(params: {
	context: BaseContext;
	tedi: NonNullable<Awaited<ReturnType<typeof getTediById>>>;
	app: NonNullable<Awaited<ReturnType<typeof getAppById>>>;
	role: "operator" | "observer";
}) {
	return syncTediAihClientForAssignment({
		db: params.context.db,
		env: params.context.env,
		tedi: params.tedi,
		app: params.app,
		role: params.role,
		createdBy: params.context.user?.sub ?? null,
	});
}

export async function deleteAihClientForAssignment(params: {
	context: BaseContext;
	tedi: NonNullable<Awaited<ReturnType<typeof getTediById>>>;
	app: NonNullable<Awaited<ReturnType<typeof getAppById>>>;
}) {
	return deleteTediAihClientForAssignment({
		db: params.context.db,
		env: params.context.env,
		tedi: params.tedi,
		app: params.app,
	});
}

/**
 * Log an AIH sync outcome.
 *
 * The returned `aihClientSync` field is the contract-level fix; this log stays
 * as the operational breadcrumb that correlates a request with Descope. It
 * escalates to `console.warn` on `skipped` so the log is not itself a place
 * where "no AIH client was touched" reads identically to a clean sync — a
 * skipped sync means the assignment exists in FGA but the tedi has no Descope
 * client for the app, and `reason` says why.
 */
export function logAihSyncOutcome(
	scope: string,
	result: TediAppAssignmentAihClientSyncResult,
) {
	const line = `[TediAppAssignments/AIH] ${scope}: status=${result.status} tedi=${result.tediId} app=${result.appSlug} scopes=${result.scopes.join(",")}${result.reason ? ` reason=${result.reason}` : ""}`;
	if (result.status === "skipped") {
		console.warn(line);
		return;
	}
	console.log(line);
}
