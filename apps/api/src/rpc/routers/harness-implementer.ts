import { implement } from "@orpc/server";
import { harnessContract } from "@tedix/api-contract/contracts/harness";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";

export const harnessOs = implement(harnessContract).$context<BaseContext>();
export const authed = harnessOs.use(withAuth);
export const platformAdmin = authed.use(AUTHZ.platformAdmin);
