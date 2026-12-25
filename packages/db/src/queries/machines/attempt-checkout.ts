import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	externalAgentSessions,
	tedis,
	workAttempts,
} from "../../schema-pg/core";
import { isWorkAttemptLive } from "../work-items/attempt-liveness";

/**
 * True only while this Attempt is live, runs on this machine and is carried
 * out by this tedi. The runner recorded all three when it admitted the
 * Attempt; nothing here comes from the tedi's call but the workspace id.
 */
export async function tediHoldsMachineAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		attemptId: string;
		tediId: string;
		machineName: string;
		at: string;
	},
): Promise<boolean> {
	const [attempt] = await db
		.select({
			runtimeState: workAttempts.runtimeState,
			outcome: workAttempts.outcome,
			expiresAt: workAttempts.expiresAt,
		})
		.from(workAttempts)
		.innerJoin(
			externalAgentSessions,
			and(
				eq(externalAgentSessions.organizationId, workAttempts.orgId),
				eq(externalAgentSessions.id, workAttempts.executorSessionId),
				eq(externalAgentSessions.principalId, workAttempts.executorId),
			),
		)
		.innerJoin(
			tedis,
			and(
				eq(tedis.organizationId, workAttempts.orgId),
				eq(tedis.slug, externalAgentSessions.modelId),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.executorType, "external_agent"),
				eq(externalAgentSessions.harness, "tedi"),
				eq(externalAgentSessions.status, "active"),
				eq(tedis.id, params.tediId),
				sql`lower(${workAttempts.metadata} ->> 'machineName') = ${params.machineName.toLowerCase()}`,
			),
		)
		.limit(1);
	return attempt !== undefined && isWorkAttemptLive(attempt, params.at);
}
