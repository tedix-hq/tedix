import { implement } from "@orpc/server";
import { organizationMcpGrantProcedures } from "@tedix/api-contract/contracts/organizations-mcp-grants";
import { verifyHumanMcpGrant } from "../../lib/human-mcp-grant-verify";
import type { BaseContext } from "../context";
import { withServiceAuth } from "../service-auth";

/** Internal authorization read used only after the MCP edge validates OAuth. */
export const verifyHumanMcpGrantContract = implement(
	organizationMcpGrantProcedures.verifyMultiOrgMcpGrant,
)
	.$context<BaseContext>()
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		return verifyHumanMcpGrant(context.db, context.env, input, {
			defer: context.waitUntil,
		});
	});
