import { implement } from "@orpc/server";
import { appAdaptersContract } from "@tedix/api-contract/contracts/app-adapters";
import { AUTHZ } from "../orpc-authorization";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const appAdaptersOs =
	implement(appAdaptersContract).$context<BaseContext>();
const authedAppAdaptersOs = appAdaptersOs.use(withAuth);
export const readAppAdaptersOs = authedAppAdaptersOs.use(AUTHZ.appsRead);
export const manageAppAdaptersOs = authedAppAdaptersOs.use(AUTHZ.appsWrite);
