import {
	apiKeys,
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema-pg/core";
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

/** References the `active_principal` alias of the enclosing statement. */
export function activePrincipalKey(db: DbClient, now: ReturnType<typeof sql>) {
	return sql`(active_principal.credential_binding_type != 'api_key' OR EXISTS (
  SELECT 1 FROM ${apiKeys} AS issuance_key
  WHERE issuance_key.id = active_principal.credential_binding_id
   AND issuance_key.organization_id = active_principal.organization_id
   AND issuance_key.status = 'active'
   AND (issuance_key.expires_at IS NULL OR issuance_key.expires_at > ${now})
 ))`;
}
