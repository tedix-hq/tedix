import { jsonRead, jsonType } from "../../core-store/pg-sql";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { workAttempts } from "../../schema-pg/tables/work";
import { and, eq, gt, sql, exists, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

/** Only the gateway's exact-call request for this Work revision can park a run. */
export function buildWorkToolApprovalWaitStatement(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		workVersion: number | SQL;
		attemptId?: string;
		now: string;
	},
) {
	return db
		.select({
			id: tediApprovalRequests.id,
			expiresAt: tediApprovalRequests.expiresAt,
		})
		.from(tediApprovalRequests)
		.where(
			and(
				p.attemptId
					? undefined
					: exists(
							db
								.select({ id: workAttempts.id })
								.from(workAttempts)
								.where(
									and(
										eq(workAttempts.orgId, p.orgId),
										eq(workAttempts.workItemId, p.workItemId),
										eq(workAttempts.outcome, "cancelled"),
										sql`${jsonRead(workAttempts.metadata, ["dispatchVersion"], "number")} = ${p.workVersion}`,
										sql`${jsonType(workAttempts.metadata, ["approvalWait", "id"])} = 'string'`,
									),
								)
								.limit(1),
						),
				eq(tediApprovalRequests.orgId, p.orgId),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, p.now),
				// Both stores derive work_item_id from a string payload.workItemId
				// (D1 generated column, Postgres sync trigger), so the
				// org/action/work index seeks this Work's requests.
				eq(tediApprovalRequests.workItemId, p.workItemId),
				sql`${jsonRead(tediApprovalRequests.payload, ["requestingWorkVersion"], "number")} = ${p.workVersion}`,
				sql`${jsonType(tediApprovalRequests.payload, ["requestingAgent", "principalId"])} = 'string'`,
				sql`${jsonType(tediApprovalRequests.payload, ["requestingAttemptId"])} = 'string'`,
				p.attemptId
					? sql`${jsonRead(tediApprovalRequests.payload, ["requestingAttemptId"])} = ${p.attemptId}`
					: undefined,
				sql`(${tediApprovalRequests.status} = 'pending' OR (${tediApprovalRequests.status} = 'approved' AND coalesce(${jsonRead(tediApprovalRequests.payload, ["execution", "status"])}, '') NOT IN ('executed', 'failed')))`,
			),
		)
		.limit(1);
}

export async function findWorkToolApprovalWait(
	db: DbQueryClient,
	p: Parameters<typeof buildWorkToolApprovalWaitStatement>[1],
) {
	const [request] = await buildWorkToolApprovalWaitStatement(db, p);
	return request;
}
