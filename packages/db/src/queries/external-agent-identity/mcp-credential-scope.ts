import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema-pg/tables/external-agents";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";

export function joinActivePrincipal(db: DbClient) {
	const activeSession = alias(externalAgentSessions, "active_session");
	const activePrincipal = alias(externalAgentPrincipals, "active_principal");
	return and(
		eq(activePrincipal.organizationId, activeSession.organizationId),
		eq(activePrincipal.id, activeSession.principalId),
	);
}

export function activeSessionScope(
	db: DbClient,
	input: {
		organizationId: string;
		principalId: string;
		sessionId: string;
	},
) {
	const activeSession = alias(externalAgentSessions, "active_session");
	return and(
		eq(activeSession.organizationId, input.organizationId),
		eq(activeSession.principalId, input.principalId),
		eq(activeSession.id, input.sessionId),
		eq(activeSession.status, "active"),
	);
}

/**
 * References the `active_principal` alias of the enclosing statement. The
 * retired `api_key` binding stays refused even if such a principal is set
 * active again.
 */
export function supportedPrincipalBinding() {
	return sql`active_principal.credential_binding_type != 'api_key'`;
}
