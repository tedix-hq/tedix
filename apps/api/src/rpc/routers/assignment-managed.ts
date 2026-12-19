import { implement } from "@orpc/server";
import { tediAppAssignmentsContract } from "@tedix/api-contract/contracts/tedi-app-assignments";
import type {
	ManagedTediAppAssignment,
	TediAppAssignmentAihClientSyncResult,
} from "@tedix/api-contract/schemas/tedi-app-assignments";
import { computeManagedAssignmentsForTedi } from "@tedix/auth/app-assignment-policy";
import {
	grantAppObserver,
	grantAppOperator,
	revokeAppAccess,
} from "@tedix/auth/fga-app-access";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import {
	deleteAihClientForAssignment,
	getMgmtClient,
	logAihSyncOutcome,
	syncAihClientForAssignment,
} from "./assignment-aih-sync";
import { loadCurrentAssignmentsForTedi } from "./assignment-reads";

const assignmentsOs = implement(
	tediAppAssignmentsContract,
).$context<BaseContext>();
const authedOs = assignmentsOs.use(withAuth);

/**
 * Operator includes everything observer grants, so a tedi already holding
 * operator satisfies a desired observer assignment. Reconcile never downgrades
 * an existing grant.
 */
function roleCovers(currentRole: string, desiredRole: string): boolean {
	return currentRole === desiredRole || currentRole === "operator";
}

async function loadManagedPreviewForTedi(
	context: BaseContext,
	orgId: string,
	tediId: string,
) {
	const { tedi, current } = await loadCurrentAssignmentsForTedi(
		context,
		orgId,
		tediId,
	);
	const orgApps = await getAppsByOrganization(context.db, orgId);
	const desired = computeManagedAssignmentsForTedi(
		orgApps.map((app) => ({
			id: app.id,
			name: app.name,
			slug: app.slug,
			metadata: getAppMetadataJson(app),
		})),
		{
			id: tedi.id,
			slug: tedi.slug,
			mcpCapabilityProfile: tedi.mcpCapabilityProfile,
			tags: tedi.tags,
		},
	).map<ManagedTediAppAssignment>((assignment) => ({
		appId: assignment.appId,
		appSlug: assignment.appSlug,
		appName: assignment.appName,
		role: assignment.role,
		reason: `assignmentConfig(profile-default:${tedi.mcpCapabilityProfile ?? "standard"})`,
	}));

	const currentByAppId = new Map(
		current.map((assignment) => [assignment.appId, assignment]),
	);
	const desiredByAppId = new Map(
		desired.map((assignment) => [assignment.appId, assignment]),
	);

	const isCovered = (assignment: { appId: string; role: string }) => {
		const currentRole = currentByAppId.get(assignment.appId)?.role;
		return !!currentRole && roleCovers(currentRole, assignment.role);
	};
	const missing = desired.filter((assignment) => !isCovered(assignment));
	const unchanged = desired.filter(isCovered);
	const extra = current.filter((assignment) => {
		const desiredAssignment = desiredByAppId.get(assignment.appId);
		return (
			!desiredAssignment || !roleCovers(assignment.role, desiredAssignment.role)
		);
	});

	return {
		tedi,
		current,
		desired,
		missing,
		extra,
		unchanged,
	};
}

/**
 * Preview the config-driven assignment baseline for a tedi.
 */
export const previewManagedByTedi = authedOs.previewManagedByTedi
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const preview = await loadManagedPreviewForTedi(
			context,
			orgId,
			input.tediId,
		);

		return {
			tediId: preview.tedi.id,
			current: preview.current,
			desired: preview.desired,
			missing: preview.missing,
			extra: preview.extra,
			unchanged: preview.unchanged,
		};
	});

/**
 * Reconcile config-driven assignments into FGA.
 */
export const reconcileManagedByTedi = authedOs.reconcileManagedByTedi
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const preview = await loadManagedPreviewForTedi(
			context,
			orgId,
			input.tediId,
		);
		const dryRun = input.dryRun ?? false;
		const pruneExtra = input.pruneExtra ?? false;
		const aihClientSyncs: TediAppAssignmentAihClientSyncResult[] = [];

		if (!preview.tedi.descopeUserId) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Tedi has no Descope identity — run auth migration",
			);
		}

		if (!dryRun) {
			const mgmt = getMgmtClient(context);
			const currentByAppId = new Map(
				preview.current.map((assignment) => [assignment.appId, assignment]),
			);
			const orgApps = await getAppsByOrganization(context.db, orgId);
			const appsById = new Map(orgApps.map((app) => [app.id, app]));

			for (const assignment of preview.missing) {
				const currentAssignment = currentByAppId.get(assignment.appId);
				if (currentAssignment) {
					await revokeAppAccess(
						mgmt,
						preview.tedi.descopeUserId,
						assignment.appId,
					);
				}

				if (assignment.role === "operator") {
					await grantAppOperator(
						mgmt,
						preview.tedi.descopeUserId,
						assignment.appId,
					);
				} else {
					await grantAppObserver(
						mgmt,
						preview.tedi.descopeUserId,
						assignment.appId,
					);
				}
			}

			if (pruneExtra) {
				for (const assignment of preview.extra) {
					const desiredAssignment = preview.desired.find(
						(candidate) => candidate.appId === assignment.appId,
					);
					if (desiredAssignment && desiredAssignment.role !== assignment.role) {
						continue;
					}
					await revokeAppAccess(
						mgmt,
						preview.tedi.descopeUserId,
						assignment.appId,
					);
					const app = appsById.get(assignment.appId);
					if (app) {
						const deleteResult = await deleteAihClientForAssignment({
							context,
							tedi: preview.tedi,
							app,
						});
						aihClientSyncs.push(deleteResult);
						logAihSyncOutcome("reconcile/prune", deleteResult);
					}
				}
			}

			for (const assignment of preview.desired) {
				const app = appsById.get(assignment.appId);
				if (!app) continue;
				const syncResult = await syncAihClientForAssignment({
					context,
					tedi: preview.tedi,
					app,
					role:
						currentByAppId.get(assignment.appId)?.role === "operator"
							? "operator"
							: assignment.role,
				});
				aihClientSyncs.push(syncResult);
				logAihSyncOutcome("reconcile/desired", syncResult);
			}
		}

		return {
			tediId: preview.tedi.id,
			dryRun,
			pruneExtra,
			aihClientSyncs,
			current: preview.current,
			desired: preview.desired,
			missing: preview.missing,
			extra: preview.extra,
			unchanged: preview.unchanged,
			added: preview.missing,
			removed: pruneExtra ? preview.extra : [],
		};
	});
