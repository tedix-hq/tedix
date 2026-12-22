import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type {
	AssignmentIdParam,
	CreateTediAppAssignmentInput,
	UpdateTediAppAssignmentRoleInput,
} from "@tedix/api-contract/schemas/tedi-app-assignments";
import { getAssignedAppRoles } from "@tedix/auth/fga";
import {
	deleteAppRelation,
	getAppRoleStateForMutation,
	grantAppObserver,
	grantAppOperator,
	revokeAppAccess,
} from "@tedix/auth/fga-app-access";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { OrgContext } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import {
	auditAssignmentChange,
	deleteAihClientForAssignment,
	getMgmtClient,
	logAihSyncOutcome,
	syncAihClientForAssignment,
} from "./assignment-aih-sync";

async function resolveAssignment(context: OrgContext, assignmentId: string) {
	const parts = assignmentId.split(":");
	if (parts[0] !== "fga" || parts.length !== 3) {
		throw createError(ErrorCodes.NOT_FOUND, "Invalid assignment ID format");
	}
	const [, tediId, appId] = parts;
	const { db, organizationId } = context;

	const tedi = await getTediByIdForOrganization(db, tediId!, organizationId);
	if (!tedi?.descopeUserId) {
		throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
	}
	const app = await getAppByIdForOrganization(db, appId!, organizationId);
	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
	}
	return { app, tedi, descopeUserId: tedi.descopeUserId };
}

export async function createAssignment({
	input,
	context,
}: {
	input: CreateTediAppAssignmentInput;
	context: OrgContext;
}) {
	const orgId = context.organizationId;

	const app = await getAppByIdForOrganization(context.db, input.appId, orgId);
	if (!app) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"App not found in your organization",
		);
	}

	const tedi = await getTediByIdForOrganization(
		context.db,
		input.tediId,
		orgId,
	);
	if (!tedi) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Tedi not found in your organization",
		);
	}

	if (!tedi.descopeUserId) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Tedi has no Descope identity — run auth migration",
		);
	}

	const mgmt = getMgmtClient(context);
	const existingRoles = await getAssignedAppRoles(mgmt, tedi.descopeUserId, [
		app.id,
	]);
	if (existingRoles[app.id]) {
		throw createError(
			ErrorCodes.CONFLICT,
			"This tedi is already assigned to this app",
		);
	}

	const role = input.role ?? "operator";
	await auditAssignmentChange(
		context,
		orgId,
		"tedi_app_assignment.grant_requested",
		app,
		tedi,
		{ role },
	);
	if (role === "operator") {
		await grantAppOperator(mgmt, tedi.descopeUserId, app.id);
	} else {
		await grantAppObserver(mgmt, tedi.descopeUserId, app.id);
	}
	await auditAssignmentChange(
		context,
		orgId,
		"tedi_app_assignment.granted",
		app,
		tedi,
		{ role },
	);

	const syncResult = await syncAihClientForAssignment({
		context,
		tedi,
		app,
		role,
	});

	const now = new Date().toISOString();
	// The FGA grant above succeeded; the AIH sync is a separate effect that
	// may legitimately have been skipped. Return it so the caller can tell
	// "assigned and MCP-credentialed" from "assigned only".
	const result = {
		id: `fga:${tedi.id}:${app.id}`,
		organizationId: orgId,
		appId: app.id,
		tediId: tedi.id,
		role,
		assignedBy: context.user?.sub ?? null,
		createdAt: now,
		updatedAt: now,
		aihClientSync: syncResult,
	};

	logAihSyncOutcome("create", syncResult);
	return result;
}

export async function deleteAssignment({
	input,
	context,
}: {
	input: AssignmentIdParam;
	context: OrgContext;
}) {
	const orgId = context.organizationId;
	const { app, tedi, descopeUserId } = await resolveAssignment(
		context,
		input.assignmentId,
	);

	const mgmt = getMgmtClient(context);
	const previousRole =
		(await getAssignedAppRoles(mgmt, descopeUserId, [app.id]))[app.id] ?? null;
	await auditAssignmentChange(
		context,
		orgId,
		"tedi_app_assignment.revoke_requested",
		app,
		tedi,
		{ previousRole },
	);
	await revokeAppAccess(mgmt, descopeUserId, app.id);
	await auditAssignmentChange(
		context,
		orgId,
		"tedi_app_assignment.revoked",
		app,
		tedi,
		{ previousRole },
	);
	const syncResult = await deleteAihClientForAssignment({
		context,
		tedi,
		app,
	});

	// `delete` keeps the shared `SuccessResponseSchema` output — a skipped AIH
	// delete means there was no client to remove, which does not weaken the
	// revocation the caller asked for. The log still distinguishes it.
	logAihSyncOutcome("delete", syncResult);
	return { success: true as const, message: "Assignment removed" };
}

export async function updateAssignmentRole({
	input,
	context,
}: {
	input: AssignmentIdParam & UpdateTediAppAssignmentRoleInput;
	context: OrgContext;
}) {
	const orgId = context.organizationId;
	const { app, tedi, descopeUserId } = await resolveAssignment(
		context,
		input.assignmentId,
	);

	const mgmt = getMgmtClient(context);
	const original = await getAppRoleStateForMutation(
		mgmt,
		descopeUserId,
		app.id,
	);
	const previousRole = original.operator
		? "operator"
		: original.observer
			? "observer"
			: null;
	if (!previousRole) {
		throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
	}
	const targetRole = input.role;
	const oldRole = targetRole === "operator" ? "observer" : "operator";
	const needsGrant = !original[targetRole];
	const needsRemoval = original[oldRole];
	const grant = (role: "operator" | "observer") =>
		role === "operator"
			? grantAppOperator(mgmt, descopeUserId, app.id)
			: grantAppObserver(mgmt, descopeUserId, app.id);
	if (needsGrant || needsRemoval) {
		await auditAssignmentChange(
			context,
			orgId,
			"tedi_app_assignment.role_change_requested",
			app,
			tedi,
			{ previousRole, role: targetRole },
		);
		let attemptedGrant = false;
		let attemptedRemoval = false;
		try {
			if (needsGrant) {
				attemptedGrant = true;
				await grant(targetRole);
			}
			if (needsRemoval) {
				attemptedRemoval = true;
				await deleteAppRelation(mgmt, descopeUserId, app.id, oldRole);
			}
			const applied = await getAppRoleStateForMutation(
				mgmt,
				descopeUserId,
				app.id,
			);
			if (!applied[targetRole] || applied[oldRole]) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "App FGA role change did not reach the target state",
				});
			}
		} catch {
			// Provider failures can arrive after the effect was applied. Restore
			// the original relation set, then verify it before claiming recovery.
			if (attemptedRemoval && original[oldRole]) {
				try {
					await grant(oldRole);
				} catch {
					// A failed response can still have applied. Final readback decides.
				}
			}
			if (attemptedGrant && !original[targetRole]) {
				try {
					await deleteAppRelation(mgmt, descopeUserId, app.id, targetRole);
				} catch {
					// A failed response can still have applied. Final readback decides.
				}
			}
			let recovered = false;
			try {
				const restored = await getAppRoleStateForMutation(
					mgmt,
					descopeUserId,
					app.id,
				);
				recovered =
					restored.operator === original.operator &&
					restored.observer === original.observer;
			} catch {
				// Without provider readback, recovery cannot be claimed.
			}
			try {
				await auditAssignmentChange(
					context,
					orgId,
					recovered
						? "tedi_app_assignment.role_change_rolled_back"
						: "tedi_app_assignment.role_change_recovery_failed",
					app,
					tedi,
					{ previousRole, role: targetRole },
				);
			} catch {
				console.error("[FGA] Role change recovery audit unavailable");
			}
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				recovered
					? "Role change failed; original access was restored"
					: "Role change failed; access requires reconciliation",
			);
		}
		await auditAssignmentChange(
			context,
			orgId,
			"tedi_app_assignment.role_changed",
			app,
			tedi,
			{ previousRole, role: targetRole },
		);
	}
	const syncResult = await syncAihClientForAssignment({
		context,
		tedi,
		app,
		role: input.role,
	});

	const now = new Date().toISOString();
	logAihSyncOutcome("updateRole", syncResult);

	// A role change is only fully applied once the AIH client carries the new
	// role's scopes. Surface the sync outcome so a skipped re-scope is not
	// reported as a completed role change.
	return {
		id: input.assignmentId,
		organizationId: orgId,
		appId: app.id,
		tediId: tedi.id,
		role: input.role,
		assignedBy: null,
		createdAt: now,
		updatedAt: now,
		aihClientSync: syncResult,
	};
}
