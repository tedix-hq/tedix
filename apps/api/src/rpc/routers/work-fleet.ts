import { implement } from "@orpc/server";
import { workFleetContract } from "@tedix/api-contract/contracts/work-fleet";
import { getWorkFleetProjection } from "@tedix/db/queries/work-items/fleet";
import { withOrg } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { readTedixDeployment } from "../../services/deployed-revisions";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

const workFleetOs = implement(workFleetContract).$context<BaseContext>();
const authOs = workFleetOs.use(withAuth).use(AUTHZ.messagingRead);

const getControlTowerProcedure = authOs.getControlTower
	.use(withOrg)
	.handler(async ({ context }) => {
		// Budget amounts are billing figures; the attention counts stay.
		const { budgets: _budgets, ...fleet } = await getWorkFleetProjection(
			context.db,
			{ orgId: context.organizationId, now: new Date().toISOString() },
		);
		return fleet;
	});

// Release SHAs only: no tenant data, and no Cloudflare account access.
const getDeployedRevisionsProcedure = workFleetOs.getDeployedRevisions
	.use(withAuth)
	.use(withAuthorization("tedis:read", "work:read"))
	.use(withOrg)
	.handler(async ({ context }) => readTedixDeployment(context.env));

export const workFleetContractRouter = workFleetOs.router({
	getControlTower: getControlTowerProcedure,
	getDeployedRevisions: getDeployedRevisionsProcedure,
});
