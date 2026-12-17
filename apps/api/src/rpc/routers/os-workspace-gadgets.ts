import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { AUTHZ } from "../orpc-authorization";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
export const readOs = authed.use(AUTHZ.osRead);
export const authorOs = authed.use(AUTHZ.osAuthor);
export const runOs = authed.use(AUTHZ.osRun);
