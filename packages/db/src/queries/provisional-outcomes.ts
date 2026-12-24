import { coreTable } from "../core-store/client";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { recordApprovalCardCreation } from "@tedix/db/queries/approval-internals";
import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { selectedStoredColumns } from "./work-items/factory-state";
import {
	type TediApprovalRequest,
	type TediProvisionalOutcome,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
	tediProvisionalOutcomes as d1TediProvisionalOutcomes,
} from "../schema/approvals";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";

export interface CreateProvisionalOutcomeParams {
	id: string;
	tediId: string;
	orgId: string;
	conversationId?: string;
	runId?: string;
	kind: "draft" | "configuration_proposal";
	title: string;
	payload: Record<string, JsonValue>;
	createdAt: string;
}

export interface TransitionProvisionalOutcomeParams {
	id: string;
	orgId: string;
	actorId: string;
	at: string;
}

export interface EnsureProvisionalPromotionApprovalParams {
	id: string;
	provisionalOutcomeId: string;
	provisionalOutcomeHash: string;
	tediId: string;
	orgId: string;
	description: string;
	createdAt: string;
	expiresAt: string;
	workflowId: string;
}

export async function listProvisionalOutcomes(
	db: DbClient,
	input: { orgId: string; tediId?: string; limit?: number },
): Promise<TediProvisionalOutcome[]> {
	const tediProvisionalOutcomes = coreTable(db, d1TediProvisionalOutcomes);
	const conditions = [eq(tediProvisionalOutcomes.orgId, input.orgId)];
	if (input.tediId) {
		conditions.push(eq(tediProvisionalOutcomes.tediId, input.tediId));
	}
	return db
		.select()
		.from(tediProvisionalOutcomes)
		.where(and(...conditions))
		.orderBy(desc(tediProvisionalOutcomes.createdAt))
		.limit(input.limit ?? 50);
}

export async function getProvisionalOutcomeById(
	db: DbClient,
	id: string,
): Promise<TediProvisionalOutcome | undefined> {
	const tediProvisionalOutcomes = coreTable(db, d1TediProvisionalOutcomes);
	const rows = await db
		.select()
		.from(tediProvisionalOutcomes)
		.where(eq(tediProvisionalOutcomes.id, id));
	return rows[0];
}

/**
 * Idempotently creates the canonical, exact approval for one immutable
 * provisional outcome. A deterministic id is safe only because every bound
 * field is checked before an existing row is reused.
 */
export async function ensureProvisionalPromotionApprovalRequest(
	db: DbClient,
	data: EnsureProvisionalPromotionApprovalParams,
): Promise<{ request: TediApprovalRequest; created: boolean }> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const payload = {
		kind: "provisional_outcome_promotion_v2",
		provisionalOutcomeId: data.provisionalOutcomeId,
		provisionalOutcomeHash: data.provisionalOutcomeHash,
	};
	const rows = await db
		.insert(tediApprovalRequests)
		.values({
			id: data.id,
			tediId: data.tediId,
			orgId: data.orgId,
			actionType: "provisional_outcome_promotion",
			description: data.description,
			payload,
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
		existing.tediId !== data.tediId ||
		existing.orgId !== data.orgId ||
		existing.actionType !== "provisional_outcome_promotion" ||
		existing.payload.kind !== payload.kind ||
		existing.payload.provisionalOutcomeId !== payload.provisionalOutcomeId ||
		existing.payload.provisionalOutcomeHash !== payload.provisionalOutcomeHash
	) {
		throw new Error(
			`Approval request ${data.id} already exists with different content`,
		);
	}
	return { request: existing, created: false };
}

export async function createProvisionalOutcome(
	db: DbClient,
	data: CreateProvisionalOutcomeParams,
): Promise<TediProvisionalOutcome> {
	const tediProvisionalOutcomes = coreTable(db, d1TediProvisionalOutcomes);
	const rows = await db
		.insert(tediProvisionalOutcomes)
		.values({
			...data,
			conversationId: data.conversationId ?? null,
			runId: data.runId ?? null,
		})
		.returning();
	const created = rows[0];
	if (!created)
		throw new Error(`Failed to create provisional outcome: ${data.id}`);
	return created;
}

export async function promoteProvisionalOutcome(
	db: DbClient,
	params: TransitionProvisionalOutcomeParams & { approvalRequestId: string },
): Promise<TediProvisionalOutcome | undefined> {
	const tediProvisionalOutcomes = coreTable(db, d1TediProvisionalOutcomes);
	const rows = await db
		.update(tediProvisionalOutcomes)
		.set({
			state: "promoted",
			promotionApprovalRequestId: params.approvalRequestId,
			promotedAt: params.at,
			promotedBy: params.actorId,
		})
		.where(
			and(
				eq(tediProvisionalOutcomes.id, params.id),
				eq(tediProvisionalOutcomes.orgId, params.orgId),
				eq(tediProvisionalOutcomes.state, "provisional"),
			),
		)
		.returning();
	return rows[0];
}

export async function rollbackProvisionalOutcome(
	db: DbClient,
	params: TransitionProvisionalOutcomeParams & { reason: string },
): Promise<TediProvisionalOutcome | undefined> {
	const tediProvisionalOutcomes = coreTable(db, d1TediProvisionalOutcomes);
	const rows = await db
		.update(tediProvisionalOutcomes)
		.set({
			state: "rolled_back",
			rolledBackAt: params.at,
			rolledBackBy: params.actorId,
			rollbackReason: params.reason,
		})
		.where(
			and(
				eq(tediProvisionalOutcomes.id, params.id),
				eq(tediProvisionalOutcomes.orgId, params.orgId),
				eq(tediProvisionalOutcomes.state, "promoted"),
			),
		)
		.returning();
	return rows[0];
}
