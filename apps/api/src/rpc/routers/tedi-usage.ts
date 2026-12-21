import { implement } from "@orpc/server";
import { tediUsageContract } from "@tedix/api-contract/contracts/tedi-usage";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { readTediCallCosts, readTediUsage } from "./tedi-usage-queries";

const tediUsageOs = implement(tediUsageContract).$context<BaseContext>();
const authedOs = tediUsageOs.use(withAuth);

const getTediUsageProcedure = authedOs.getTediUsage
	.use(AUTHZ.tedisRead)
	.handler(({ input, context }) => readTediUsage(context, input));

const getCallCostsProcedure = authedOs.getCallCosts
	.use(AUTHZ.tedisRead)
	.handler(({ input, context }) => readTediCallCosts(context, input));

export const tediUsageContractRouter = tediUsageOs.router({
	getTediUsage: getTediUsageProcedure,
	getCallCosts: getCallCostsProcedure,
});
