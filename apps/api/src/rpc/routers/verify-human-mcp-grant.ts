import { implement } from "@orpc/server";
import { organizationMcpGrantProcedures } from "@tedix/api-contract/contracts/organizations-mcp-grants";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import { d1ClientFactory } from "@tedix/db/d1-client-factory";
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
		// A replica may still allow an installation just removed on the
		// primary, so the primary answers first. The request's own session
		// (replica-first for this path) is the fallback while the primary
		// cannot answer. Inventory rows for clients the allowlist does not
		// admit are written after the response; the decision never waits.
		const d1 = isD1CoreStore(context.env);
		const options = {
			defer: context.waitUntil,
			...(d1 ? { replicaDb: () => context.db } : {}),
		};
		const primary = {
			db: d1
				? d1ClientFactory().createDbSession(
						context.env.DB,
						null,
						"first-primary",
					).db
				: coreDb(context.env),
		};
		return verifyHumanMcpGrant(primary.db, context.env, input, options);
	});
