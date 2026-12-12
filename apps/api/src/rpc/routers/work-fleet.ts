import { implement } from "@orpc/server";
import { workFleetContract } from "@tedix/api-contract/contracts/work-fleet";
import { getWorkFleetProjection } from "@tedix/db/queries/work-items/fleet";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

const workFleetOs = implement(workFleetContract).$context<BaseContext>();
const authOs = workFleetOs.use(withAuth).use(AUTHZ.messagingRead);

const getControlTowerProcedure = authOs.getControlTower
	.use(withOrg)
	.handler(async ({ context }) =>
		getWorkFleetProjection(context.db, {
			orgId: context.organizationId,
			now: new Date().toISOString(),
		}),
	);

export const workFleetContractRouter = workFleetOs.router({
	getControlTower: getControlTowerProcedure,
});
