/** Manages tedi ↔ app authorization via Descope FGA. */
import { implement } from "@orpc/server";
import { tediAppAssignmentsContract } from "@tedix/api-contract/contracts/tedi-app-assignments";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { getAssignedAppRoles } from "@tedix/auth/fga";
import {
	deleteAppRelation,
	getAppRoleStateForMutation,
	grantAppObserver,
	grantAppOperator,
	revokeAppAccess,
} from "@tedix/auth/fga-app-access";
import { getAppById } from "@tedix/db/queries/app-records";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import {
	auditAssignmentChange,
	deleteAihClientForAssignment,
	getMgmtClient,
	logAihSyncOutcome,
	syncAihClientForAssignment,
} from "./assignment-aih-sync";
import {
	previewManagedByTedi,
	reconcileManagedByTedi,
} from "./assignment-managed";
import {
	mcpAccessHealthProcedure,
	repairMcpAccessBatchProcedure,
	runMcpAccessHealthWorkflowProcedure,
	validateMcpAccessBatchProcedure,
	validateMcpAccessProcedure,
} from "./assignment-mcp-access";
import {
	listByApp,
	listByTedi,
	listFgaRelationsByApp,
	listFgaRelationsByTedi,
} from "./assignment-reads";

const assignmentsOs = implement(
	tediAppAssignmentsContract,
).$context<BaseContext>();
const authedOs = assignmentsOs.use(withAuth);

/**
 * Create a tedi ↔ app assignment via FGA.
 */
const createAssignmentProcedure = authedOs.create
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const app = await getAppById(context.db, input.appId);
		if (!app || app.organizationId !== orgId) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"App not found in your organization",
			);
		}

		const tedi = await getTediById(context.db, input.tediId);
		if (!tedi || tedi.organizationId !== orgId) {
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
	});

/**
 * Delete a tedi ↔ app assignment.
 * assignmentId format: fga:{tediId}:{appId}
 */
const deleteAssignmentProcedure = authedOs.delete
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const parts = input.assignmentId.split(":");
		if (parts[0] !== "fga" || parts.length !== 3) {
			throw createError(ErrorCodes.NOT_FOUND, "Invalid assignment ID format");
		}
		const [, tediId, appId] = parts;

		const tedi = await getTediById(context.db, tediId!);
		if (!tedi || tedi.organizationId !== orgId || !tedi.descopeUserId) {
			throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
		}
		const app = await getAppById(context.db, appId!);
		if (!app || app.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
		}

		const mgmt = getMgmtClient(context);
		const previousRole =
			(await getAssignedAppRoles(mgmt, tedi.descopeUserId, [app.id]))[app.id] ??
			null;
		await auditAssignmentChange(
			context,
			orgId,
			"tedi_app_assignment.revoke_requested",
			app,
			tedi,
			{ previousRole },
		);
		await revokeAppAccess(mgmt, tedi.descopeUserId, appId!);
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
	});

/**
 * Update the role of a tedi ↔ app assignment.
 */
const updateRoleProcedure = authedOs.updateRole
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const parts = input.assignmentId.split(":");
		if (parts[0] !== "fga" || parts.length !== 3) {
			throw createError(ErrorCodes.NOT_FOUND, "Invalid assignment ID format");
		}
		const [, tediId, appId] = parts;

		const tedi = await getTediById(context.db, tediId!);
		if (!tedi || tedi.organizationId !== orgId || !tedi.descopeUserId) {
			throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
		}
		const app = await getAppById(context.db, appId!);
		if (!app || app.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "Assignment not found");
		}

		const mgmt = getMgmtClient(context);
		const original = await getAppRoleStateForMutation(
			mgmt,
			tedi.descopeUserId,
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
				? grantAppOperator(mgmt, tedi.descopeUserId!, app.id)
				: grantAppObserver(mgmt, tedi.descopeUserId!, app.id);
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
					await deleteAppRelation(mgmt, tedi.descopeUserId, app.id, oldRole);
				}
				const applied = await getAppRoleStateForMutation(
					mgmt,
					tedi.descopeUserId,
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
						await deleteAppRelation(
							mgmt,
							tedi.descopeUserId,
							app.id,
							targetRole,
						);
					} catch {
						// A failed response can still have applied. Final readback decides.
					}
				}
				let recovered = false;
				try {
					const restored = await getAppRoleStateForMutation(
						mgmt,
						tedi.descopeUserId,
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
			appId: appId!,
			tediId: tediId!,
			role: input.role,
			assignedBy: null,
			createdAt: now,
			updatedAt: now,
			aihClientSync: syncResult,
		};
	});

// =============================================================================
// CONTRACT ROUTER
// =============================================================================

export const tediAppAssignmentsContractRouter = assignmentsOs.router({
	listByApp,
	listByTedi,
	listFgaRelationsByApp,
	listFgaRelationsByTedi,
	previewManagedByTedi,
	reconcileManagedByTedi,
	validateMcpAccess: validateMcpAccessProcedure,
	validateMcpAccessBatch: validateMcpAccessBatchProcedure,
	repairMcpAccessBatch: repairMcpAccessBatchProcedure,
	mcpAccessHealth: mcpAccessHealthProcedure,
	runMcpAccessHealthWorkflow: runMcpAccessHealthWorkflowProcedure,
	create: createAssignmentProcedure,
	delete: deleteAssignmentProcedure,
	updateRole: updateRoleProcedure,
});
