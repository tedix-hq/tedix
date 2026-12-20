import { coreTable } from "../../core-store/client";
import { and, eq, exists, gt, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import {
	type ExternalAgentMcpCredential,
	externalAgentMcpIssuanceLeases as d1ExternalAgentMcpIssuanceLeases,
	externalAgentMcpCredentials as d1ExternalAgentMcpCredentials,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import {
	activePrincipalKey,
	activeSessionScope,
	joinActivePrincipal,
} from "./mcp-credential-scope";
import type { recordExternalAgentMcpCredential } from "./mcp-credentials";
import { ExternalAgentIdentityError } from "./errors";

export async function acquireExternalAgentMcpIssuanceLease(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		principalId: string;
		sessionId: string;
		mcpServerId: string;
		ownerToken: string;
		now: string;
		expiresAt: string;
	},
): Promise<boolean> {
	const externalAgentMcpIssuanceLeases = coreTable(
		db,
		d1ExternalAgentMcpIssuanceLeases,
	);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const activeSession = alias(externalAgentSessions, "active_session");
	const activePrincipal = alias(externalAgentPrincipals, "active_principal");
	const rows = await db
		.insert(externalAgentMcpIssuanceLeases)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					organizationId: sql<string>`${input.organizationId}`.as(
						"organization_id",
					),
					principalId: sql<string>`${input.principalId}`.as("principal_id"),
					sessionId: sql<string>`${input.sessionId}`.as("session_id"),
					mcpServerId: sql<string>`${input.mcpServerId}`.as("mcp_server_id"),
					ownerToken: sql<string>`${input.ownerToken}`.as("owner_token"),
					expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
					createdAt: sql<string>`${input.now}`.as("created_at"),
					updatedAt: sql<string>`${input.now}`.as("updated_at"),
				})
				.from(activeSession)
				.innerJoin(activePrincipal, joinActivePrincipal(db))
				.where(
					and(
						activeSessionScope(db, input),
						eq(activePrincipal.status, "active"),
						activePrincipalKey(db, sql`${input.now}`),
					),
				),
		)
		.onConflictDoUpdate({
			target: [
				externalAgentMcpIssuanceLeases.organizationId,
				externalAgentMcpIssuanceLeases.principalId,
				externalAgentMcpIssuanceLeases.sessionId,
				externalAgentMcpIssuanceLeases.mcpServerId,
			],
			set: {
				id: sql`excluded.id`,
				ownerToken: sql`excluded.owner_token`,
				expiresAt: sql`excluded.expires_at`,
				updatedAt: sql`excluded.updated_at`,
			},
			setWhere: lte(externalAgentMcpIssuanceLeases.expiresAt, input.now),
		})
		.returning({ id: externalAgentMcpIssuanceLeases.id });
	return rows.length === 1;
}

export async function releaseExternalAgentMcpIssuanceLease(
	db: DbClient,
	input: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		mcpServerId: string;
		ownerToken: string;
	},
): Promise<void> {
	const externalAgentMcpIssuanceLeases = coreTable(
		db,
		d1ExternalAgentMcpIssuanceLeases,
	);
	await db
		.delete(externalAgentMcpIssuanceLeases)
		.where(
			and(
				eq(externalAgentMcpIssuanceLeases.organizationId, input.organizationId),
				eq(externalAgentMcpIssuanceLeases.principalId, input.principalId),
				eq(externalAgentMcpIssuanceLeases.sessionId, input.sessionId),
				eq(externalAgentMcpIssuanceLeases.mcpServerId, input.mcpServerId),
				eq(externalAgentMcpIssuanceLeases.ownerToken, input.ownerToken),
			),
		);
}

export async function refreshExternalAgentMcpCredentialUnderLease(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		/** Fills a row minted before client ids were recorded; never overwrites. */
		clientId?: string;
		issuedAt: string;
		expiresAt: string;
		mcpServerId: string;
		leaseOwnerToken: string;
		leaseNow: string;
	},
): Promise<ExternalAgentMcpCredential> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const externalAgentMcpIssuanceLeases = coreTable(
		db,
		d1ExternalAgentMcpIssuanceLeases,
	);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const activeSession = alias(externalAgentSessions, "active_session");
	const activePrincipal = alias(externalAgentPrincipals, "active_principal");
	const issuanceLease = alias(externalAgentMcpIssuanceLeases, "issuance_lease");
	const rows = await db
		.update(externalAgentMcpCredentials)
		.set({
			issuedAt: params.issuedAt,
			expiresAt: params.expiresAt,
			...(params.clientId
				? {
						clientId: sql`coalesce(${externalAgentMcpCredentials.clientId}, ${params.clientId})`,
					}
				: {}),
		})
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, params.organizationId),
				eq(externalAgentMcpCredentials.principalId, params.principalId),
				eq(externalAgentMcpCredentials.sessionId, params.sessionId),
				eq(externalAgentMcpCredentials.clientRecordId, params.clientRecordId),
				eq(externalAgentMcpCredentials.mcpServerId, params.mcpServerId),
				eq(externalAgentMcpCredentials.status, "active"),
				exists(
					db
						.select({ one: sql`1` })
						.from(activePrincipal)
						.innerJoin(
							activeSession,
							and(
								eq(
									activeSession.organizationId,
									activePrincipal.organizationId,
								),
								eq(activeSession.principalId, activePrincipal.id),
							),
						)
						.where(
							and(
								eq(activePrincipal.organizationId, params.organizationId),
								eq(activePrincipal.id, params.principalId),
								eq(activePrincipal.status, "active"),
								eq(activeSession.id, params.sessionId),
								eq(activeSession.status, "active"),
								activePrincipalKey(db, sql`${params.leaseNow}`),
							),
						),
				),
				exists(
					db
						.select({ one: sql`1` })
						.from(issuanceLease)
						.where(
							and(
								eq(issuanceLease.organizationId, params.organizationId),
								eq(issuanceLease.principalId, params.principalId),
								eq(issuanceLease.sessionId, params.sessionId),
								eq(issuanceLease.mcpServerId, params.mcpServerId),
								eq(issuanceLease.ownerToken, params.leaseOwnerToken),
								gt(issuanceLease.expiresAt, params.leaseNow),
							),
						),
				),
			),
		)
		.returning({ id: externalAgentMcpCredentials.id });
	if (!rows[0]) {
		throw new ExternalAgentIdentityError(
			"binding_conflict",
			"External-agent MCP issuance lease no longer owns the credential refresh",
		);
	}
	const refreshed = await db
		.select()
		.from(externalAgentMcpCredentials)
		.where(eq(externalAgentMcpCredentials.id, rows[0].id))
		.limit(1);
	return refreshed[0]!;
}

export async function recordExternalAgentMcpCredentialUnderLease(
	db: DbClient,
	input: Parameters<typeof recordExternalAgentMcpCredential>[1] & {
		leaseOwnerToken: string;
		leaseNow: string;
	},
): Promise<ExternalAgentMcpCredential> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const externalAgentMcpIssuanceLeases = coreTable(
		db,
		d1ExternalAgentMcpIssuanceLeases,
	);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const activeSession = alias(externalAgentSessions, "active_session");
	const activePrincipal = alias(externalAgentPrincipals, "active_principal");
	const issuanceLease = alias(externalAgentMcpIssuanceLeases, "issuance_lease");
	const inserted = await db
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
					mcpServerId: sql<string>`${input.mcpServerId}`.as("mcp_server_id"),
					mcpServerUrl: sql<string>`${input.mcpServerUrl}`.as("mcp_server_url"),
					status: sql<"active">`'active'`.as("status"),
					issuedAt: sql<string>`${input.issuedAt}`.as("issued_at"),
					expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
					revokedAt: sql<null>`NULL`.as("revoked_at"),
				})
				.from(activeSession)
				.innerJoin(activePrincipal, joinActivePrincipal(db))
				.innerJoin(
					issuanceLease,
					and(
						eq(issuanceLease.organizationId, activeSession.organizationId),
						eq(issuanceLease.principalId, activeSession.principalId),
						eq(issuanceLease.sessionId, activeSession.id),
						eq(issuanceLease.mcpServerId, input.mcpServerId),
						eq(issuanceLease.ownerToken, input.leaseOwnerToken),
						gt(issuanceLease.expiresAt, input.leaseNow),
					),
				)
				.where(
					and(
						activeSessionScope(db, input),
						eq(activePrincipal.status, "active"),
						activePrincipalKey(db, sql`${input.leaseNow}`),
					),
				),
		)
		.onConflictDoNothing()
		.returning({ id: externalAgentMcpCredentials.id });
	if (!inserted[0]) {
		throw new ExternalAgentIdentityError(
			"binding_conflict",
			"External-agent MCP issuance lease no longer owns credential publication",
		);
	}
	const recorded = await db
		.select()
		.from(externalAgentMcpCredentials)
		.where(eq(externalAgentMcpCredentials.id, inserted[0].id))
		.limit(1);
	return recorded[0]!;
}
