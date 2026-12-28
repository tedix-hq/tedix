import { and, desc, eq, gt, gte, isNull, lte, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import {
	personalAgentClientRates,
	personalAgentDeviceGrants,
	personalAgentOAuthClaims,
	personalAgentRefreshGrants,
	personalAgentSessions,
} from "../schema-pg/tables/sign-ins";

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
	p: Pick<
		PersonalAgentSessionParams,
		"organizationId" | "clientId" | "sessionId" | "userId"
	>,
) {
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
		db.select().from(personalAgentSessions).where(sessionWhere(p)).limit(1),
	]);
	const row = rows[0];
	if (!row || row.endedAt !== null) return "session_ended" as const;
	if (row.agentId !== (p.agentId ?? null) || row.version !== p.version)
		return "invalid_session" as const;
	return created.length > 0 ? ("started" as const) : ("accepted" as const);
}

/** What account settings show about one approved sign-in. */
interface PersonalAgentGrantDetails {
	userId: string;
	clientId: string;
	clientName: string | null;
	scope: string;
}

export async function claimPersonalAgentOAuthProof(
	db: DbQueryClient,
	input: {
		organizationId: string;
		digest: string;
		expiresAt: number;
		now: number;
		refreshGrant?: {
			id: string;
			expiresAt: number;
		} & PersonalAgentGrantDetails;
	},
): Promise<boolean> {
	if (input.expiresAt <= input.now) return false;
	const claims = personalAgentOAuthClaims;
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
		const grants = personalAgentRefreshGrants;
		// Require both writes before returning tokens. Existing code claims still
		// prevent redemption after an upgrade from access-only exchanges.
		const [, inserted, created] = await db.batch([
			prune,
			claim,
			db
				.insert(grants)
				.values({
					organizationId: input.organizationId,
					...refresh,
					lastUsedAt: input.now,
				})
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

interface PersonalAgentGrantKey {
	organizationId: string;
	id: string;
	now: number;
}

interface PersonalAgentRefreshPosition extends PersonalAgentGrantKey {
	generation: number;
}

function liveGrants(grants: typeof personalAgentRefreshGrants, now: number) {
	return and(isNull(grants.revokedAt), gt(grants.expiresAt, now));
}

function activeRefreshGrant(
	grants: typeof personalAgentRefreshGrants,
	input: PersonalAgentRefreshPosition,
) {
	return and(
		eq(grants.organizationId, input.organizationId),
		eq(grants.id, input.id),
		liveGrants(grants, input.now),
		gte(grants.generation, input.generation),
	);
}

/** False once the grant is revoked or expired, so its access tokens stop too. */
export async function recordPersonalAgentGrantUse(
	db: DbQueryClient,
	input: PersonalAgentGrantKey &
		Pick<PersonalAgentGrantDetails, "userId" | "clientId">,
) {
	const grants = personalAgentRefreshGrants;
	const [row] = await db
		.update(grants)
		.set({ lastUsedAt: input.now })
		.where(
			and(
				eq(grants.organizationId, input.organizationId),
				eq(grants.id, input.id),
				eq(grants.userId, input.userId),
				eq(grants.clientId, input.clientId),
				liveGrants(grants, input.now),
			),
		)
		.returning({ id: grants.id });
	return row !== undefined;
}

/** Every live grant one person approved, in any organization, newest use first. */
export async function listPersonalAgentGrants(
	db: DbQueryClient,
	input: { userId: string; now: number },
) {
	const grants = personalAgentRefreshGrants;
	return db
		.select({
			organizationId: grants.organizationId,
			organizationName: organizations.name,
			organizationMetadata: organizations.metadata,
			clientId: grants.clientId,
			clientName: grants.clientName,
			scope: grants.scope,
			lastUsedAt: grants.lastUsedAt,
		})
		.from(grants)
		.innerJoin(organizations, eq(organizations.id, grants.organizationId))
		.where(and(eq(grants.userId, input.userId), liveGrants(grants, input.now)))
		.orderBy(desc(grants.lastUsedAt), grants.id);
}

/** One agent can hold several grants for the same account; this ends them all. */
export async function disconnectPersonalAgent(
	db: DbQueryClient,
	input: {
		organizationId: string;
		userId: string;
		clientId: string;
		now: number;
	},
) {
	const grants = personalAgentRefreshGrants;
	const revoked = await db
		.update(grants)
		.set({ revokedAt: input.now })
		.where(
			and(
				eq(grants.organizationId, input.organizationId),
				eq(grants.userId, input.userId),
				eq(grants.clientId, input.clientId),
				liveGrants(grants, input.now),
			),
		)
		.returning({ id: grants.id });
	return revoked.length > 0;
}

/** Presenting an older issued generation revokes the family in the same write. */
export async function rotatePersonalAgentRefreshGrant(
	db: DbQueryClient,
	{
		details,
		...input
	}: PersonalAgentRefreshPosition & { details: PersonalAgentGrantDetails },
) {
	const grants = personalAgentRefreshGrants;
	const [row] = await db
		.update(grants)
		.set({
			clientName: details.clientName,
			lastUsedAt: input.now,
			generation: sql`case when ${grants.generation} = ${input.generation} then ${grants.generation} + 1 else ${grants.generation} end`,
			// Postgres reads a bare parameter in CASE as text; the column is a bigint.
			revokedAt: sql`case when ${grants.generation} > ${input.generation} then cast(${input.now} as bigint) else null end`,
		})
		.where(
			and(
				activeRefreshGrant(grants, input),
				eq(grants.userId, details.userId),
				eq(grants.clientId, details.clientId),
			),
		)
		.returning({ revokedAt: grants.revokedAt });
	return row !== undefined && row.revokedAt === null;
}

export async function revokePersonalAgentRefreshGrant(
	db: DbQueryClient,
	input: PersonalAgentRefreshPosition,
) {
	const grants = personalAgentRefreshGrants;
	await db
		.update(grants)
		.set({ revokedAt: input.now })
		.where(activeRefreshGrant(grants, input));
}

export async function createPersonalAgentDeviceGrant(
	db: DbQueryClient,
	input: typeof personalAgentDeviceGrants.$inferInsert,
	now: number,
) {
	const grants = personalAgentDeviceGrants;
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
	const grants = personalAgentDeviceGrants;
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
	grants: typeof personalAgentDeviceGrants,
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
	const grants = personalAgentDeviceGrants;
	const [row] = await db
		.select()
		.from(grants)
		.where(deviceGrantWhere(grants, input))
		.limit(1);
	return row;
}

export async function decidePersonalAgentDeviceGrant(
	db: DbQueryClient,
	input: DeviceGrantKey & {
		now: number;
		/** Null declines. `consent` replaces the request with what was approved. */
		approval: { subject: string; consent: string } | null;
	},
) {
	const grants = personalAgentDeviceGrants;
	const [row] = await db
		.update(grants)
		.set({ decidedAt: input.now, ...input.approval })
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
	const grants = personalAgentDeviceGrants;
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
