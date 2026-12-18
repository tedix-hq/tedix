import { implement } from "@orpc/server";
import { mcpEventsContract } from "@tedix/api-contract/contracts/mcp-events";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";

export const eventsOs = implement(mcpEventsContract).$context<BaseContext>();
export const authenticatedOs = eventsOs.use(withAuth);
export const messagingReadOs = authenticatedOs.use(AUTHZ.messagingRead);
