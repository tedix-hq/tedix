import { pgTextArray } from "../../core-store/pg-sql";
import {
	externalAgentBindingCleanup,
	externalAgentMcpCredentials,
	externalAgentMcpIssuanceLeases,
	externalAgentPrincipals,
} from "../../schema-pg/tables/external-agents";
import { and, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";

/**
 * List credentials whose Descope client should be deleted: expired active
 * ones, and revoked ones whose deletion never finished, including superseded
 * M2M bindings. An M2M principal's current binding never qualifies.
 *
 * The run is shared fairly across MCP servers: each server with pending rows
 * gets an equal part of `limit`, and a part a small server does not need goes
 * to the others, so one server's backlog cannot hide the rest. Within a
 * server, rows that never failed come first, then the longest-ago failure,
 * then the oldest expiry, so a batch Descope keeps rejecting cannot block the
 * queue. Bounded so cleanup drains over successive reaper ticks.
 */
export async function listReapableExternalAgentMcpCredentials(
	db: DbClient,
	params: { expiredBefore: string; limit: number },
): Promise<Array<{ clientRecordId: string; mcpServerId: string }>> {
	const bindingCleanup = externalAgentBindingCleanup;
	const reapable = and(
		isNull(externalAgentMcpCredentials.providerCleanupAt),
		or(
			and(
				eq(externalAgentMcpCredentials.status, "active"),
				lt(externalAgentMcpCredentials.expiresAt, params.expiredBefore),
			),
			eq(externalAgentMcpCredentials.status, "revoked"),
		),
		sql`NOT EXISTS (SELECT 1 FROM ${externalAgentPrincipals} AS binding_principal WHERE binding_principal.organization_id = ${externalAgentMcpCredentials.organizationId} AND binding_principal.credential_binding_type = 'aih_m2m' AND binding_principal.credential_binding_id = ${externalAgentMcpCredentials.clientRecordId})`,
	);
	const candidates = db
		.select({
			clientRecordId: externalAgentMcpCredentials.clientRecordId,
			mcpServerId: externalAgentMcpCredentials.mcpServerId,
			attemptedAt: externalAgentMcpCredentials.providerCleanupAttemptedAt,
			queuedAt: externalAgentMcpCredentials.expiresAt,
		})
		.from(externalAgentMcpCredentials)
		.where(reapable)
		.unionAll(
			db
				.select({
					clientRecordId: bindingCleanup.clientRecordId,
					mcpServerId: bindingCleanup.mcpServerId,
					attemptedAt: bindingCleanup.attemptedAt,
					queuedAt: bindingCleanup.queuedAt,
				})
				.from(bindingCleanup)
				.where(isNull(bindingCleanup.cleanedAt)),
		)
		.as("cleanup_candidates");
	const pendingByServer = await db
		.select({
			mcpServerId: candidates.mcpServerId,
			pending: sql<number>`count(*)`,
		})
		.from(candidates)
		.groupBy(candidates.mcpServerId);
	// Smallest backlog first, so its unused share passes to the larger ones.
	pendingByServer.sort((left, right) => left.pending - right.pending);
	let available = params.limit;
	let serversLeft = pendingByServer.length;
	const quotas = pendingByServer.map(({ mcpServerId, pending }) => {
		const share = Math.min(
			Number(pending),
			Math.floor(available / serversLeft--),
		);
		available -= share;
		return { mcpServerId, share };
	});
	if (!quotas.some(({ share }) => share > 0)) return [];
	const ranked = db.$with("ranked_cleanup").as(
		db
			.select({
				clientRecordId: candidates.clientRecordId,
				mcpServerId: candidates.mcpServerId,
				rank: sql<number>`row_number() OVER (PARTITION BY ${candidates.mcpServerId} ORDER BY ${candidates.attemptedAt} IS NOT NULL, ${candidates.attemptedAt} ASC NULLS FIRST, ${candidates.queuedAt})`.as(
					"cleanup_rank",
				),
			})
			.from(candidates),
	);
	const quotaValues = quotas.map((quota, position) => ({ ...quota, position }));
	const quotaSource = sql`jsonb_array_elements(${sql.param(quotaValues, externalAgentMcpCredentials.scopes)}::jsonb)`;
	return db
		.with(ranked)
		.select({
			clientRecordId: ranked.clientRecordId,
			mcpServerId: ranked.mcpServerId,
		})
		.from(ranked)
		.innerJoin(
			sql`${quotaSource} AS quota`,
			eq(ranked.mcpServerId, sql`quota.value ->> 'mcpServerId'`),
		)
		.where(lte(ranked.rank, sql`(quota.value ->> 'share')::numeric`))
		.orderBy(sql`(quota.value ->> 'position')::numeric`, ranked.rank);
}

/**
 * Record a failed provider delete so these rows move to the back of the
 * reaper queue. Repeated failures within a minute share one timestamp write.
 */
export async function markExternalAgentMcpCredentialCleanupAttempted(
	db: DbClient,
	params: { clientRecordIds: string[]; attemptedAt: string },
): Promise<void> {
	const bindingCleanup = externalAgentBindingCleanup;
	const cutoff = new Date(
		Date.parse(params.attemptedAt) - 60_000,
	).toISOString();

	await db.batch([
		db
			.update(externalAgentMcpCredentials)
			.set({ providerCleanupAttemptedAt: params.attemptedAt })
			.where(
				and(
					sql`${externalAgentMcpCredentials.clientRecordId} = ANY(${pgTextArray(params.clientRecordIds)}::text[])`,
					isNull(externalAgentMcpCredentials.providerCleanupAt),
					or(
						isNull(externalAgentMcpCredentials.providerCleanupAttemptedAt),
						lte(externalAgentMcpCredentials.providerCleanupAttemptedAt, cutoff),
					),
				),
			),
		db
			.update(bindingCleanup)
			.set({ attemptedAt: params.attemptedAt })
			.where(
				and(
					sql`${bindingCleanup.clientRecordId} = ANY(${pgTextArray(params.clientRecordIds)}::text[])`,
					isNull(bindingCleanup.cleanedAt),
					or(
						isNull(bindingCleanup.attemptedAt),
						lte(bindingCleanup.attemptedAt, cutoff),
					),
				),
			),
	]);
}

/**
 * Mark a batch of credential rows revoked by their Descope client-record id,
 * after the reaper has deleted (or confirmed gone) the corresponding client.
 * Uses one bound set on either store. Returns the number of
 * rows cleaned; existing revocation timestamps and history are preserved.
 */
export async function markExternalAgentMcpCredentialsReaped(
	db: DbClient,
	params: { clientRecordIds: string[]; revokedAt: string },
): Promise<number> {
	const bindingCleanup = externalAgentBindingCleanup;
	const [rows, bindings] = await db.batch([
		db
			.update(externalAgentMcpCredentials)
			.set({
				status: "revoked",
				revokedAt: sql`coalesce(${externalAgentMcpCredentials.revokedAt}, ${params.revokedAt})`,
				providerCleanupAt: params.revokedAt,
			})
			.where(
				and(
					sql`${externalAgentMcpCredentials.clientRecordId} = ANY(${pgTextArray(params.clientRecordIds)}::text[])`,
					isNull(externalAgentMcpCredentials.providerCleanupAt),
				),
			)
			.returning({ id: externalAgentMcpCredentials.id }),
		db
			.update(bindingCleanup)
			.set({ cleanedAt: params.revokedAt })
			.where(
				and(
					sql`${bindingCleanup.clientRecordId} = ANY(${pgTextArray(params.clientRecordIds)}::text[])`,
					isNull(bindingCleanup.cleanedAt),
				),
			)
			.returning({ clientRecordId: bindingCleanup.clientRecordId }),
		db
			.update(externalAgentPrincipals)
			.set({
				metadata: sql`${externalAgentPrincipals.metadata} || jsonb_build_object('providerCleanup', 'done')`,
			})
			.where(
				and(
					sql`${externalAgentPrincipals.metadata} ->> 'providerCleanup' IN ('pending', 'failed')`,
					noOutstandingProviderCleanup(),
					or(
						sql`EXISTS (SELECT 1 FROM ${externalAgentMcpCredentials} AS completed_cleanup WHERE completed_cleanup.organization_id = ${externalAgentPrincipals.organizationId} AND completed_cleanup.principal_id = ${externalAgentPrincipals.id} AND completed_cleanup.client_record_id = ANY(${pgTextArray(params.clientRecordIds)}::text[]))`,
						sql`EXISTS (SELECT 1 FROM ${bindingCleanup} WHERE ${bindingCleanup.organizationId} = ${externalAgentPrincipals.organizationId} AND ${bindingCleanup.principalId} = ${externalAgentPrincipals.id} AND ${bindingCleanup.clientRecordId} = ANY(${pgTextArray(params.clientRecordIds)}::text[]))`,
					),
				),
			),
	]);
	return rows.length + bindings.length;
}

/**
 * Which of these provider clients are still held: an active, unexpired
 * credential row names the client, or its session holds an unexpired issuance
 * lease (a client created moments ago whose row is not written yet). Session
 * auth requires such a row, so a client neither holds can no longer sign in.
 */
export async function listHeldExternalAgentSessionClients(
	db: DbClient,
	params: {
		clients: Array<{
			clientRecordId: string;
			organizationId: string;
			principalId: string;
			sessionId: string;
		}>;
		now: string;
	},
): Promise<Set<string>> {
	if (!params.clients.length) return new Set();
	const leases = externalAgentMcpIssuanceLeases;
	const sessions = params.clients.map(
		({ organizationId, principalId, sessionId }) => ({
			organizationId,
			principalId,
			sessionId,
		}),
	);
	const sessionSource = sql`jsonb_array_elements(${sql.param(sessions, externalAgentMcpCredentials.scopes)}::jsonb)`;
	const target = (key: string) => sql`lease_target.value ->> ${key}::text`;
	const [credentials, leased] = await Promise.all([
		db
			.select({ clientRecordId: externalAgentMcpCredentials.clientRecordId })
			.from(externalAgentMcpCredentials)
			.where(
				and(
					sql`${externalAgentMcpCredentials.clientRecordId} = ANY(${pgTextArray(params.clients.map((client) => client.clientRecordId))}::text[])`,
					eq(externalAgentMcpCredentials.status, "active"),
					gt(externalAgentMcpCredentials.expiresAt, params.now),
				),
			),
		db
			.select({
				organizationId: leases.organizationId,
				principalId: leases.principalId,
				sessionId: leases.sessionId,
			})
			.from(leases)
			.innerJoin(
				sql`${sessionSource} AS lease_target`,
				and(
					eq(leases.organizationId, target("organizationId")),
					eq(leases.principalId, target("principalId")),
					eq(leases.sessionId, target("sessionId")),
				),
			)
			.where(gt(leases.expiresAt, params.now)),
	]);
	const leasedSessions = new Set(
		leased.map((row) =>
			JSON.stringify([row.organizationId, row.principalId, row.sessionId]),
		),
	);
	const held = new Set(credentials.map((row) => row.clientRecordId));
	for (const client of params.clients)
		if (
			leasedSessions.has(
				JSON.stringify([
					client.organizationId,
					client.principalId,
					client.sessionId,
				]),
			)
		)
			held.add(client.clientRecordId);
	return held;
}

export function noOutstandingProviderCleanup() {
	const bindingCleanup = externalAgentBindingCleanup;
	return sql`NOT EXISTS (SELECT 1 FROM ${externalAgentMcpCredentials} AS pending_cleanup WHERE pending_cleanup.organization_id = ${externalAgentPrincipals.organizationId} AND pending_cleanup.principal_id = ${externalAgentPrincipals.id} AND pending_cleanup.status = 'revoked' AND pending_cleanup.provider_cleanup_at IS NULL)
		AND NOT EXISTS (SELECT 1 FROM ${bindingCleanup} WHERE ${bindingCleanup.organizationId} = ${externalAgentPrincipals.organizationId} AND ${bindingCleanup.principalId} = ${externalAgentPrincipals.id} AND ${bindingCleanup.cleanedAt} IS NULL)`;
}
