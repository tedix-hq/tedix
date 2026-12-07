import { and, eq, gt, gte, isNull, lte, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	personalAgentClientRates as schemaPersonalAgentClientRates,
	personalAgentDeviceGrants as schemaPersonalAgentDeviceGrants,
	personalAgentOAuthClaims as schemaPersonalAgentOAuthClaims,
	personalAgentRefreshGrants as schemaPersonalAgentRefreshGrants,
	personalAgentSessions as schemaPersonalAgentSessions,
} from "../schema/personal-agent-sessions";

interface PersonalAgentSessionParams {
	organizationId: string;
	clientId: string;
	sessionId: string;
	userId: string;
	agentId?: string;
	version: string;
	now: number;
}

function sessionWhere(
	db: DbQueryClient,
	p: Pick<
		PersonalAgentSessionParams,
		"organizationId" | "clientId" | "sessionId" | "userId"
	>,
) {
	const personalAgentSessions = coreTable(db, schemaPersonalAgentSessions);
	return and(
		eq(personalAgentSessions.organizationId, p.organizationId),
		eq(personalAgentSessions.clientId, p.clientId),
		eq(personalAgentSessions.sessionId, p.sessionId),
		eq(personalAgentSessions.userId, p.userId),
	);
}

/** Atomic per-client rate accounting remains effective across isolates and sids. */
export async function consumePersonalAgentClientRate(
	db: DbQueryClient,
	p: { organizationId: string; clientId: string; now: number; limit: number },
) {
	const personalAgentClientRates = coreTable(
		db,
		schemaPersonalAgentClientRates,
	);
	const windowStart = Math.floor(p.now / 60_000) * 60_000;
	const [row] = await db
		.insert(personalAgentClientRates)
		.values({
			organizationId: p.organizationId,
			clientId: p.clientId,
			windowStart,
			requests: 1,
		})
		.onConflictDoUpdate({
			target: [
				personalAgentClientRates.organizationId,
				personalAgentClientRates.clientId,
			],
			set: {
				windowStart,
				requests: sql`CASE WHEN ${personalAgentClientRates.windowStart} = ${windowStart} THEN ${personalAgentClientRates.requests} + 1 ELSE 1 END`,
			},
		})
		.returning({ requests: personalAgentClientRates.requests });
	return Boolean(row && row.requests <= p.limit);
}

/** An insert racing an end must never resurrect the Session. */
export async function continuePersonalAgentSession(
	db: DbQueryClient,
	p: PersonalAgentSessionParams,
) {
	const personalAgentSessions = coreTable(db, schemaPersonalAgentSessions);
	const [created, rows] = await db.batch([
		db
			.insert(personalAgentSessions)
			.values({
				organizationId: p.organizationId,
				clientId: p.clientId,
				sessionId: p.sessionId,
				userId: p.userId,
				agentId: p.agentId ?? null,
				version: p.version,
				createdAt: p.now,
			})
			.onConflictDoNothing()
			.returning({ sessionId: personalAgentSessions.sessionId }),
		db.select().from(personalAgentSessions).where(sessionWhere(db, p)).limit(1),
	]);
	const row = rows[0];
	if (!row || row.endedAt !== null) return "session_ended" as const;
	if (row.agentId !== (p.agentId ?? null) || row.version !== p.version)
		return "invalid_session" as const;
	return created.length > 0 ? ("started" as const) : ("accepted" as const);
}

export async function endPersonalAgentSession(
	db: DbQueryClient,
	p: Pick<
		PersonalAgentSessionParams,
		"organizationId" | "clientId" | "sessionId" | "userId" | "now"
	>,
) {
	const personalAgentSessions = coreTable(db, schemaPersonalAgentSessions);
	await db
		.update(personalAgentSessions)
		.set({ endedAt: p.now })
		.where(sessionWhere(db, p));
}

export async function claimPersonalAgentOAuthProof(
	db: DbQueryClient,
	input: {
		organizationId: string;
		digest: string;
		expiresAt: number;
		now: number;
		refreshGrant?: { id: string; expiresAt: number };
	},
): Promise<boolean> {
	if (input.expiresAt <= input.now) return false;
	const claims = coreTable(db, schemaPersonalAgentOAuthClaims);
	const prune = db
		.delete(claims)
		.where(
			and(
				eq(claims.organizationId, input.organizationId),
				lte(claims.expiresAt, input.now),
			),
		);
	const claim = db
		.insert(claims)
		.values({
			organizationId: input.organizationId,
			digest: input.digest,
			expiresAt: input.expiresAt,
		})
		.onConflictDoNothing()
		.returning({ digest: claims.digest });
	const refresh = input.refreshGrant;
	if (refresh) {
		const grants = coreTable(db, schemaPersonalAgentRefreshGrants);
		// Require both writes before returning tokens. Existing code claims still
		// prevent redemption after an upgrade from access-only exchanges.
		const [, inserted, created] = await db.batch([
			prune,
			claim,
			db
				.insert(grants)
				.values({ organizationId: input.organizationId, ...refresh })
				.onConflictDoNothing()
				.returning({ id: grants.id }),
			db
				.delete(grants)
				.where(
					and(
						eq(grants.organizationId, input.organizationId),
						lte(grants.expiresAt, input.now),
					),
				),
		]);
		return inserted.length === 1 && created.length === 1;
	}
	const [, inserted] = await db.batch([prune, claim]);
	return inserted.length === 1;
}

interface PersonalAgentRefreshPosition {
	organizationId: string;
	id: string;
	generation: number;
	now: number;
}

function activeRefreshGrant(
	grants: typeof schemaPersonalAgentRefreshGrants,
	input: PersonalAgentRefreshPosition,
) {
	return and(
		eq(grants.organizationId, input.organizationId),
		eq(grants.id, input.id),
		isNull(grants.revokedAt),
		gt(grants.expiresAt, input.now),
		gte(grants.generation, input.generation),
	);
}

/** Presenting an older issued generation revokes the family in the same write. */
export async function rotatePersonalAgentRefreshGrant(
	db: DbQueryClient,
	input: PersonalAgentRefreshPosition,
) {
	const grants = coreTable(db, schemaPersonalAgentRefreshGrants);
	const [row] = await db
		.update(grants)
		.set({
			generation: sql`case when ${grants.generation} = ${input.generation} then ${grants.generation} + 1 else ${grants.generation} end`,
			revokedAt: sql`case when ${grants.generation} > ${input.generation} then ${input.now} else null end`,
		})
		.where(activeRefreshGrant(grants, input))
		.returning({ revokedAt: grants.revokedAt });
	return row !== undefined && row.revokedAt === null;
}

export async function revokePersonalAgentRefreshGrant(
	db: DbQueryClient,
	input: PersonalAgentRefreshPosition,
) {
	const grants = coreTable(db, schemaPersonalAgentRefreshGrants);
	await db
		.update(grants)
		.set({ revokedAt: input.now })
		.where(activeRefreshGrant(grants, input));
}

export async function createPersonalAgentDeviceGrant(
	db: DbQueryClient,
	input: typeof schemaPersonalAgentDeviceGrants.$inferInsert,
	now: number,
) {
	const grants = coreTable(db, schemaPersonalAgentDeviceGrants);
	const [, inserted] = await db.batch([
		db
			.delete(grants)
			.where(
				and(
					eq(grants.organizationId, input.organizationId),
					lte(grants.expiresAt, now),
				),
			),
		db.insert(grants).values(input).onConflictDoNothing().returning({
			deviceDigest: grants.deviceDigest,
		}),
	]);
	return inserted.length === 1;
}

export async function findPersonalAgentDeviceConsent(
	db: DbQueryClient,
	organizationId: string,
	userDigest: string,
	now: number,
) {
	const grants = coreTable(db, schemaPersonalAgentDeviceGrants);
	const [row] = await db
		.select({ consent: grants.consent })
		.from(grants)
		.where(
			and(
				eq(grants.organizationId, organizationId),
				eq(grants.userDigest, userDigest),
				gt(grants.expiresAt, now),
				isNull(grants.decidedAt),
			),
		)
		.limit(1);
	return row?.consent;
}

interface DeviceGrantKey {
	organizationId: string;
	deviceDigest: string;
	clientId: string;
}

function deviceGrantWhere(
	grants: typeof schemaPersonalAgentDeviceGrants,
	input: DeviceGrantKey,
) {
	return and(
		eq(grants.organizationId, input.organizationId),
		eq(grants.deviceDigest, input.deviceDigest),
		eq(grants.clientId, input.clientId),
	);
}

export async function getPersonalAgentDeviceGrant(
	db: DbQueryClient,
	input: DeviceGrantKey,
) {
	const grants = coreTable(db, schemaPersonalAgentDeviceGrants);
	const [row] = await db
		.select()
		.from(grants)
		.where(deviceGrantWhere(grants, input))
		.limit(1);
	return row;
}

export async function decidePersonalAgentDeviceGrant(
	db: DbQueryClient,
	input: DeviceGrantKey & { now: number; subject: string | null },
) {
	const grants = coreTable(db, schemaPersonalAgentDeviceGrants);
	const [row] = await db
		.update(grants)
		.set({ decidedAt: input.now, subject: input.subject })
		.where(
			and(
				deviceGrantWhere(grants, input),
				gt(grants.expiresAt, input.now),
				isNull(grants.decidedAt),
			),
		)
		.returning({ decidedAt: grants.decidedAt });
	return row !== undefined;
}

export async function recordPersonalAgentDevicePoll(
	db: DbQueryClient,
	input: DeviceGrantKey & {
		now: number;
		nextPollAt: number;
		pollInterval: number;
		previousNextPollAt: number;
	},
) {
	const grants = coreTable(db, schemaPersonalAgentDeviceGrants);
	const [row] = await db
		.update(grants)
		.set({
			nextPollAt: input.nextPollAt,
			pollInterval: input.pollInterval,
		})
		.where(
			and(
				deviceGrantWhere(grants, input),
				gt(grants.expiresAt, input.now),
				isNull(grants.decidedAt),
				eq(grants.nextPollAt, input.previousNextPollAt),
			),
		)
		.returning({ nextPollAt: grants.nextPollAt });
	return row !== undefined;
}
