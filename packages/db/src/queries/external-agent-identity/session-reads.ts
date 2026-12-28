import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { externalAgentSessions } from "../../schema-pg/tables/external-agents";
import { workAttempts } from "../../schema-pg/tables/work";
import { pgTextArray } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { type ExternalAgentSession } from "../../schema/external-agent-identity";

export async function hasExternalAgentWorkAttempt(
	db: DbClient,
	params: {
		organizationId: string;
		workItemId: string;
		principalId: string;
		sessionId: string;
	},
): Promise<boolean> {
	const rows = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.orgId, params.organizationId),
				eq(workAttempts.executorType, "external_agent"),
				eq(workAttempts.executorId, params.principalId),
				eq(workAttempts.executorSessionId, params.sessionId),
			),
		)
		.limit(1);
	return rows[0] !== undefined;
}

export async function hasExternalAgentSessionWorkAttempt(
	db: DbClient,
	params: { organizationId: string; principalId: string; sessionId: string },
): Promise<boolean> {
	const rows = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.organizationId),
				eq(workAttempts.executorType, "external_agent"),
				eq(workAttempts.executorId, params.principalId),
				eq(workAttempts.executorSessionId, params.sessionId),
			),
		)
		.limit(1);
	return rows[0] !== undefined;
}

export async function listExternalAgentSessions(
	db: DbClient,
	params: { organizationId: string; principalId: string; limit?: number },
): Promise<ExternalAgentSession[]> {
	return db
		.select()
		.from(externalAgentSessions)
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				eq(externalAgentSessions.principalId, params.principalId),
			),
		)
		.orderBy(desc(externalAgentSessions.startedAt))
		.limit(Math.min(Math.max(params.limit ?? 100, 1), 500));
}

/**
 * External session keys of the given principals, newest first — the values
 * journal callers stamp as `threadId`/`agentSession`. Ended sessions count:
 * their recorded decisions remain theirs.
 */
export async function listExternalAgentSessionKeys(
	db: DbQueryClient,
	params: { organizationId: string; principalIds: string[]; limit?: number },
): Promise<string[]> {
	if (params.principalIds.length === 0) return [];
	const rows = await db
		.select({ key: externalAgentSessions.externalSessionKey })
		.from(externalAgentSessions)
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				// bound-params: callers cap principal ids at 50
				sql`${externalAgentSessions.principalId} = ANY(${pgTextArray(params.principalIds.slice(0, 50))}::text[])`,
			),
		)
		.orderBy(desc(externalAgentSessions.startedAt))
		.limit(Math.min(Math.max(params.limit ?? 100, 1), 100));
	return rows.map((row) => row.key);
}
