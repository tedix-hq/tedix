import { announceApprovalChange } from "../../core-store/work-change";
import { type SQL, and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	jsonParameter,
	jsonRead,
	jsonWrite,
	pgTextArray,
} from "../../core-store/pg-sql";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";

/** Cancel one still-pending request that can no longer run. */
export async function cancelPendingApprovalRequest(
	db: DbClient,
	input: { id: string; organizationId: string; resolution: string },
): Promise<boolean> {
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			status: "cancelled",
			resolvedAt: new Date().toISOString(),
			resolution: input.resolution,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "pending"),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length === 1;
}

/** Withdraw the still-pending requests of a chat or reply that ended. */
export async function withdrawEndedChatApprovals(
	db: DbClient,
	input: { organizationId: string; ids: string[]; conversationId: string },
): Promise<void> {
	if (input.ids.length === 0) return;
	await db
		.select({
			closed: sql`close_approval_requests(${input.organizationId}, ${pgTextArray(input.ids)}::text[], 'Withdrawn: the chat that asked for this has ended.', ${jsonParameter({ reason: "chat_ended", conversationId: input.conversationId })})`,
		})
		.from(sql`(SELECT 1) AS once`);
	announceApprovalChange(input.organizationId);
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
	let payload: SQL = sql`${tediApprovalRequests.payload}`;
	for (const [key, value] of [
		["fingerprint", input.fingerprint],
		["requestingAttemptId", input.requestingAttemptId],
		["requestingWorkVersion", input.requestingWorkVersion],
		["requestingWorkScopeDigest", input.requestingWorkScopeDigest],
	] as const)
		payload = jsonWrite(payload, [key], value);
	const rows = await db
		.update(tediApprovalRequests)
		.set({ payload })
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "pending"),
				sql`${jsonRead(tediApprovalRequests.payload, ["fingerprint"])} = ${input.fromFingerprint}`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length === 1;
}
