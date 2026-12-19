import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonWrite } from "../../core-store/dialect";
import { tediApprovalRequests as d1TediApprovalRequests } from "../../schema/approvals";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { runtimeReceiptPolicyFence } from "../approval-internals";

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
	const workItems = coreTable(db, d1WorkItems);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`CASE WHEN ${tediApprovalRequests.executionStatus} = 'failed' THEN ${jsonWrite(db, jsonWrite(db, tediApprovalRequests.payload, ["consumedAt"], input.now), ["execution", "retryable"], false)} ELSE ${jsonWrite(db, tediApprovalRequests.payload, ["consumedAt"], input.now)} END`,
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
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
				isNull(tediApprovalRequests.consumedAt),
				input.work
					? sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${input.organizationId} AND ${workItems.id}=${input.work.id} AND ${workItems.version}=${input.work.version} AND ${workItems.disposition}='accepted')`
					: undefined,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * An approved, unexpired Home write authorizes one execution per approved
 * call: the slot is "<user|tenant>_<args digest>". The tenant slot exists
 * because a user-credential call that found no personal connection reached
 * no provider; its tenant fallback is the same approved call. Fallback only
 * runs user to tenant, so a tenant use also spends the user slot.
 */
export async function consumeHomeToolApprovalCall(
	db: DbClient,
	input: { id: string; organizationId: string; slot: string; now: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (!/^(?:user|tenant)_[0-9a-f]{64}$/.test(input.slot))
		throw new Error("Invalid Home approval call slot");
	const path = `$.consumedCalls.${input.slot}`;
	const userPath = path.replace("tenant_", "user_");
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`${tediApprovalRequests.payload} || jsonb_build_object('consumedCalls', coalesce(${jsonRead(db, tediApprovalRequests.payload, ["consumedCalls"], "json")}, '{}'::jsonb) || jsonb_build_object(${input.slot}::text, ${input.now}::text) || CASE WHEN ${jsonRead(db, tediApprovalRequests.payload, ["consumedCalls", input.slot.replace("tenant_", "user_")])} IS NULL THEN jsonb_build_object(${input.slot.replace("tenant_", "user_")}::text, ${input.now}::text) ELSE '{}'::jsonb END)`
					: sql`json_insert(json_set(${tediApprovalRequests.payload}, ${path}, ${input.now}), ${userPath}, ${input.now})`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(tediApprovalRequests.actionType, "home.tool_write"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["consumedCalls", input.slot])} IS NULL`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}
