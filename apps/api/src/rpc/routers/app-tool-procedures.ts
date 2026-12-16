import { implement } from "@orpc/server";
import { appToolsContract } from "@tedix/api-contract/contracts/app-tools";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const appToolsOs = implement(appToolsContract).$context<BaseContext>();
export const authedAppToolsOs = appToolsOs.use(withAuth);
