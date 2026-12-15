import { implement } from "@orpc/server";
import { analyticsContract } from "@tedix/api-contract/contracts/analytics";
import type { BaseContext } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";

export const analyticsOs = implement(analyticsContract).$context<BaseContext>();
export const authedAnalyticsOs = analyticsOs.use(withAuth);
