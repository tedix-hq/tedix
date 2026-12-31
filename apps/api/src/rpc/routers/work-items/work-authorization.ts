import { implement } from "@orpc/server";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import type { BaseContext } from "../../orpc";
import {
	withAuthorization,
	withBillingFiguresPerReader,
} from "../../orpc-authorization";
import { withAuth } from "../../orpc-forwarded-identity";

export const workItemsOs = implement(workItemsContract).$context<BaseContext>();
const signedInOs = workItemsOs.use(withAuth);
/** On the shared builder, so a Work read added later is covered too. */
export const authOs = signedInOs.use(withBillingFiguresPerReader);

const authorizedFactoryOs = signedInOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each handler enforces organization scope plus its operation-specific member, owner, or executor policy",
		},
		"mcp:messaging.write",
	),
);
export const factoryOs = authorizedFactoryOs.use(withBillingFiguresPerReader);
/** The handler projects the attempt page alongside its original Work request. */
export const listAttemptsOs = authorizedFactoryOs.listAttempts;

export const cliLedgerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each ledger verifies Work Item organization access before reading scoped rows",
		},
		"mcp:work.read",
	),
);

/**
 * Dedicated scope that lets a NON-HUMAN principal fix a Work Item's acceptance
 * contract. Modelled on EARNED_DELEGATION_GOVERN_SCOPE: ordinary agent and org
 * keys fail closed, and `platform:admin` alone is deliberately NOT sufficient — the
 * MCP Work administration translates to this scope for machine credentials.
 * Owner-host sessions retain the owner's verified MCP grant and agent identity.
 */
export const WORK_ACCEPT_SCOPE = "work:accept";

export function hasWorkAcceptanceScope(
	context: Pick<
		BaseContext,
		"authType" | "apiKey" | "tediScopes" | "ownerHostSessionId" | "user"
	>,
): boolean {
	// The caller must resolve the owner-host session before using this grant.
	// Ordinary human acceptance uses membership and project operator policy.
	if (context.authType === "user") {
		return Boolean(
			context.ownerHostSessionId &&
			Array.isArray(context.user?.scopes) &&
			context.user.scopes.includes("mcp:work.admin"),
		);
	}
	const scopes = [
		...(context.apiKey?.scopes ?? []),
		...(context.tediScopes ?? []),
	];
	return scopes.includes(WORK_ACCEPT_SCOPE);
}
