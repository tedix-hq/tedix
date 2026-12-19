import { type SQL, and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import { tediApprovalRequests as d1TediApprovalRequests } from "../../schema/approvals";

/** Cancel one still-pending request that can no longer run. */
export async function cancelPendingApprovalRequest(
	db: DbClient,
	input: { id: string; organizationId: string; resolution: string },
): Promise<boolean> {
	const table = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(table)
		.set({
			status: "cancelled",
			resolvedAt: new Date().toISOString(),
			resolution: input.resolution,
		})
		.where(
			and(
				eq(table.id, input.id),
				eq(table.orgId, input.organizationId),
				eq(table.status, "pending"),
			),
		)
		.returning({ id: table.id });
	return rows.length === 1;
}

/**
 * Move a still-pending agent request to the agent's current Attempt and Work
 * revision. The stored call, and so what approving runs, stays the same.
 */
export async function rebindPendingAgentToolApproval(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		fromFingerprint: string;
		fingerprint: string;
		requestingAttemptId: string;
		requestingWorkVersion: number;
		requestingWorkScopeDigest: string;
	},
): Promise<boolean> {
	const table = coreTable(db, d1TediApprovalRequests);
	let payload: SQL = sql`${table.payload}`;
	for (const [key, value] of [
		["fingerprint", input.fingerprint],
		["requestingAttemptId", input.requestingAttemptId],
		["requestingWorkVersion", input.requestingWorkVersion],
		["requestingWorkScopeDigest", input.requestingWorkScopeDigest],
	] as const)
		payload = jsonWrite(db, payload, [key], value);
	const rows = await db
		.update(table)
		.set({ payload })
		.where(
			and(
				eq(table.id, input.id),
				eq(table.orgId, input.organizationId),
				eq(table.status, "pending"),
				sql`${jsonRead(db, table.payload, ["fingerprint"])} = ${input.fromFingerprint}`,
			),
		)
		.returning({ id: table.id });
	return rows.length === 1;
}
