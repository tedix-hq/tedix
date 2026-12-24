import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type TediApprovalRequest,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../../schema/approvals";
import { recordApprovalCardCreation } from "../approval-internals";
import { getApprovalRequestById } from "../approval-reads";
import {
	buildInsertAuditEventStatement,
	type InsertAuditEventParams,
} from "../audit/write";
import { selectedStoredColumns } from "../work-items/factory-state";

export interface CreateApprovalRequestParams {
	id: string;
	tediId: string;
	orgId: string;
	actionType: string;
	description: string;
	payload: Record<string, JsonValue>;
	createdAt: string;
	expiresAt: string;
	workflowId?: string;
	automaticApproval?: { tediId: string; reason: string };
}

export interface EnsureSkillDraftPromotionApprovalParams {
	id: string;
	tediId: string;
	orgId: string;
	skillId: string;
	skillRevision: number;
	completedRunIds: string[];
	reason: string | null;
	description: string;
	createdAt: string;
	expiresAt: string;
	workflowId: string;
}

/**
 * Create a new pending approval request
 */
export async function createApprovalRequest(
	db: DbClient,
	data: CreateApprovalRequestParams,
): Promise<TediApprovalRequest> {
	const results = await buildCreateApprovalRequestStatement(db, data);
	const created = results[0];
	if (!created)
		throw new Error(`Failed to create approval request: ${data.id}`);
	await recordApprovalCardCreation(db, created);
	return created;
}

/**
 * Create a pending approval request and its audit row in one D1 batch: both
 * land or neither does.
 */
export async function createApprovalRequestWithAudit(
	db: DbClient,
	data: CreateApprovalRequestParams,
	audit: InsertAuditEventParams,
): Promise<TediApprovalRequest> {
	const [results] = await db.batch([
		buildCreateApprovalRequestStatement(db, data),
		buildInsertAuditEventStatement(db, audit).statement,
	]);
	const created = results[0];
	if (!created)
		throw new Error(`Failed to create approval request: ${data.id}`);
	await recordApprovalCardCreation(db, created);
	return created;
}

/** Unexecuted pending-approval insert, for `db.batch()` composition. */
export function buildCreateApprovalRequestStatement(
	db: DbClient,
	data: CreateApprovalRequestParams,
) {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	return db
		.insert(tediApprovalRequests)
		.values({
			id: data.id,
			tediId: data.tediId,
			orgId: data.orgId,
			actionType: data.actionType,
			description: data.description,
			payload: data.payload,
			status: data.automaticApproval ? "approved" : "pending",
			resolvedBy: data.automaticApproval?.tediId ?? null,
			resolution: data.automaticApproval?.reason ?? null,
			resolvedAt: data.automaticApproval ? data.createdAt : null,
			createdAt: data.createdAt,
			expiresAt: data.expiresAt,
			workflowId: data.workflowId ?? null,
		})
		.returning(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		);
}

/** One immutable payment rejection may create only one human review request. */
export async function ensurePaymentBudgetOverrideRequest(
	db: DbClient,
	data: CreateApprovalRequestParams,
): Promise<{ request: TediApprovalRequest; created: boolean }> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (
		data.actionType !== "payment_budget_override" ||
		data.payload.kind !== "payment_budget_override" ||
		typeof data.payload.rejectedEventId !== "string"
	) {
		throw new Error("Invalid payment budget override request");
	}
	const [created] = await db
		.insert(tediApprovalRequests)
		.values({
			...data,
			status: "pending",
			workflowId: data.workflowId ?? null,
		})
		.onConflictDoNothing({ target: tediApprovalRequests.id })
		.returning(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		);
	if (created) {
		await recordApprovalCardCreation(db, created);
		return { request: created, created: true };
	}
	const existing = await getApprovalRequestById(db, data.id);
	if (
		!existing ||
		existing.orgId !== data.orgId ||
		existing.tediId !== data.tediId ||
		existing.actionType !== data.actionType ||
		existing.payload.kind !== data.payload.kind ||
		existing.payload.rejectedEventId !== data.payload.rejectedEventId
	) {
		throw new Error("Payment budget override request identity conflict");
	}
	return { request: existing, created: false };
}

/**
 * Opens the one approval request asking owners to keep a flow draft as a
 * skill. The id is derived from the skill, so a repeat call returns the
 * existing request, whatever its status, instead of adding a second one.
 */
export async function ensureSkillDraftPromotionApprovalRequest(
	db: DbClient,
	data: EnsureSkillDraftPromotionApprovalParams,
): Promise<{ request: TediApprovalRequest; created: boolean }> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.insert(tediApprovalRequests)
		.values({
			id: data.id,
			tediId: data.tediId,
			orgId: data.orgId,
			actionType: "skill_draft_promotion",
			description: data.description,
			payload: {
				kind: "skill_draft_promotion_v1",
				skillId: data.skillId,
				skillRevision: data.skillRevision,
				completedRuns: data.completedRunIds.length,
				completedRunIds: data.completedRunIds,
				reason: data.reason,
			},
			status: "pending",
			createdAt: data.createdAt,
			expiresAt: data.expiresAt,
			workflowId: data.workflowId,
		})
		.onConflictDoNothing({ target: tediApprovalRequests.id })
		.returning(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		);
	if (rows[0]) {
		await recordApprovalCardCreation(db, rows[0]);
		return { request: rows[0], created: true };
	}
	const existing = await getApprovalRequestById(db, data.id);
	if (
		!existing ||
		existing.orgId !== data.orgId ||
		existing.actionType !== "skill_draft_promotion" ||
		existing.payload.skillId !== data.skillId
	) {
		throw new Error(
			`Approval request ${data.id} already exists with different content`,
		);
	}
	return { request: existing, created: false };
}
