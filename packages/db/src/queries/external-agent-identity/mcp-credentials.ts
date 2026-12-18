import { jsonWrite, jsonParameter } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { and, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { apiKeys as d1ApiKeys } from "../../schema/api-keys";
import {
	type ExternalAgentMcpCredential,
	type ExternalAgentPrincipal,
	type ExternalAgentSession,
	externalAgentBindingCleanup as d1ExternalAgentBindingCleanup,
	externalAgentMcpCredentials as d1ExternalAgentMcpCredentials,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import { noOutstandingProviderCleanup } from "./mcp-credential-reaping";
import { ExternalAgentIdentityError } from "./principals";
import { diagnoseMutableSession } from "./session-state";
import { isPostgresUnavailable } from "../../utils/d1-retry";
import { prefixedColumns } from "../../utils/select";

export async function recordExternalAgentMcpCredential(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		/** OAuth client id of the Descope client; null for federated credentials. */
		clientId?: string | null;
		scopes?: string[];
		mcpServerId: string;
		mcpServerUrl: string;
		issuedAt: string;
		expiresAt: string;
	},
): Promise<ExternalAgentMcpCredential> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const activeSession = alias(externalAgentSessions, "active_session");
	const activePrincipal = alias(externalAgentPrincipals, "active_principal");
	const insert = () =>
		db
			.insert(externalAgentMcpCredentials)
			.select(
				db
					.select({
						id: sql<string>`${input.id}`.as("id"),
						organizationId: sql<string>`${input.organizationId}`.as(
							"organization_id",
						),
						principalId: sql<string>`${input.principalId}`.as("principal_id"),
						sessionId: sql<string>`${input.sessionId}`.as("session_id"),
						clientRecordId: sql<string>`${input.clientRecordId}`.as(
							"client_record_id",
						),
						clientId: sql<string | null>`${input.clientId ?? null}`.as(
							"client_id",
						),
						scopes: sql<
							string[] | null
						>`${input.scopes ? jsonParameter(db, input.scopes) : null}`.as(
							"scopes",
						),
						mcpServerId: sql<string>`${input.mcpServerId}`.as("mcp_server_id"),
						mcpServerUrl: sql<string>`${input.mcpServerUrl}`.as(
							"mcp_server_url",
						),
						status: sql<"active">`'active'`.as("status"),
						issuedAt: sql<string>`${input.issuedAt}`.as("issued_at"),
						expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
						revokedAt: sql<null>`NULL`.as("revoked_at"),
					})
					.from(activeSession)
					.innerJoin(activePrincipal, joinActivePrincipal(db))
					.where(
						and(
							activeSessionScope(db, input),
							eq(activePrincipal.status, "active"),
							activePrincipalKey(db, sql`${input.issuedAt}`),
						),
					),
			)
			.onConflictDoNothing()
			.returning({ id: externalAgentMcpCredentials.id });
	// The insert is idempotent on clientRecordId: when a dropped connection
	// hides whether it committed, the retry either inserts or finds the same row.
	const inserted = await insert().catch((error: unknown) => {
		if (!isPostgresUnavailable(error)) throw error;
		return insert();
	});
	if (!inserted[0]) {
		const existingRows = await db
			.select()
			.from(externalAgentMcpCredentials)
			.where(
				eq(externalAgentMcpCredentials.clientRecordId, input.clientRecordId),
			)
			.limit(1);
		const existing = existingRows[0];
		if (existing) {
			if (
				existing.organizationId === input.organizationId &&
				existing.principalId === input.principalId &&
				existing.sessionId === input.sessionId &&
				existing.mcpServerId === input.mcpServerId &&
				existing.mcpServerUrl === input.mcpServerUrl &&
				existing.issuedAt === input.issuedAt &&
				existing.expiresAt === input.expiresAt
			) {
				return existing;
			}
			throw new ExternalAgentIdentityError(
				"binding_conflict",
				"MCP client record is already bound to another external-agent credential",
			);
		}
		await diagnoseMutableSession(db, input);
	}
	const rows = await db
		.select()
		.from(externalAgentMcpCredentials)
		.where(eq(externalAgentMcpCredentials.id, inserted[0]!.id))
		.limit(1);
	return rows[0]!;
}

export async function revokeExternalAgentMcpCredential(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		revokedAt: string;
	},
): Promise<ExternalAgentMcpCredential> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const rows = await db
		.update(externalAgentMcpCredentials)
		.set({ status: "revoked", revokedAt: params.revokedAt })
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, params.organizationId),
				eq(externalAgentMcpCredentials.principalId, params.principalId),
				eq(externalAgentMcpCredentials.sessionId, params.sessionId),
				eq(externalAgentMcpCredentials.clientRecordId, params.clientRecordId),
				eq(externalAgentMcpCredentials.status, "active"),
			),
		)
		.returning();
	if (!rows[0]) {
		throw new ExternalAgentIdentityError(
			"credential_not_found",
			"Active external-agent MCP credential not found",
		);
	}
	return rows[0];
}

export async function resolveAuthorizedExternalAgentMcpSession(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		now: string;
	},
): Promise<{
	principal: ExternalAgentPrincipal;
	session: ExternalAgentSession;
	credential: ExternalAgentMcpCredential;
} | null> {
	const apiKeys = coreTable(db, d1ApiKeys);
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const credential = alias(externalAgentMcpCredentials, "credential");
	const agentSession = alias(externalAgentSessions, "agent_session");
	const principal = alias(externalAgentPrincipals, "principal");
	const boundKey = alias(apiKeys, "bound_key");
	const [row] = await db
		.select({
			principal: prefixedColumns(principal, "principal"),
			session: prefixedColumns(agentSession, "session"),
			credential: prefixedColumns(credential, "credential"),
		})
		.from(credential)
		.innerJoin(
			agentSession,
			and(
				eq(agentSession.organizationId, credential.organizationId),
				eq(agentSession.principalId, credential.principalId),
				eq(agentSession.id, credential.sessionId),
			),
		)
		.innerJoin(
			principal,
			and(
				eq(principal.organizationId, agentSession.organizationId),
				eq(principal.id, agentSession.principalId),
			),
		)
		.leftJoin(
			boundKey,
			and(
				eq(principal.credentialBindingType, "api_key"),
				eq(boundKey.id, principal.credentialBindingId),
				eq(boundKey.organizationId, principal.organizationId),
			),
		)
		.where(
			and(
				eq(credential.organizationId, params.organizationId),
				eq(credential.principalId, params.principalId),
				eq(credential.sessionId, params.sessionId),
				eq(credential.clientRecordId, params.clientRecordId),
				eq(credential.status, "active"),
				gt(credential.expiresAt, params.now),
				eq(agentSession.status, "active"),
				eq(principal.status, "active"),
				or(
					ne(principal.credentialBindingType, "api_key"),
					and(
						eq(boundKey.status, "active"),
						or(isNull(boundKey.expiresAt), gt(boundKey.expiresAt, params.now)),
					),
				),
			),
		)
		.limit(1);
	if (!row) return null;
	const { session } = row;
	return {
		principal: row.principal,
		session: { ...session, creditEligible: Boolean(session.creditEligible) },
		credential: row.credential,
	};
}

/** A bearer hash is globally unique; the resource fence precedes tenant resolution. */
export async function findFederatedWorkloadCredential(
	db: DbClient,
	params: { clientRecordId: string; mcpServerId: string },
): Promise<ExternalAgentMcpCredential | null> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	if (!/^wif:[0-9a-f]{64}$/.test(params.clientRecordId)) return null;
	const rows = await db
		.select()
		.from(externalAgentMcpCredentials)
		.where(
			and(
				eq(externalAgentMcpCredentials.clientRecordId, params.clientRecordId),
				eq(externalAgentMcpCredentials.mcpServerId, params.mcpServerId),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

export async function listPendingExternalAgentProviderCleanup(
	db: DbClient,
	params: { organizationId: string; principalId: string },
) {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const bindingCleanup = coreTable(db, d1ExternalAgentBindingCleanup);
	const pending = db
		.select({
			clientRecordId: externalAgentMcpCredentials.clientRecordId,
			mcpServerId: externalAgentMcpCredentials.mcpServerId,
			queuedAt: externalAgentMcpCredentials.issuedAt,
		})
		.from(externalAgentMcpCredentials)
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, params.organizationId),
				eq(externalAgentMcpCredentials.principalId, params.principalId),
				eq(externalAgentMcpCredentials.status, "revoked"),
				isNull(externalAgentMcpCredentials.providerCleanupAt),
			),
		)
		.unionAll(
			db
				.select({
					clientRecordId: bindingCleanup.clientRecordId,
					mcpServerId: bindingCleanup.mcpServerId,
					queuedAt: bindingCleanup.queuedAt,
				})
				.from(bindingCleanup)
				.where(
					and(
						eq(bindingCleanup.organizationId, params.organizationId),
						eq(bindingCleanup.principalId, params.principalId),
						isNull(bindingCleanup.cleanedAt),
					),
				),
		)
		.as("pending_cleanup");
	return db
		.select({
			clientRecordId: pending.clientRecordId,
			mcpServerId: pending.mcpServerId,
		})
		.from(pending)
		.orderBy(pending.queuedAt)
		.limit(500);
}

export async function finishExternalAgentProviderCleanup(
	db: DbClient,
	params: { organizationId: string; principalId: string; failed: boolean },
) {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const [row] = await db
		.update(externalAgentPrincipals)
		.set({
			metadata: sql`CASE WHEN ${noOutstandingProviderCleanup(db)} THEN ${jsonWrite(db, externalAgentPrincipals.metadata, ["providerCleanup"], "done")} ELSE ${jsonWrite(db, externalAgentPrincipals.metadata, ["providerCleanup"], params.failed ? "failed" : "pending")} END`,
		})
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				eq(externalAgentPrincipals.id, params.principalId),
			),
		)
		.returning();
	if (!row)
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	return row;
}

export function joinActivePrincipal(db: DbClient) {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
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
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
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
	const apiKeys = coreTable(db, d1ApiKeys);
	return sql`(active_principal.credential_binding_type != 'api_key' OR EXISTS (
  SELECT 1 FROM ${apiKeys} AS issuance_key
  WHERE issuance_key.id = active_principal.credential_binding_id
   AND issuance_key.organization_id = active_principal.organization_id
   AND issuance_key.status = 'active'
   AND (issuance_key.expires_at IS NULL OR issuance_key.expires_at > ${now})
 ))`;
}
