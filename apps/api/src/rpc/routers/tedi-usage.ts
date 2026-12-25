import { implement } from "@orpc/server";
import { tediUsageContract } from "@tedix/api-contract/contracts/tedi-usage";
import type { BaseContext } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { readTediCallCosts, readTediUsage } from "./tedi-usage-queries";

const tediUsageOs = implement(tediUsageContract).$context<BaseContext>();
const authedOs = tediUsageOs.use(withAuth);

// Costs: people read them on an agent's page; agents are refused.
const getTediUsageProcedure = authedOs.getTediUsage
	.use(withAuthorization("tedis:read", "billing:read"))
	.handler(({ input, context }) => readTediUsage(context, input));

const getCallCostsProcedure = authedOs.getCallCosts
	.use(withAuthorization("tedis:read", "billing:read"))
	.handler(({ input, context }) => readTediCallCosts(context, input));

export const tediUsageContractRouter = tediUsageOs.router({
	getTediUsage: getTediUsageProcedure,
	getCallCosts: getCallCostsProcedure,
});
