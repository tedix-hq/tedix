import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	externalAgentSessions,
	tedis,
	workAttempts,
} from "../../schema-pg/core";
import { ACTIVE_ATTEMPT_STATES } from "../work-items/factory-state";

/**
 * The live Attempts this tedi carries out on this machine. The runner recorded
 * tedi, machine and lease when it admitted each one; nothing here comes from
 * a tedi's call.
 */
export async function listTediMachineAttempts(
	db: DbQueryClient,
	params: {
		orgId: string;
		tediId: string;
		machineName: string;
		at: string;
	},
): Promise<string[]> {
	const attempts = await db
		.select({ id: workAttempts.id })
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
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				isNull(workAttempts.outcome),
				gt(workAttempts.expiresAt, params.at),
				eq(workAttempts.executorType, "external_agent"),
				eq(externalAgentSessions.harness, "tedi"),
				eq(externalAgentSessions.status, "active"),
				eq(tedis.id, params.tediId),
				sql`lower(${workAttempts.metadata} ->> 'machineName') = ${params.machineName.toLowerCase()}`,
			),
		);
	return attempts.map((attempt) => attempt.id);
}
