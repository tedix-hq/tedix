import { getManagementClient } from "@tedix/auth/client";
import { deleteAppRelation } from "@tedix/auth/fga-app-access";
import { getAppById } from "@tedix/db/queries/app-records";
import { getDescopeAihDriftReport } from "../../services/descope-aih-drift-load";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireAihEnv } from "./descope-aih-env";
import { assertAihManagementAccess, authedOs } from "./descope-aih-shared";

export const auditDriftProcedure = authedOs.auditDrift
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		return getDescopeAihDriftReport({
			db: context.db,
			env: aihEnv,
		});
	});

export const repairStaleFgaRelationProcedure = authedOs.repairStaleFgaRelation
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const app = await getAppById(context.db, input.appId);
		if (app) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Refusing FGA repair because the referenced D1 app still exists",
			);
		}

		const dryRun = input.dryRun ?? true;
		if (!dryRun) {
			await deleteAppRelation(
				getManagementClient(context.env),
				input.targetUserId,
				input.appId,
				input.relation,
			);
		}

		return {
			appId: input.appId,
			targetUserId: input.targetUserId,
			relation: input.relation,
			dryRun,
			deleted: !dryRun,
		};
	});

export const auditOrganizationDriftProcedure = authedOs.auditOrganizationDrift
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => {
		if (!context.organizationId) {
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		}
		return getDescopeAihDriftReport({
			db: context.db,
			env: requireAihEnv(context.env),
			organizationId: context.organizationId,
		});
	});
