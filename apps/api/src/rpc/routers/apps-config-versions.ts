import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import {
	activateAppConfigVersion,
	createAppConfigVersion,
	listAppConfigVersions,
	publishAppConfigVersion,
} from "@tedix/db/queries/app-config-versions";
import { requireAppForOrg } from "../app-scope";
import { auditActor } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

export const listConfigVersionsProcedure = authedAppsOs.listConfigVersions
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;
		const orgId = requireOrgId(context);
		await requireAppForOrg(db, orgId, appId);
		return listAppConfigVersions(db, appId);
	});

export const createConfigVersionProcedure = authedAppsOs.createConfigVersion
	.use(AUTHZ.appsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const orgId = requireOrgId(context);
		await requireAppForOrg(db, orgId, input.appId);
		return createAppConfigVersion(db, {
			...input,
			createdBy: auditActor(context).actorId,
		});
	});

export const publishConfigVersionProcedure = authedAppsOs.publishConfigVersion
	.use(AUTHZ.appsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const orgId = requireOrgId(context);
		await requireAppForOrg(db, orgId, input.appId);
		return publishAppConfigVersion(db, {
			...input,
			publishedBy: auditActor(context).actorId,
		});
	});

export const activateConfigVersionProcedure = authedAppsOs.activateConfigVersion
	.use(AUTHZ.appsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const orgId = requireOrgId(context);
		await requireAppForOrg(db, orgId, input.appId);
		return activateAppConfigVersion(db, {
			...input,
			activatedBy: auditActor(context).actorId,
		});
	});
