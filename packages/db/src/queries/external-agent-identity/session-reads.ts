import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type ExternalAgentSession,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";

export async function hasExternalAgentWorkAttempt(
	db: DbClient,
	params: {
		organizationId: string;
		workItemId: string;
		principalId: string;
		sessionId: string;
	},
): Promise<boolean> {
	const workAttempts = coreTable(db, d1WorkAttempts);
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
	const workAttempts = coreTable(db, d1WorkAttempts);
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
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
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
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	if (params.principalIds.length === 0) return [];
	const rows = await db
		.select({ key: externalAgentSessions.externalSessionKey })
		.from(externalAgentSessions)
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				// bound-params: callers cap principal ids at 50
				anyIds(
					db,
					externalAgentSessions.principalId,
					params.principalIds.slice(0, 50),
				),
			),
		)
		.orderBy(desc(externalAgentSessions.startedAt))
		.limit(Math.min(Math.max(params.limit ?? 100, 1), 100));
	return rows.map((row) => row.key);
}
