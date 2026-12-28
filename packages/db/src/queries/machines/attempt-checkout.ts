import { and, eq, getColumns, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	externalAgentSessions,
	machineToolGrants,
} from "../../schema-pg/tables/external-agents";
import { tedis } from "../../schema-pg/tables/tedis";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import { isWorkAttemptLive } from "../work-items/attempt-liveness";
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

/** True when this organization's Attempt has ended or its lease ran out. */
export async function hasAttemptEnded(
	db: DbQueryClient,
	params: { orgId: string; attemptId: string; at: string },
): Promise<boolean> {
	const [attempt] = await db
		.select({
			runtimeState: workAttempts.runtimeState,
			outcome: workAttempts.outcome,
			expiresAt: workAttempts.expiresAt,
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.id, params.attemptId),
			),
		);
	return attempt !== undefined && !isWorkAttemptLive(attempt, params.at);
}

/** Resolve the grantee from the admitted session, never from a commit trailer. */
export async function listPublishAttemptGrants(
	db: DbQueryClient,
	params: {
		orgId: string;
		machineName: string;
		at: string;
		attemptId: string;
		workItemId: string;
		workVersion: number;
		session: string;
		ownerId: string;
		/** Only an Attempt this session carries out. */
		executorSessionId?: string;
		tediId?: string;
		/** Any risk: the switches then decide on a review, never on publishing. */
		forReview?: boolean;
	},
) {
	const grants = machineToolGrants;
	const rows = await db
		.select(getColumns(grants))
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workAttempts.orgId),
				eq(workItems.id, workAttempts.workItemId),
			),
		)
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
		.innerJoin(
			grants,
			and(
				eq(grants.orgId, workAttempts.orgId),
				eq(grants.granteeType, "tedi"),
				eq(grants.granteeId, tedis.id),
				eq(grants.grantedBy, params.ownerId),
				sql`lower(${grants.machineName}) = ${params.machineName.toLowerCase()}`,
				inArray(grants.tool, ["attempt_checkout", "attempt_publish"]),
				isNull(grants.revokedAt),
				gt(grants.expiresAt, params.at),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.externalSessionKey, params.session),
				params.executorSessionId
					? eq(workAttempts.executorSessionId, params.executorSessionId)
					: undefined,
				eq(workAttempts.executorType, "external_agent"),
				eq(workAttempts.runtimeState, "running"),
				isNull(workAttempts.finishedAt),
				isNull(workAttempts.outcome),
				gt(workAttempts.expiresAt, params.at),
				eq(workItems.id, params.workItemId),
				eq(workItems.version, params.workVersion),
				eq(workItems.disposition, "accepted"),
				// Anything else is reviewed by another agent before it is published.
				params.forReview
					? undefined
					: and(
							inArray(workItems.riskLevel, ["low", "medium"]),
							ne(workItems.reviewPolicy, "approval"),
							sql`${jsonRead(workItems.metadata, ["destructive"], "boolean")} IS NOT TRUE`,
						),
				eq(externalAgentSessions.status, "active"),
				eq(externalAgentSessions.externalSessionKey, params.session),
				eq(externalAgentSessions.harness, "tedi"),
				params.tediId ? eq(tedis.id, params.tediId) : undefined,
				isNull(tedis.retiredAt),
				sql`${jsonRead(workAttempts.metadata, ["dispatchVersion"], "number")} = ${workItems.version}`,
				sql`lower(${workAttempts.metadata} ->> 'machineName') = ${params.machineName.toLowerCase()}`,
			),
		)
		.orderBy(grants.tool, grants.id);
	const checkout = rows.find((grant) => grant.tool === "attempt_checkout");
	const publish = rows.find((grant) => grant.tool === "attempt_publish");
	return checkout && publish ? [checkout, publish] : [];
}
