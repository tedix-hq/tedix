import { and, eq, lte, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	personalAgentClientRates as schemaPersonalAgentClientRates,
	personalAgentOAuthClaims as schemaPersonalAgentOAuthClaims,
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
	},
): Promise<boolean> {
	if (input.expiresAt <= input.now) return false;
	const claims = coreTable(db, schemaPersonalAgentOAuthClaims);
	const [, inserted] = await db.batch([
		db
			.delete(claims)
			.where(
				and(
					eq(claims.organizationId, input.organizationId),
					lte(claims.expiresAt, input.now),
				),
			),
		db
			.insert(claims)
			.values({
				organizationId: input.organizationId,
				digest: input.digest,
				expiresAt: input.expiresAt,
			})
			.onConflictDoNothing()
			.returning({ digest: claims.digest }),
	]);
	return inserted.length === 1;
}
