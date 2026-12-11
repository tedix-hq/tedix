import { chunkForBoundParams } from "../utils/batch";
import {
	getOrganizationApprovalPolicy,
	evaluateRuntimeApprovalPolicy,
	approvalPolicyRevisionFence,
} from "./os-approval-rules";
import { runtimeApprovalPolicyDecisions as d1RuntimeApprovalPolicyDecisions } from "../schema/os-approval-rules";
import {
	requireActivePrincipal,
	buildActivePrincipalStatement,
} from "./work-items/factory-validation";
import { areSameWorkParty } from "./external-agent-identity/canonical-party";
import { prefixedColumns } from "../utils/select";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonWrite,
	jsonParameter,
	jsonType,
	booleanValue,
	containsText,
} from "../core-store/dialect";
import type { z } from "zod";
import type { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
/**
 * Tedi Approval Request Query Helpers
 * CRUD operations for the tedi_approval_requests table
 *
 * Used by the approval flow and the Tedix OS Work management UI.
 */

import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	recordCardCreationEdges,
	recordDecisionResolutionEdges,
} from "./decision-graph-writers";
import {
	type AnyColumn,
	type SQL,
	type SQLWrapper,
	and,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lte,
	lt,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/cognitive-runtime";
import { apps as d1Apps } from "../schema/apps";
import { workItems as d1WorkItems } from "../schema/work-items";
import { appTools as d1AppTools } from "../schema/tools";
import type { KernelRuntimeRunUpdate } from "./kernel-runtime-runs";
import { osWorkspaceChildVisibleToPredicate } from "./os-workspaces/workspaces";
import { selectedStoredColumns } from "./work-items/factory-state";
import {
	type ApprovalStatus,
	type TediApprovalRequest,
	type TediProvisionalOutcome,
	openOwnerToolRun,
	ownerToolRunStatus,
	pendingApproval,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
	tediProvisionalOutcomes as d1TediProvisionalOutcomes,
} from "../schema/approvals";
import { auditWriteTable } from "./audit-delivery";
import { decisionEdges as d1DecisionEdges } from "../schema/decision-graph";
import { tedis as d1Tedis } from "../schema/tedis";
import {
	buildInsertAuditEventStatement,
	type InsertAuditEventParams,
} from "./audit";

// ============================================================================
// Types
// ============================================================================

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

export interface ListApprovalRequestsOptions {
	orgId?: string;
	viewerUserId?: string;
	/**
	 * Only requests made in this workspace: the request names it, or its
	 * conversation belongs to it. The caller checks the workspace is visible.
	 */
	workspaceId?: string;
	id?: string;
	tediId?: string;
	status?: ApprovalStatus;
	clearableExpiredOnly?: boolean;
	actionType?: string;
	executionAttentionOnly?: boolean;
	limit?: number;
	offset?: number;
}

export interface ResolveApprovalRequestParams {
	/** Authenticated by the resolution adapter, never inferred from resolvedBy. */
	policyDecider?: { type: "user" | "tedi"; id: string };
	status: "approved" | "rejected" | "cancelled";
	resolvedBy: string;
	resolution?: string;
	/**
	 * Approver-edited payload, written in the same pending→approved update so
	 * the executor only ever sees the approved input.
	 */
	payload?: Record<string, JsonValue>;
	expectedProposal?: Pick<TediApprovalRequest, "orgId" | "payload">;
	delegatedApproval?: z.infer<typeof DelegatedApprovalReceiptSchema>;
}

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

// ============================================================================
// Read Operations
// ============================================================================

/**
 * List approval requests with optional filters and pagination
 */
export async function listApprovalRequests(
	db: DbClient,
	options: ListApprovalRequestsOptions,
): Promise<{ data: TediApprovalRequest[]; total: number }> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const { orgId, limit = 50, offset = 0 } = options;
	const now = new Date().toISOString();

	const conditions: ReturnType<typeof eq>[] = [];
	if (orgId) {
		conditions.push(eq(tediApprovalRequests.orgId, orgId));
	}

	if (options.id) {
		conditions.push(eq(tediApprovalRequests.id, options.id));
	}
	if (options.tediId) {
		conditions.push(eq(tediApprovalRequests.tediId, options.tediId));
	}
	const pastDue = and(
		eq(tediApprovalRequests.status, "pending"),
		lte(tediApprovalRequests.expiresAt, now),
	)!;
	if (options.clearableExpiredOnly) {
		conditions.push(pastDue);
	} else if (options.status === "pending") {
		conditions.push(
			eq(tediApprovalRequests.status, "pending"),
			gt(tediApprovalRequests.expiresAt, now),
		);
	} else if (options.status === "expired") {
		conditions.push(or(eq(tediApprovalRequests.status, "expired"), pastDue)!);
	} else if (options.status) {
		conditions.push(eq(tediApprovalRequests.status, options.status));
	}
	if (options.actionType) {
		conditions.push(eq(tediApprovalRequests.actionType, options.actionType));
	}
	if (options.executionAttentionOnly) {
		conditions.push(
			eq(tediApprovalRequests.status, "approved"),
			eq(tediApprovalRequests.actionType, "mcp.tool_call"),
			sql`${tediApprovalRequests.executionStatus} IN ('queued', 'running', 'failed')`,
			sql`${tediApprovalRequests.executionDismissedAt} IS NULL`,
			// A passed window can never run again; History keeps the row.
			gt(tediApprovalRequests.expiresAt, now),
		);
	}
	const conversationId = sql`COALESCE(${jsonRead(db, tediApprovalRequests.payload, ["homeConversationId"])}, ${jsonRead(db, tediApprovalRequests.payload, ["conversationId"])}, (SELECT conversation_id FROM kernel_runtime_runs WHERE organization_id = ${tediApprovalRequests.orgId} AND id = ${jsonRead(db, tediApprovalRequests.payload, ["homeRunId"])}))`;
	const workspaceId = sql`COALESCE(${jsonRead(db, tediApprovalRequests.payload, ["workspaceId"])}, (SELECT workspace_id FROM kernel_conversations WHERE organization_id = ${tediApprovalRequests.orgId} AND conversation_id = ${conversationId}))`;
	if (options.workspaceId) {
		if (!orgId) return { data: [], total: 0 };
		conditions.push(sql`${workspaceId} = ${options.workspaceId}`);
	}
	if (options.viewerUserId) {
		if (!orgId) return { data: [], total: 0 };
		const personId = options.viewerUserId;
		conditions.push(
			sql`(${jsonRead(db, tediApprovalRequests.payload, ["approverUserId"])} IS NULL OR ${jsonRead(db, tediApprovalRequests.payload, ["approverUserId"])} = ${personId})`,
			sql`NOT EXISTS (SELECT 1 FROM tedis AS personal WHERE personal.id = ${tediApprovalRequests.tediId} AND personal.organization_id = ${tediApprovalRequests.orgId} AND personal.scope = 'personal' AND (personal.owner_user_id IS NULL OR personal.owner_user_id <> ${personId}))`,
			sql`(NOT EXISTS (SELECT 1 FROM kernel_conversation_grants AS grants WHERE grants.organization_id = ${tediApprovalRequests.orgId} AND grants.conversation_id = ${conversationId}) OR EXISTS (SELECT 1 FROM kernel_conversation_grants AS mine WHERE mine.organization_id = ${tediApprovalRequests.orgId} AND mine.conversation_id = ${conversationId} AND mine.grantee_descope_user_id = ${personId}))`,
			osWorkspaceChildVisibleToPredicate(db, orgId, workspaceId, {
				userIds: [personId],
			}),
		);
	}

	const whereClause = and(...conditions);

	const data = await db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(tediApprovalRequests)
		.where(whereClause)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(limit)
		.offset(offset);

	const total =
		offset === 0 && data.length < limit
			? data.length
			: await db.$count(tediApprovalRequests, whereClause);

	return {
		data: data.map((row) =>
			row.status === "pending" && row.expiresAt <= now
				? { ...row, status: "expired" }
				: row,
		),
		total,
	};
}

/**
 * Get a single approval request by ID
 */
export async function getApprovalRequestById(
	db: DbClient,
	id: string,
	orgId?: string,
): Promise<TediApprovalRequest | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const results = await db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.id, id),
				orgId ? eq(tediApprovalRequests.orgId, orgId) : undefined,
			),
		);
	return results[0];
}

export async function getApprovalRequestsByIds(
	db: DbClient,
	p: { orgId: string; ids: string[] },
): Promise<TediApprovalRequest[]> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (coreStore(db) === "postgres") {
		return db
			.select(
				selectedStoredColumns(
					db,
					d1TediApprovalRequests,
					approvalRequestStoredColumns,
				),
			)
			.from(tediApprovalRequests)
			.where(
				and(
					eq(tediApprovalRequests.orgId, p.orgId),
					anyIds(db, tediApprovalRequests.id, p.ids),
				),
			);
	}
	const rows: TediApprovalRequest[] = [];
	// Production statistics otherwise choose an organization-only scan for 50 IDs.
	for (const ids of chunkForBoundParams([...new Set(p.ids)], 50)) {
		rows.push(
			...(await db
				.select(prefixedColumns(tediApprovalRequests, "runtime_approval"))
				.from(
					sql`${tediApprovalRequests} INDEXED BY sqlite_autoindex_tedi_approval_requests_1`,
				)
				.where(
					and(
						eq(tediApprovalRequests.orgId, p.orgId),
						inArray(tediApprovalRequests.id, ids),
					),
				)),
		);
	}
	return rows;
}

/**
 * Pending approvals bound to a Home kernel run through `payload.homeRunId` —
 * e.g. the workstation-attach request minted beside a requires_approval run.
 * Read when the parent run cancels so its still-actionable rows can close.
 */
export async function listPendingApprovalRequestsForHomeRun(
	db: DbClient,
	input: { orgId: string; homeRunId: string },
): Promise<TediApprovalRequest[]> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	return db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.orgId),
				eq(tediApprovalRequests.status, "pending"),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["homeRunId"])} = ${input.homeRunId}`,
			),
		);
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

// ============================================================================
// Write Operations
// ============================================================================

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

async function recordApprovalCardCreation(
	db: DbClient,
	approval: TediApprovalRequest,
) {
	if (approval.status !== "pending") return;
	await recordCardCreationEdges(db, {
		id: `approval:${approval.id}`,
		orgId: approval.orgId,
		workItemId:
			typeof approval.payload.workItemId === "string"
				? approval.payload.workItemId
				: null,
		kind: "question",
		targetType: "user",
		subject: approval.description,
		prompt: approval.description,
		metadata: approval.payload,
		createdAt: approval.createdAt,
	});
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
				db,
				d1TediApprovalRequests,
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
				db,
				d1TediApprovalRequests,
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
				db,
				d1TediApprovalRequests,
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
				db,
				d1TediApprovalRequests,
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

function runtimeReceiptPolicyFence(db: DbClient) {
	const approvals = coreTable(db, d1TediApprovalRequests);
	return approvalPolicyRevisionFence(
		db,
		approvals.orgId,
		sql`COALESCE(${jsonRead(db, approvals.payload, ["approvalPolicyRevision"], "number")},0)`,
	);
}

async function runtimePolicyResolutionGate(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
	resolvedAt: string,
) {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const conditions: ReturnType<typeof approvalPolicyRevisionFence>[] = [];
	let policyRevision: number | undefined;
	const policyApproval =
		params.status === "approved"
			? await getApprovalRequestById(db, id)
			: undefined;
	if (params.status === "approved") {
		if (
			!policyApproval ||
			policyApproval.status !== "pending" ||
			policyApproval.expiresAt <= resolvedAt
		)
			return { allowed: false, conditions };
		const policy = await getOrganizationApprovalPolicy(
			db,
			policyApproval.orgId,
		);
		policyRevision = policy.revision;
		const evaluation = evaluateRuntimeApprovalPolicy(policy, policyApproval);
		if (!evaluation.evaluated) return { allowed: false, conditions };
		if (
			params.payload &&
			!evaluateRuntimeApprovalPolicy(policy, {
				...policyApproval,
				payload: params.payload,
			}).automaticApprovalAllowed
		)
			return { allowed: false, conditions };
		conditions.push(
			approvalPolicyRevisionFence(db, policyApproval.orgId, policy.revision),
		);
		if (evaluation.requirements.length) {
			// Editing the approved action needs a new request and fresh votes.
			if (params.payload || params.delegatedApproval)
				return { allowed: false, conditions };
			const votes = coreTable(db, d1RuntimeApprovalPolicyDecisions);
			const digest = Array.from(
				new Uint8Array(
					await crypto.subtle.digest(
						"SHA-256",
						new TextEncoder().encode(JSON.stringify(policyApproval.payload)),
					),
				),
			)
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
			const voteId = (ruleId: string) =>
				`${id}:${policy.revision}:${digest}:${ruleId}`;
			conditions.push(eq(tediApprovalRequests.payload, policyApproval.payload));
			const decider = params.policyDecider;
			if (decider) {
				await requireActivePrincipal(db, {
					orgId: policyApproval.orgId,
					...decider,
				});
				if (
					await areSameWorkParty(db, {
						organizationId: policyApproval.orgId,
						left: decider,
						right: { type: "tedi", id: policyApproval.tediId },
					})
				)
					return { allowed: false, conditions };
				const requester = policyApproval.payload.requestingAgent;
				if (
					requester &&
					typeof requester === "object" &&
					!Array.isArray(requester) &&
					typeof requester.principalId === "string" &&
					["external_agent", "tedi", "user"].includes(
						String(requester.principalType),
					)
				) {
					if (
						await areSameWorkParty(db, {
							organizationId: policyApproval.orgId,
							left: decider,
							right: {
								type: requester.principalType as
									| "external_agent"
									| "tedi"
									| "user",
								id: requester.principalId,
							},
						})
					)
						return { allowed: false, conditions };
				}
				const matching = evaluation.requirements.filter(
					(requirement) =>
						requirement.approverType === decider.type &&
						requirement.approverId === decider.id,
				);
				if (!matching.length) return { allowed: false, conditions };
				for (const requirement of matching)
					await db
						.insert(votes)
						.values({
							id: voteId(requirement.ruleId!),
							organizationId: policyApproval.orgId,
							approvalId: id,
							policyRevision: policy.revision,
							ruleId: requirement.ruleId!,
							deciderType: decider.type,
							deciderId: decider.id,
							decidedAt: resolvedAt,
						})
						.onConflictDoNothing();
			}
			const recorded = await db
				.select()
				.from(votes)
				.where(
					and(
						eq(votes.organizationId, policyApproval.orgId),
						eq(votes.approvalId, id),
						eq(votes.policyRevision, policy.revision),
					),
				)
				.limit(1001);
			if (recorded.length > 1000) return { allowed: false, conditions };
			for (const requirement of evaluation.requirements) {
				await requireActivePrincipal(db, {
					orgId: policyApproval.orgId,
					type: requirement.approverType!,
					id: requirement.approverId!,
				});
				conditions.push(
					exists(
						buildActivePrincipalStatement(db, {
							orgId: policyApproval.orgId,
							type: requirement.approverType!,
							id: requirement.approverId!,
						}),
					),
				);
				if (
					!recorded.some(
						(vote) =>
							vote.id === voteId(requirement.ruleId!) &&
							vote.ruleId === requirement.ruleId &&
							vote.deciderType === requirement.approverType &&
							vote.deciderId === requirement.approverId,
					)
				)
					return {
						allowed: false,
						pending: decider ? policyApproval : undefined,
						conditions,
					};
			}
		}
	}
	return { allowed: true, conditions, policyRevision };
}

export async function resolveApprovalRequest(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
): Promise<TediApprovalRequest | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const resolvedAt = new Date().toISOString();
	const conditions = [
		eq(tediApprovalRequests.id, id),
		eq(tediApprovalRequests.status, "pending"),
	];
	if (params.expectedProposal) {
		const { orgId, payload } = params.expectedProposal;
		conditions.push(
			eq(tediApprovalRequests.orgId, orgId),
			eq(tediApprovalRequests.payload, payload),
		);
	}
	const policyGate = await runtimePolicyResolutionGate(
		db,
		id,
		params,
		resolvedAt,
	);
	if (!policyGate.allowed) return policyGate.pending;
	conditions.push(...policyGate.conditions);
	if (params.status === "approved") {
		conditions.push(gt(tediApprovalRequests.expiresAt, resolvedAt));
	}
	const decisionId = crypto.randomUUID();
	// Read only to redact the fallback label; the batch still decides whether
	// this request can resolve and reads edge ownership from the updated row.
	const approval =
		params.status !== "cancelled" && params.resolution == null
			? await getApprovalRequestById(db, id)
			: undefined;
	const update = db
		.update(tediApprovalRequests)
		.set({
			status: params.status,
			resolvedBy: params.resolvedBy,
			resolvedAt,
			resolution: params.resolution ?? null,
			...(params.status === "approved"
				? {
						payload: jsonWrite(
							db,
							params.payload
								? jsonParameter(db, params.payload)
								: tediApprovalRequests.payload,
							["approvalPolicyRevision"],
							policyGate.policyRevision!,
						),
					}
				: {}),
			...(params.delegatedApproval
				? {
						payload: jsonWrite(
							db,
							jsonWrite(
								db,
								jsonWrite(
									db,
									tediApprovalRequests.payload,
									["delegatedApproval"],
									params.delegatedApproval,
								),
								["delegatedDecisionId"],
								decisionId,
							),
							["delegatedDecisionStatus"],
							params.status,
						),
					}
				: {}),
		})
		.where(and(...conditions))
		.returning(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		);
	if (coreStore(db) === "postgres") {
		return resolvePostgresApproval(db, update, params, {
			id,
			decisionId,
			resolvedAt,
			note:
				params.resolution ?? `${params.status}: ${approval?.description ?? ""}`,
		});
	}
	const edges =
		params.status === "cancelled"
			? []
			: [
					buildApprovalResolutionEdgesStatement(db, {
						id,
						resolvedAt,
						note:
							params.resolution ??
							`${params.status}: ${approval?.description ?? ""}`,
					}),
				];
	const results = params.delegatedApproval
		? (
				await db.batch([
					update,
					...edges,
					db.insert(auditWriteTable(db)).select(
						db
							.select({
								id: sql<string>`${decisionId}`.as("id"),
								organizationId: tediApprovalRequests.orgId,
								actorId: sql<string>`${params.delegatedApproval.actorId}`.as(
									"actor_id",
								),
								actorType:
									sql<string>`${params.delegatedApproval.actorType}`.as(
										"actor_type",
									),
								action: sql<string>`'approval_request.delegated_decision'`.as(
									"action",
								),
								resourceType: sql<string>`'approval_request'`.as(
									"resource_type",
								),
								resourceId: tediApprovalRequests.id,
								metadata: sql<
									Record<string, JsonValue>
								>`${JSON.stringify({ status: params.status, receipt: params.delegatedApproval })}`.as(
									"metadata",
								),
								timestamp:
									sql<Date>`${Math.floor(Date.parse(resolvedAt) / 1000)}`.as(
										"timestamp",
									),
							})
							.from(tediApprovalRequests)
							.where(
								and(
									eq(tediApprovalRequests.id, id),
									sql`${jsonRead(db, tediApprovalRequests.payload, ["delegatedDecisionId"])}=${decisionId}`,
								),
							),
					),
				])
			)[0]
		: (await db.batch([update, ...edges]))[0];
	return results[0];
}

/** RETURNING fences dependent writes to this CAS, including same-time retries. */
async function resolvePostgresApproval(
	db: DbClient,
	update: SQLWrapper,
	params: ResolveApprovalRequestParams,
	p: { id: string; decisionId: string; resolvedAt: string; note: string },
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const edges = coreTable(db, d1DecisionEdges);
	const resolved = db
		.$with(
			"resolved",
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.as(update.getSQL());
	const recordedEdges = db.$with("recorded_edges", { id: edges.id }).as(
		buildApprovalResolutionEdgesStatement(
			db,
			{ id: p.id, resolvedAt: p.resolvedAt, note: p.note },
			resolved as unknown as typeof d1TediApprovalRequests,
		)
			.returning({ id: edges.id })
			.getSQL(),
	);
	const auditTable = auditWriteTable(db);
	const audited = params.delegatedApproval
		? [
				db.$with("audited", { id: auditTable.id }).as(
					db
						.insert(auditTable)
						.select(
							db
								.select({
									id: sql<string>`${p.decisionId}`.as("id"),
									organizationId: resolved.orgId,
									actorId: sql<string>`${params.delegatedApproval.actorId}`.as(
										"actor_id",
									),
									actorType:
										sql<string>`${params.delegatedApproval.actorType}`.as(
											"actor_type",
										),
									action: sql<string>`'approval_request.delegated_decision'`.as(
										"action",
									),
									resourceType: sql<string>`'approval_request'`.as(
										"resource_type",
									),
									resourceId: resolved.id,
									metadata: jsonParameter(db, {
										status: params.status,
										receipt: params.delegatedApproval,
									}).as("metadata"),
									timestamp: sql<Date>`${p.resolvedAt}::timestamptz`.as(
										"timestamp",
									),
								})
								.from(resolved),
						)
						.returning({ id: auditTable.id })
						.getSQL(),
				),
			]
		: [];
	const [rows] = await db.batch([
		db
			.with(resolved, recordedEdges, ...audited)
			.select()
			.from(resolved),
	]);
	return rows[0];
}

/** Must immediately follow the approval CAS: changes() fences even same-time retries. */
function buildApprovalResolutionEdgesStatement(
	db: DbClient,
	p: { id: string; resolvedAt: string; note: string },
	resolved?: typeof d1TediApprovalRequests,
) {
	const workItems = coreTable(db, d1WorkItems);
	const tediApprovalRequests =
		resolved ?? coreTable(db, d1TediApprovalRequests);
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const note = containsCardSecret([p.note])
		? "Recorded decision"
		: p.note.replace(/\s+/g, " ").trim().slice(0, 280);
	const workId = sql<string>`${jsonRead(db, tediApprovalRequests.payload, ["workItemId"])}`;
	return db
		.insert(decisionEdges)
		.select(
			db
				.select({
					id: (coreStore(db) === "postgres"
						? sql<string>`gen_random_uuid()::text`
						: sql<string>`lower(hex(randomblob(16)))`
					).as("id"),
					orgId: tediApprovalRequests.orgId,
					fromKind: sql<"deck_card" | "work_item">`edge.from_kind`.as(
						"from_kind",
					),
					fromId:
						sql<string>`case when edge.from_kind = 'work_item' then ${workId} else 'approval:' || ${tediApprovalRequests.id} end`.as(
							"from_id",
						),
					kind: sql<"card_answers" | "decided_by">`edge.kind`.as("kind"),
					toKind: sql<"decision">`'decision'`.as("to_kind"),
					toId: sql<string>`${tediApprovalRequests.id}`.as("to_id"),
					source: sql<string>`'approval_resolution'`.as("source"),
					confidence: sql<number>`1`.as("confidence"),
					evidenceRef:
						sql<string>`'approval:' || ${tediApprovalRequests.id}`.as(
							"evidence_ref",
						),
					note: sql<string>`${note}`.as("note"),
					occurredAt: sql<string>`${p.resolvedAt}`.as("occurred_at"),
					createdAt: sql<string>`${p.resolvedAt}`.as("created_at"),
					updatedAt: sql<string>`${p.resolvedAt}`.as("updated_at"),
				})
				.from(tediApprovalRequests)
				.innerJoin(
					sql`(select 'deck_card' as from_kind, 'card_answers' as kind
					union all select 'deck_card', 'decided_by'
					union all select 'work_item', 'decided_by') edge`,
					sql`edge.from_kind = 'deck_card' or (
					${jsonType(db, tediApprovalRequests.payload, ["workItemId"])} = 'string'
					and exists (select 1 from ${workItems}
						where ${workItems.orgId} = ${tediApprovalRequests.orgId}
							and ${workItems.id} = ${workId})
				)`,
				)
				.where(
					and(
						resolved ? undefined : eq(tediApprovalRequests.id, p.id),
						inArray(tediApprovalRequests.status, ["approved", "rejected"]),
						eq(tediApprovalRequests.resolvedAt, p.resolvedAt),
						resolved ? undefined : sql`changes() = 1`,
					),
				),
		)
		.onConflictDoUpdate({
			target: [
				decisionEdges.orgId,
				decisionEdges.fromId,
				decisionEdges.fromKind,
				decisionEdges.kind,
				decisionEdges.toId,
				decisionEdges.toKind,
			],
			set: {
				source: sql`excluded.source`,
				confidence: sql`excluded.confidence`,
				evidenceRef: sql`excluded.evidence_ref`,
				note: sql`excluded.note`,
				occurredAt:
					coreStore(db) === "postgres"
						? sql`least(${decisionEdges.occurredAt}, excluded.occurred_at)`
						: sql`min(${decisionEdges.occurredAt}, excluded.occurred_at)`,
				updatedAt: sql`excluded.updated_at`,
			},
		});
}

export async function supersedeToolReviewApprovals(
	db: DbClient,
	input: { organizationId: string; appId: string },
) {
	const appTools = coreTable(db, d1AppTools);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	return db
		.update(tediApprovalRequests)
		.set({
			status: "cancelled",
			resolvedAt: new Date().toISOString(),
			resolution:
				"Superseded: no upstream tools remain pending. See tool review history for release approvals.",
		})
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
				eq(tediApprovalRequests.status, "pending"),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["appId"])} = ${input.appId}`,
				sql`not exists (select 1 from ${appTools} where ${appTools.appId} = ${input.appId} and ${appTools.reviewState} = 'pending')`,
			),
		)
		.returning(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		);
}

/** The open review card for an app's held upstream tool changes, if any. */
export async function getPendingToolReviewApprovalId(
	db: DbClient,
	input: { organizationId: string; appId: string },
): Promise<string | null> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
				eq(tediApprovalRequests.status, "pending"),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["appId"])} = ${input.appId}`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row?.id ?? null;
}

/** Snapshot, re-batch and replace the app's queue in one D1 transaction. */
export async function reconcileToolReviewApproval(
	db: DbClient,
	input: {
		organizationId: string;
		appId: string;
		appName: string;
		tediId: string;
		createdAt: string;
		expiresAt: string;
	},
) {
	const apps = coreTable(db, d1Apps);
	const appTools = coreTable(db, d1AppTools);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const id = crypto.randomUUID();
	const batchId = crypto.randomUUID();
	const ownedApp = sql`exists (select 1 from ${apps} where ${apps.id} = ${input.appId} and ${apps.organizationId} = ${input.organizationId})`;
	const pending = sql`pending.app_id = ${input.appId} and pending.review_state = 'pending'`;
	const count = sql<number>`(select count(*) from ${appTools} pending where ${pending})`;
	const [, , created] = await db.batch([
		db
			.update(appTools)
			.set({ reviewBatchId: batchId })
			.where(
				and(
					eq(appTools.appId, input.appId),
					eq(appTools.reviewState, "pending"),
					ownedApp,
				),
			),
		db
			.update(tediApprovalRequests)
			.set({
				status: "cancelled",
				resolvedAt: input.createdAt,
				resolution:
					"Superseded: upstream tools changed. Review the latest card; no tools were approved.",
				payload:
					coreStore(db) === "postgres"
						? sql`${tediApprovalRequests.payload} || jsonb_build_object('supersededBy', case when ${count} > 0 then ${id}::text else null end)`
						: sql`json_set(${tediApprovalRequests.payload}, '$.supersededBy', case when ${count} > 0 then ${id} else null end)`,
			})
			.where(
				and(
					eq(tediApprovalRequests.orgId, input.organizationId),
					eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
					eq(tediApprovalRequests.status, "pending"),
					sql`${jsonRead(db, tediApprovalRequests.payload, ["appId"])} = ${input.appId}`,
					ownedApp,
				),
			),
		db
			.insert(tediApprovalRequests)
			.select(
				db
					.select({
						id: sql<string>`${id}`.as("id"),
						tediId: sql<string>`${input.tediId}`.as("tedi_id"),
						orgId: apps.organizationId,
						actionType: sql<string>`'mcp.tool_catalog_change'`.as(
							"action_type",
						),
						description:
							sql<string>`'Review ' || ${count} || ' upstream tool change' || case when ${count} = 1 then '' else 's' end || ' for ' || ${input.appName}`.as(
								"description",
							),
						payload: (coreStore(db) === "postgres"
							? sql<
									Record<string, JsonValue>
								>`jsonb_build_object('kind', 'mcp_tool_catalog_change', 'appId', ${input.appId}::text, 'reviewBatchId', ${batchId}::text, 'expectedCount', ${count}, 'changes', (select coalesce(jsonb_agg(jsonb_build_object('rowId', pending.id, 'toolId', pending.tool_id, 'schemaSourceHash', coalesce(pending.review_pending->>'schemaSourceHash', pending.schema_source_hash), 'diff', pending.review_diff)), '[]'::jsonb) from ${appTools} pending where ${pending}))`
							: sql<
									Record<string, JsonValue>
								>`json_object('kind', 'mcp_tool_catalog_change', 'appId', ${input.appId}, 'reviewBatchId', ${batchId}, 'expectedCount', ${count}, 'changes', json((select json_group_array(json_object('rowId', pending.id, 'toolId', pending.tool_id, 'schemaSourceHash', coalesce(json_extract(pending.review_pending, '$.schemaSourceHash'), pending.schema_source_hash), 'diff', json(pending.review_diff))) from ${appTools} pending where ${pending})))`
						).as("payload"),
						status: sql<ApprovalStatus>`'pending'`.as("status"),
						createdAt: sql<string>`${input.createdAt}`.as("created_at"),
						expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
					})
					.from(apps)
					.where(
						and(
							eq(apps.id, input.appId),
							eq(apps.organizationId, input.organizationId),
							sql`${count} > 0`,
						),
					),
			)
			.returning(
				selectedStoredColumns(
					db,
					d1TediApprovalRequests,
					approvalRequestStoredColumns,
				),
			),
	]);
	if (created[0]) await recordApprovalCardCreation(db, created[0]);
	return created;
}

/**
 * Copy a held upstream definition onto the row being approved. Rows without
 * one (new tools) already carry their reviewed definition and keep it.
 */
function approvedPendingDefinition(db: DbClient) {
	const appTools = coreTable(db, d1AppTools);
	const field = (
		column: AnyColumn,
		key: string,
		kind: "text" | "json" = "text",
	) =>
		sql`case when ${appTools.reviewPending} is null then ${column} else ${jsonRead(db, appTools.reviewPending, [key], kind)} end`;
	return {
		toolTypeId: field(appTools.toolTypeId, "toolTypeId"),
		config: field(appTools.config, "config", "json"),
		inputSchema: field(appTools.inputSchema, "inputSchema", "json"),
		outputSchema: field(appTools.outputSchema, "outputSchema", "json"),
		title: field(appTools.title, "title"),
		description: field(appTools.description, "description"),
		icons: field(appTools.icons, "icons", "json"),
		executionTaskSupport: field(
			appTools.executionTaskSupport,
			"executionTaskSupport",
		),
		annotations: field(appTools.annotations, "annotations", "json"),
		writeCapability: field(appTools.writeCapability, "writeCapability"),
		meta: field(appTools.meta, "meta", "json"),
		schemaDialect: field(appTools.schemaDialect, "schemaDialect"),
		schemaSource: field(appTools.schemaSource, "schemaSource"),
		schemaSourceRef: field(appTools.schemaSourceRef, "schemaSourceRef"),
		schemaSourceHash: field(appTools.schemaSourceHash, "schemaSourceHash"),
		schemaSyncedAt: field(appTools.schemaSyncedAt, "schemaSyncedAt"),
	};
}

/** Resolve and activate one exact upstream-definition batch atomically. */
export async function resolveToolCatalogApprovalRequest(
	db: DbClient,
	id: string,
	params: Omit<ResolveApprovalRequestParams, "status"> & {
		status: "approved";
	},
): Promise<TediApprovalRequest | undefined> {
	const apps = coreTable(db, d1Apps);
	const appTools = coreTable(db, d1AppTools);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const resolvedAt = new Date().toISOString();
	const policyGate = await runtimePolicyResolutionGate(
		db,
		id,
		params,
		resolvedAt,
	);
	if (!policyGate.allowed) return policyGate.pending;
	const resolutionStatement = db
		.update(tediApprovalRequests)
		.set({
			status: "approved",
			resolvedBy: params.resolvedBy,
			resolvedAt,
			resolution: params.resolution ?? null,
			payload: jsonWrite(
				db,
				params.payload
					? jsonParameter(db, params.payload)
					: tediApprovalRequests.payload,
				["approvalPolicyRevision"],
				policyGate.policyRevision!,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, id),
				eq(tediApprovalRequests.status, "pending"),
				eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
				...policyGate.conditions,
				gt(tediApprovalRequests.expiresAt, resolvedAt),
				sql`${jsonType(db, tediApprovalRequests.payload, ["appId"])} = 'string'`,
				sql`${jsonType(db, tediApprovalRequests.payload, ["reviewBatchId"])} = 'string'`,
				coreStore(db) === "postgres"
					? sql`${jsonType(db, tediApprovalRequests.payload, ["expectedCount"])} = 'number' AND ${jsonRead(db, tediApprovalRequests.payload, ["expectedCount"], "number")} = trunc(${jsonRead(db, tediApprovalRequests.payload, ["expectedCount"], "number")})`
					: sql`json_type(${tediApprovalRequests.payload}, '$.expectedCount') = 'integer'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["expectedCount"], "number")} > 0`,
				sql`exists (
					select 1 from ${apps}
					where ${apps.id} = ${jsonRead(db, tediApprovalRequests.payload, ["appId"])}
						and ${apps.organizationId} = ${tediApprovalRequests.orgId}
				)`,
				sql`(
					select count(*) from ${appTools} pending
					where pending.app_id = ${jsonRead(db, tediApprovalRequests.payload, ["appId"])}
						and pending.review_state = 'pending'
				) = ${jsonRead(db, tediApprovalRequests.payload, ["expectedCount"], "number")}`,
				coreStore(db) === "postgres"
					? sql`not exists (
					select 1 from ${appTools} pending
					where pending.app_id = ${jsonRead(db, tediApprovalRequests.payload, ["appId"])}
						and pending.review_state = 'pending'
						and (pending.review_batch_id IS DISTINCT FROM ${jsonRead(db, tediApprovalRequests.payload, ["reviewBatchId"])}
							or not exists (select 1 from jsonb_array_elements(CASE WHEN jsonb_typeof(${tediApprovalRequests.payload}->'changes')='array' THEN ${tediApprovalRequests.payload}->'changes' ELSE '[]'::jsonb END) change(value)
								where change.value->>'rowId' = pending.id
									and change.value->>'schemaSourceHash' = coalesce(pending.review_pending->>'schemaSourceHash', pending.schema_source_hash)))
				)`
					: sql`not exists (
					select 1 from ${appTools} pending
					where pending.app_id = ${jsonRead(db, tediApprovalRequests.payload, ["appId"])}
						and pending.review_state = 'pending'
						and (pending.review_batch_id is not ${jsonRead(db, tediApprovalRequests.payload, ["reviewBatchId"])}
							or not exists (select 1 from json_each(${tediApprovalRequests.payload}, '$.changes') change
								where json_extract(change.value, '$.rowId') = pending.id
									and json_extract(change.value, '$.schemaSourceHash') = coalesce(json_extract(pending.review_pending, '$.schemaSourceHash'), pending.schema_source_hash)))
				)`,
			),
		)
		.returning(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		);
	const [resolvedRows] = await db.batch([
		resolutionStatement,
		db
			.update(appTools)
			.set({
				...approvedPendingDefinition(db),
				reviewState: "live",
				reviewDiff: null,
				reviewBatchId: null,
				reviewPending: null,
				updatedAt: resolvedAt,
			})
			.where(
				and(
					eq(appTools.reviewState, "pending"),
					sql`${appTools.appId} = (select ${jsonRead(db, sql`approved.payload`, ["appId"])} from ${tediApprovalRequests} approved where approved.id = ${id} and approved.status = 'approved' and approved.resolved_at = ${resolvedAt})`,
					sql`${appTools.reviewBatchId} = (select ${jsonRead(db, sql`approved.payload`, ["reviewBatchId"])} from ${tediApprovalRequests} approved where approved.id = ${id} and approved.status = 'approved' and approved.resolved_at = ${resolvedAt})`,
				),
			)
			.returning({ id: appTools.id }),
	]);
	const resolved = resolvedRows[0];
	if (resolved)
		await recordDecisionResolutionEdges(db, {
			orgId: resolved.orgId,
			cardId: `approval:${resolved.id}`,
			decisionId: resolved.id,
			workItemId: null,
			occurredAt: resolvedAt,
			source: "approval_resolution",
			evidenceRef: `approval:${resolved.id}`,
			note: resolved.resolution ?? `approved: ${resolved.description}`,
		});
	return resolved;
}

/**
 * Mark expired pending requests as "expired", optionally for one organization.
 * An approval is expired when its expiresAt timestamp is in the past.
 */
export async function expireStaleApprovals(
	db: DbClient,
	options: {
		organizationId?: string;
		resolvedBy?: string;
		dueIds?: string[];
	} = {},
): Promise<number> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const now = new Date().toISOString();
	const result = await db
		.update(tediApprovalRequests)
		.set({
			status: "expired",
			resolvedAt: now,
			...(options.resolvedBy
				? {
						resolvedBy: options.resolvedBy,
						resolution: "Expired: no one answered in time, so it did not run.",
					}
				: {}),
		})
		.where(
			and(
				// States idx_approval_requests_pending_expiry's condition, so the
				// sweep reads the requests it closes instead of the whole table.
				pendingApproval,
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				options.dueIds
					? anyIds(db, tediApprovalRequests.id, options.dueIds)
					: undefined,
				sql`${tediApprovalRequests.expiresAt} <= ${now}`,
				options.organizationId
					? eq(tediApprovalRequests.orgId, options.organizationId)
					: undefined,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return result.length;
}

export interface AdmitKernelAutoWriteParams {
	approval: CreateApprovalRequestParams;
	requestedAudit: InsertAuditEventParams;
	approvedAudit: InsertAuditEventParams;
	runId: string;
	metadata: KernelRuntimeRunUpdate["metadata"];
	resolvedAt: string;
	resolution: string;
}

export async function admitKernelAutoWrite(
	db: DbClient,
	input: AdmitKernelAutoWriteParams,
): Promise<boolean> {
	const policy = await getOrganizationApprovalPolicy(db, input.approval.orgId);
	if (
		!evaluateRuntimeApprovalPolicy(policy, input.approval)
			.automaticApprovalAllowed
	)
		return false;
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (input.approval.expiresAt <= input.resolvedAt)
		throw new Error("Auto approval expired before execution");
	// A strict approval PK insert is the replay fence. Never ignore a collision:
	// the whole batch must roll back before the caller can execute anything.
	const [, , , runs] = await db.batch([
		buildInsertAuditEventStatement(db, input.requestedAudit).statement,
		buildInsertAuditEventStatement(db, input.approvedAudit).statement,
		db
			.insert(tediApprovalRequests)
			.values({
				...input.approval,
				status: "approved",
				resolvedBy: "policy",
				resolvedAt: input.resolvedAt,
				payload: jsonWrite(
					db,
					jsonParameter(db, input.approval.payload),
					["approvalPolicyRevision"],
					policy.revision,
				),
				expiresAt: sql`CASE WHEN ${approvalPolicyRevisionFence(db, input.approval.orgId, policy.revision)} THEN ${input.approval.expiresAt} ELSE NULL END`,
				resolution: input.resolution,
				workflowId: input.approval.workflowId ?? null,
			})
			.returning(
				selectedStoredColumns(
					db,
					d1TediApprovalRequests,
					approvalRequestStoredColumns,
				),
			),
		db
			.update(kernelRuntimeRuns)
			.set({ metadata: input.metadata, updatedAt: input.resolvedAt })
			.where(
				and(
					eq(kernelRuntimeRuns.id, input.runId),
					eq(kernelRuntimeRuns.organizationId, input.approval.orgId),
					eq(kernelRuntimeRuns.status, "running"),
					isNull(
						sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["kernelWriteExecutedAt"])}`,
					),
				),
			)
			.returning({ id: kernelRuntimeRuns.id }),
	]);
	return runs.length > 0;
}

/** The open request for this exact gateway call, so a retry never parks twice. */
export async function findPendingOwnerToolApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
): Promise<{ id: string } | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "pending"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row;
}

/**
 * The open request an agent parked for this tool on this Work, from
 * any of its Attempts or with any arguments. A retry returns it instead of
 * opening another card.
 */
export async function findPendingAgentToolApproval(
	db: DbClient,
	input: {
		organizationId: string;
		workItemId: string;
		principalId: string;
		appSlug: string;
		toolId: string;
		now: string;
	},
): Promise<TediApprovalRequest | undefined> {
	const table = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.actionType, "mcp.tool_call"),
				eq(table.workItemId, input.workItemId),
				eq(table.status, "pending"),
				gt(table.expiresAt, input.now),
				sql`${jsonRead(db, table.payload, ["requestingAgent", "principalId"])} = ${input.principalId}`,
				sql`${jsonRead(db, table.payload, ["appSlug"])} = ${input.appSlug}`,
				sql`${jsonRead(db, table.payload, ["toolId"])} = ${input.toolId}`,
			),
		)
		// No ORDER BY: sorting on created_at steers D1 to the org+status index
		// and every pending request of the organization. Retries keep one card.
		.limit(1);
	return row;
}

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

export async function findPersonalConnectionReadApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({
			id: table.id,
			status: table.status,
			resolvedBy: table.resolvedBy,
		})
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.actionType, "connection.personal_read"),
				inArray(table.status, ["pending", "approved", "rejected"]),
				gt(table.expiresAt, input.now),
				isNull(table.consumedAt),
				sql`${jsonRead(db, table.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(table.createdAt))
		.limit(1);
	return row;
}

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

/** The recorded outcome of an approved gateway call the platform ran itself. */
export interface OwnerToolApprovalExecution {
	status: "queued" | "running" | "executed" | "failed";
	nextAttemptAt?: string;
	startedAt: string;
	finishedAt?: string;
	/** Plain-language result for people: "Client deleted", "Scope 'x' required". */
	summary?: string;
	error?: string;
	/**
	 * A failure the platform caused (catalog lookup, transport) rather than
	 * the target refusing or changing; an owner may try the call once more.
	 */
	retryable?: boolean;
	/** 2 on the first retry an owner or admin started, and so on; absent on the first run. */
	attempt?: number;
	retriedBy?: string;
	/** Only the requester can send it again (no provider call was made). */
	actionBy?: "requester";
	/** An owner or admin cleared it from the waiting list; it never runs again. */
	dismissedAt?: string;
	dismissedBy?: string;
}

/**
 * Clear an approved call's unfinished or failed run from the waiting list.
 * Only a run nothing is working on can be dismissed: a queued continuation,
 * a failed run, or one cut off longer than `staleBefore` ago. A live run keeps
 * going until it finishes or queues its next continuation.
 * Dismissed runs are never retried, by a person or by the queue.
 */
export async function dismissOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		now: string;
		dismissedBy: string;
		staleBefore: string;
	},
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				db,
				jsonWrite(
					db,
					tediApprovalRequests.payload,
					["execution", "dismissedAt"],
					input.now,
				),
				["execution", "dismissedBy"],
				input.dismissedBy,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				isNull(tediApprovalRequests.executionDismissedAt),
				sql`(
					${tediApprovalRequests.executionStatus} IN ('queued', 'failed')
					OR (${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
				)`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Claim a retry of a failed platform-side execution. Only an approved,
 * unexpired, unconsumed request wins, and only when its last run failed or
 * started before `staleBefore` and never finished (the request that ran it
 * was cut off before the gateway consumed the approval, so nothing happened).
 * The gateway's consumed receipt keeps the call to one run; the losing side
 * of any race never executes.
 */
export async function reclaimOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		now: string;
		retriedBy: string;
		staleBefore: string;
		/** 2 for the first retry, one more for each later retry. */
		attempt: number;
	},
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "running",
		startedAt: input.now,
		attempt: input.attempt,
		retriedBy: input.retriedBy,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			// Retain the deferral marker so a cut-off automatic retry can be recovered.
			payload:
				coreStore(db) === "postgres"
					? sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(db, execution)} || jsonb_build_object('nextAttemptAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "nextAttemptAt"])}))`
					: sql`json_set(${tediApprovalRequests.payload}, '$.execution', json(json_set(${JSON.stringify(execution)}, '$.nextAttemptAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "nextAttemptAt"])})))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`(
					${tediApprovalRequests.executionStatus} = 'failed'
					OR (${tediApprovalRequests.executionStatus} = 'queued'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "nextAttemptAt"])} <= ${input.now})
					OR (${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
				)`,
				isNull(tediApprovalRequests.consumedAt),
				isNull(tediApprovalRequests.executionDismissedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Claim the one platform-side execution of an approved gateway call. Only an
 * approved, unexpired, never-claimed request wins; a re-settle, a second
 * approval path or a cancel race loses the update and never executes.
 */
export async function claimOwnerToolApprovalExecution(
	db: DbClient,
	input: { id: string; organizationId: string; now: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "running",
		startedAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				db,
				tediApprovalRequests.payload,
				["execution"],
				execution,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} IS NOT NULL`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution"])} IS NULL`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Queue the first run of an approved call that the background approval queue
 * should run instead of the request that approved it (a long bulk cleanup is
 * cut off when that request ends). Same guards as the inline claim.
 */
export async function queueOwnerToolApprovalExecution(
	db: DbClient,
	input: { id: string; organizationId: string; now: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "queued",
		startedAt: input.now,
		nextAttemptAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				db,
				tediApprovalRequests.payload,
				["execution"],
				execution,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} IS NOT NULL`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution"])} IS NULL`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Re-queue deleting runs of continuable tools that were cut off mid-run. Only
 * for endpoints whose every run re-checks the same per-item rules (the
 * archived-items purge), so running the approved call again cannot do more
 * than the owner approved. Clears the consumed mark so the gateway admits
 * one more run; the run limit and approval expiry still bound it.
 *
 * A run that failed because the database was busy or the gateway timed out
 * is re-queued the same way, at most `maxTransientRetries` times per approval.
 */
export async function requeueStaleContinuableOwnerToolApprovals(
	db: DbClient,
	input: {
		now: string;
		staleBefore: string;
		endpoints: readonly string[];
		maxTransientRetries?: number;
	},
): Promise<number> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (input.endpoints.length === 0) return 0;
	const execution: OwnerToolApprovalExecution = {
		status: "queued",
		startedAt: input.now,
		nextAttemptAt: input.now,
		summary: "Continuing after an interrupted run",
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`(${tediApprovalRequests.payload} - 'consumedAt') || jsonb_build_object('execution', ${jsonParameter(db, execution)}, 'transientRetries', coalesce(${jsonRead(db, tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) + CASE WHEN ${tediApprovalRequests.executionStatus} = 'failed' THEN 1 ELSE 0 END)`
					: sql`json_set(json_remove(${tediApprovalRequests.payload}, '$.consumedAt'), '$.execution', json(${JSON.stringify(execution)}), '$.transientRetries', coalesce(${jsonRead(db, tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) + (${tediApprovalRequests.executionStatus} = 'failed'))`,
		})
		.where(
			and(
				// Approved, a tool call, not dismissed: stated as
				// idx_approval_requests_open_execution's own condition, then
				// narrowed to the two run states this sweep can re-queue.
				openOwnerToolRun,
				sql`${ownerToolRunStatus} IN ('running', 'failed')`,
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["target", "transport"])} = 'rpc'`,
				// bound-params: CONTINUABLE_OWNER_TOOL_ENDPOINTS, a fixed one-entry list
				inArray(
					sql`${jsonRead(db, tediApprovalRequests.payload, ["target", "endpoint"])}`,
					[...input.endpoints],
				),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["args", "dryRun"], "boolean")} = ${booleanValue(db, false)}`,
				sql`(
					(${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
					OR (${tediApprovalRequests.executionStatus} = 'failed'
						AND coalesce(${jsonRead(db, tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) < ${input.maxTransientRetries ?? 30}
						AND (${containsText(db, jsonRead(db, tediApprovalRequests.payload, ["execution", "error"]), "SERVICE_UNAVAILABLE")}
							OR ${containsText(db, jsonRead(db, tediApprovalRequests.payload, ["execution", "error"]), "timed out")}))
				)`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length;
}

/**
 * Re-arm an approved call whose tool reported more work under the same
 * approval (the archived-items purge stops at a per-call budget). Only the run
 * that the gateway consumed, identified by its `startedAt`, can re-arm it, and
 * only while the request is approved, unexpired and not dismissed. It stores
 * the narrowed arguments for the next run, queues it, and clears the consumed
 * mark so the gateway admits exactly one more run of those arguments.
 */
export async function continueOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		/** The finished run's claim. */
		startedAt: string;
		now: string;
		args: Record<string, unknown>;
		execution: OwnerToolApprovalExecution;
		continuation: Record<string, unknown>;
	},
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`(${tediApprovalRequests.payload} - 'consumedAt') || jsonb_build_object('args', ${jsonParameter(db, input.args)}, 'execution', ${jsonParameter(db, input.execution)}, 'continuation', ${jsonParameter(db, input.continuation)})`
					: sql`json_set(json_remove(${tediApprovalRequests.payload}, '$.consumedAt'), '$.args', json(${JSON.stringify(input.args)}), '$.execution', json(${JSON.stringify(input.execution)}), '$.continuation', json(${JSON.stringify(input.continuation)}))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${tediApprovalRequests.executionStatus} = 'running'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} = ${input.startedAt}`,
				sql`${tediApprovalRequests.consumedAt} IS NOT NULL`,
				isNull(tediApprovalRequests.executionDismissedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/** Record how the claimed execution ended, on the request itself. */
export async function recordOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		execution: OwnerToolApprovalExecution;
		/** Trusted gateway attestation that Site Builder never dispatched the tenant call. */
		credentialFailureBeforeDispatch?: boolean;
	},
): Promise<OwnerToolApprovalExecution | null> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const releaseCredentialFailure =
		input.credentialFailureBeforeDispatch === true &&
		input.execution.status === "failed" &&
		(input.execution.attempt ?? 1) < 2;
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`(CASE WHEN ${releaseCredentialFailure} THEN ${tediApprovalRequests.payload} - 'consumedAt' ELSE ${tediApprovalRequests.payload} END) || jsonb_build_object('execution', CASE WHEN ${releaseCredentialFailure} THEN ${jsonParameter(db, { ...input.execution, retryable: true })} WHEN ${tediApprovalRequests.consumedAt} IS NOT NULL THEN ${jsonParameter(db, { ...input.execution, retryable: false })} ELSE ${jsonParameter(db, input.execution)} END)`
					: releaseCredentialFailure
						? sql`json_set(json_remove(${tediApprovalRequests.payload}, '$.consumedAt'), '$.execution', json(${JSON.stringify({ ...input.execution, retryable: true })}))`
						: sql`json_set(${tediApprovalRequests.payload}, '$.execution', json(CASE WHEN ${tediApprovalRequests.consumedAt} IS NOT NULL THEN json_set(${JSON.stringify(input.execution)}, '$.retryable', json('false')) ELSE ${JSON.stringify(input.execution)} END))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} = ${input.execution.startedAt}`,
				...(releaseCredentialFailure
					? [sql`${tediApprovalRequests.executionStatus} = 'running'`]
					: []),
			),
		)
		.returning({ payload: tediApprovalRequests.payload });
	const execution = rows[0]?.payload.execution;
	return execution && typeof execution === "object" && !Array.isArray(execution)
		? (execution as unknown as OwnerToolApprovalExecution)
		: null;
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

/** Bounded anchor lookup for the canonical approval queue's tedi foreign key. */
export async function getApprovalAnchor(
	db: DbClient,
	organizationId: string,
	approverUserId?: string,
): Promise<{ id: string } | undefined> {
	const tedis = coreTable(db, d1Tedis);
	const [row] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				isNull(tedis.retiredAt),
				approverUserId
					? or(
							eq(tedis.scope, "organization"),
							and(
								eq(tedis.scope, "personal"),
								eq(tedis.ownerUserId, approverUserId),
							),
						)
					: undefined,
			),
		)
		.limit(1);
	return row;
}

/** Installation sweep: only explicitly deferred, unconsumed approved calls. */
/**
 * End runs that were cut off after the gateway consumed the approval. The
 * call may have changed the target, so it is never run again; the record
 * says the outcome is unknown instead of staying "running" forever.
 * Returns the ended requests, so the Work that asked can be told.
 */
export async function failConsumedStaleOwnerToolRuns(
	db: DbClient,
	input: { now: string; staleBefore: string },
): Promise<
	{ id: string; orgId: string; workItemId: string | null; error: string }[]
> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "failed",
		startedAt: input.now,
		finishedAt: input.now,
		error:
			"The run was cut off after the call started, so it may or may not have taken effect. Check the result before requesting it again.",
		retryable: false,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(db, execution)} || jsonb_build_object('startedAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])}))`
					: sql`json_set(${tediApprovalRequests.payload}, '$.execution', json(json_set(${JSON.stringify(execution)}, '$.startedAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])})))`,
		})
		.where(
			and(
				openOwnerToolRun,
				sql`${ownerToolRunStatus} = 'running'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore}`,
				sql`${tediApprovalRequests.consumedAt} IS NOT NULL`,
			),
		)
		.returning({
			id: tediApprovalRequests.id,
			orgId: tediApprovalRequests.orgId,
			workItemId: tediApprovalRequests.workItemId,
		});
	return rows.map((row) => ({ ...row, error: execution.error! }));
}

export async function listDueOwnerToolApprovals(
	db: DbClient,
	now: string,
	limit = 100,
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const postgres = coreStore(db) === "postgres";
	const started = jsonRead(db, table.payload, ["execution", "startedAt"]);
	const nextAttempt = jsonRead(db, table.payload, [
		"execution",
		"nextAttemptAt",
	]);
	return db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(table)
		.where(
			and(
				// Approved, a tool call, not dismissed: stated as
				// idx_approval_requests_open_execution's own condition, then
				// narrowed to the two run states that can be due.
				openOwnerToolRun,
				sql`${table.executionStatus} IN ('queued', 'running')`,
				sql`${jsonRead(db, table.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`(${table.executionStatus} = 'queued' OR (${table.executionStatus} = 'running' AND ${started} < ${new Date(Date.parse(now) - STALE_OWNER_TOOL_RUN_MS).toISOString()}))`,
				// A stale run is due whether or not a deferral scheduled it: a call run
				// inside the approving request has no nextAttemptAt when that request is cut off.
				sql`(${table.executionStatus} = 'running' OR ${nextAttempt} <= ${now})`,
				isNull(table.consumedAt),
			),
		)
		.orderBy(postgres ? sql`${nextAttempt} NULLS FIRST` : nextAttempt, table.id)
		.limit(limit);
}
