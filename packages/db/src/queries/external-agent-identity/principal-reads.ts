import { anyIds, jsonRead } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { withTransientD1ReadRetry } from "../../utils/d1-retry";
import { ExternalAgentPlatformSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { and, desc, eq, getColumns, gt, ne, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { apiKeys as d1ApiKeys } from "../../schema/api-keys";
import {
	type ExternalAgentPrincipal,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";

export async function getExternalAgentPrincipal(
	db: DbClient,
	params: { organizationId: string; principalId: string },
): Promise<ExternalAgentPrincipal | null> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const rows = await withTransientD1ReadRetry(
		"external_agent.principal",
		async () =>
			db
				.select()
				.from(externalAgentPrincipals)
				.where(
					and(
						eq(externalAgentPrincipals.organizationId, params.organizationId),
						eq(externalAgentPrincipals.id, params.principalId),
					),
				)
				.limit(1),
		{ timeoutMs: 5_000 },
	);
	return rows[0] ?? null;
}

/** Resolve a machine-credential-bound principal (API key or workload). An
 * owner_user binding id is a human user id, never a machine credential. */
export async function getExternalAgentPrincipalByCredential(
	db: DbClient,
	params: { organizationId: string; credentialBindingId: string },
): Promise<ExternalAgentPrincipal | null> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const rows = await db
		.select()
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				eq(
					externalAgentPrincipals.credentialBindingId,
					params.credentialBindingId,
				),
				ne(externalAgentPrincipals.credentialBindingType, "owner_user"),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

/**
 * Principals that act for one person: an `owner_user` binding to their
 * canonical user id, or an `api_key` binding carrying
 * `metadata.representedUserId` — the same canonical-party mapping the
 * separation-of-duties ledger uses.
 */
export async function listExternalAgentPrincipalsRepresentingUser(
	db: DbQueryClient,
	params: { organizationId: string; userId: string; limit?: number },
): Promise<ExternalAgentPrincipal[]> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	return db
		.select()
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				or(
					and(
						eq(externalAgentPrincipals.credentialBindingType, "owner_user"),
						eq(externalAgentPrincipals.credentialBindingId, params.userId),
					),
					and(
						eq(externalAgentPrincipals.credentialBindingType, "api_key"),
						eq(
							sql`${jsonRead(db, externalAgentPrincipals.metadata, ["representedUserId"])} `,
							params.userId,
						),
					),
				),
			),
		)
		.limit(Math.min(Math.max(params.limit ?? 50, 1), 50));
}

export async function getExternalAgentPrincipalByKey(
	db: DbClient,
	params: { organizationId: string; key: string },
): Promise<ExternalAgentPrincipal | null> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const rows = await db
		.select()
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				eq(externalAgentPrincipals.key, params.key),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

/** Resolve the globally unique canonical principal id before tenant context is
 * established. Only credential/session bootstrap callers should use this. */
export async function getExternalAgentPrincipalById(
	db: DbClient,
	principalId: string,
): Promise<ExternalAgentPrincipal | null> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const rows = await db
		.select()
		.from(externalAgentPrincipals)
		.where(eq(externalAgentPrincipals.id, principalId))
		.limit(1);
	return rows[0] ?? null;
}

/** Page by the immutable, unique key within an organization. */
export function listExternalAgentPrincipalStatuses(
	db: DbQueryClient,
	params: { organizationId: string; afterKey?: string; limit: number },
) {
	const principals = coreTable(db, d1ExternalAgentPrincipals);
	return db
		.select({
			id: principals.id,
			key: principals.key,
			displayName: principals.displayName,
			status: principals.status,
		})
		.from(principals)
		.where(
			and(
				eq(principals.organizationId, params.organizationId),
				params.afterKey === undefined
					? undefined
					: gt(principals.key, params.afterKey),
			),
		)
		.orderBy(principals.key)
		.limit(params.limit);
}

export async function listExternalAgentPrincipals(
	db: DbClient,
	params: { organizationId: string; limit?: number },
) {
	const apiKeys = coreTable(db, d1ApiKeys);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	// Explicit outer names prevent single-table SELECT column dequalification in subqueries.
	const rows = await db
		.select({
			...getColumns(externalAgentPrincipals),
			expiresAt: sql<string | null>`(
				SELECT bound_key.expires_at FROM ${apiKeys} AS bound_key
				WHERE external_agent_principals.credential_binding_type = 'api_key'
					AND bound_key.id = external_agent_principals.credential_binding_id
					AND bound_key.organization_id = external_agent_principals.organization_id
				LIMIT 1
			)`,
			lastSeenAt: sql<string | null>`(
				SELECT latest_session.last_seen_at FROM ${externalAgentSessions} AS latest_session
				WHERE latest_session.organization_id = external_agent_principals.organization_id
					AND latest_session.principal_id = external_agent_principals.id
				ORDER BY latest_session.started_at DESC, latest_session.id DESC LIMIT 1
			)`,
		})
		.from(externalAgentPrincipals)
		.where(eq(externalAgentPrincipals.organizationId, params.organizationId))
		.orderBy(desc(externalAgentPrincipals.updatedAt))
		.limit(Math.min(Math.max(params.limit ?? 100, 1), 500));
	return rows.map((row) => ({
		...row,
		platform:
			ExternalAgentPlatformSchema.safeParse(row.metadata.platform).data ?? null,
		representedUserId:
			typeof row.metadata.representedUserId === "string"
				? row.metadata.representedUserId
				: null,
		allowedScopes: Array.isArray(row.metadata.allowedScopes)
			? row.metadata.allowedScopes.filter(
					(scope): scope is string => typeof scope === "string",
				)
			: null,
	}));
}

export async function listExternalAgentPrincipalsByIds(
	db: DbClient,
	params: { principalIds: string[]; organizationId?: string },
): Promise<ExternalAgentPrincipal[]> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	if (params.principalIds.length === 0) return [];
	return db
		.select()
		.from(externalAgentPrincipals)
		.where(
			params.organizationId
				? and(
						eq(externalAgentPrincipals.organizationId, params.organizationId),
						// bound-params: exact audit actor ids are capped to 50.
						anyIds(
							db,
							externalAgentPrincipals.id,
							params.principalIds.slice(0, 50),
						),
					)
				: // bound-params: exact platform audit actor ids are capped to 50.
					anyIds(
						db,
						externalAgentPrincipals.id,
						params.principalIds.slice(0, 50),
					),
		);
}
