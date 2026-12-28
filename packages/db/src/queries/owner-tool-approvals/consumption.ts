import { announceApprovalChange } from "../../core-store/work-change";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { runtimeReceiptPolicyFence } from "../approval-internals";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { workItems } from "../../schema-pg/tables/work";

/** A single approved gateway call can be claimed once, before dispatch. */
export async function consumeOwnerToolApproval(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		fingerprint: string;
		actionType?: "connection.personal_read";
		now: string;
		work?: { id: string; version: number };
	},
): Promise<boolean> {
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`CASE WHEN ${tediApprovalRequests.executionStatus} = 'failed' THEN ${jsonWrite(jsonWrite(tediApprovalRequests.payload, ["consumedAt"], input.now), ["execution", "retryable"], false)} ELSE ${jsonWrite(tediApprovalRequests.payload, ["consumedAt"], input.now)} END`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(
					tediApprovalRequests.actionType,
					input.actionType ?? "mcp.tool_call",
				),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
				isNull(tediApprovalRequests.consumedAt),
				input.work
					? sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${input.organizationId} AND ${workItems.id}=${input.work.id} AND ${workItems.version}=${input.work.version} AND ${workItems.disposition}='accepted')`
					: undefined,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length === 1;
}

/**
 * An approved, unexpired Home write authorizes one execution per approved
 * call, regardless of credential. Keep the existing slot keys so approvals
 * spent before this change also block both credential choices.
 */
export async function consumeHomeToolApprovalCall(
	db: DbClient,
	input: { id: string; organizationId: string; slot: string; now: string },
): Promise<boolean> {
	if (!/^(?:user|tenant)_[0-9a-f]{64}$/.test(input.slot))
		throw new Error("Invalid Home approval call slot");
	const userSlot = input.slot.replace(/^tenant_/, "user_");
	const tenantSlot = input.slot.replace(/^user_/, "tenant_");
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`${tediApprovalRequests.payload} || jsonb_build_object('consumedCalls', coalesce(${jsonRead(tediApprovalRequests.payload, ["consumedCalls"], "json")}, '{}'::jsonb) || jsonb_build_object(${input.slot}::text, ${input.now}::text))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(tediApprovalRequests.actionType, "home.tool_write"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(tediApprovalRequests.payload, ["consumedCalls", userSlot])} IS NULL`,
				sql`${jsonRead(tediApprovalRequests.payload, ["consumedCalls", tenantSlot])} IS NULL`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length === 1;
}
