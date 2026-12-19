import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonWrite,
	jsonParameter,
	jsonType,
} from "../core-store/dialect";
import type { z } from "zod";
import type { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	recordApprovalCardCreation,
	runtimePolicyResolutionGate,
} from "@tedix/db/queries/approval-internals";
import {
	type SQLWrapper,
	and,
	eq,
	gt,
	inArray,
	isNull,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/cognitive-runtime";
import { workItems as d1WorkItems } from "../schema/work-items";
import type { KernelRuntimeRunUpdate } from "./kernel-runtime-runs";
import { selectedStoredColumns } from "./work-items/factory-state";
import {
	type TediApprovalRequest,
	pendingApproval,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../schema/approvals";
import { auditWriteTable } from "./audit-delivery";
import { decisionEdges as d1DecisionEdges } from "../schema/decision-graph";
import {
	buildInsertAuditEventStatement,
	type InsertAuditEventParams,
} from "./audit";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import {
	approvalPolicyRevisionFence,
	evaluateRuntimeApprovalPolicy,
	getOrganizationApprovalPolicy,
} from "./os-approval-rules";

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
	machineWriteScope?: "once" | "grant";
	delegatedApproval?: z.infer<typeof DelegatedApprovalReceiptSchema>;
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

interface ResolveKernelPolicyApprovalParams {
	id: string;
	organizationId: string;
	resolution: string;
	metadata: Record<string, JsonValue>;
}

export function resolveKernelPolicyApproval(
	db: DbClient,
	input: ResolveKernelPolicyApprovalParams,
): Promise<TediApprovalRequest | undefined> {
	return resolveApproval(
		db,
		input.id,
		{ status: "approved", resolvedBy: "policy", resolution: input.resolution },
		input,
	);
}

export function resolveApprovalRequest(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
): Promise<TediApprovalRequest | undefined> {
	return resolveApproval(db, id, params);
}

async function resolveApproval(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
	policyAudit?: ResolveKernelPolicyApprovalParams,
): Promise<TediApprovalRequest | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const resolvedAt = new Date().toISOString();
	const conditions = [
		eq(tediApprovalRequests.id, id),
		eq(tediApprovalRequests.status, "pending"),
	];
	if (policyAudit)
		conditions.push(eq(tediApprovalRequests.orgId, policyAudit.organizationId));
	if (params.expectedProposal) {
		const { orgId, payload } = params.expectedProposal;
		conditions.push(
			eq(tediApprovalRequests.orgId, orgId),
			eq(tediApprovalRequests.payload, payload),
		);
	}
	if (params.machineWriteScope)
		conditions.push(
			eq(tediApprovalRequests.actionType, HOME_MACHINE_WRITE_ACTION),
		);
	const policyGate = await runtimePolicyResolutionGate(
		db,
		id,
		params,
		resolvedAt,
		policyAudit?.organizationId,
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
	const approvedPayload =
		params.status === "approved"
			? jsonWrite(
					db,
					params.payload
						? jsonParameter(db, params.payload)
						: tediApprovalRequests.payload,
					["approvalPolicyRevision"],
					policyGate.policyRevision!,
				)
			: undefined;
	const update = db
		.update(tediApprovalRequests)
		.set({
			status: params.status,
			resolvedBy: params.resolvedBy,
			resolvedAt,
			resolution: params.resolution ?? null,
			...(approvedPayload
				? {
						payload: params.machineWriteScope
							? jsonWrite(
									db,
									approvedPayload,
									["approvalScope"],
									params.machineWriteScope,
								)
							: approvedPayload,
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
		return resolvePostgresApproval(
			db,
			update,
			params,
			{
				id,
				decisionId,
				resolvedAt,
				note:
					params.resolution ??
					`${params.status}: ${approval?.description ?? ""}`,
			},
			policyAudit,
		);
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
	if (policyAudit) {
		const [rows] = await db.batch([
			update,
			buildKernelPolicyAuditStatement(db, decisionId, resolvedAt, policyAudit),
			...edges,
		]);
		return rows[0];
	}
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
	policyAudit?: ResolveKernelPolicyApprovalParams,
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
	const audited = policyAudit
		? [
				db.$with("audited", { id: auditTable.id }).as(
					buildKernelPolicyAuditStatement(
						db,
						p.decisionId,
						p.resolvedAt,
						policyAudit,
						resolved as unknown as typeof d1TediApprovalRequests,
					)
						.returning({ id: auditTable.id })
						.getSQL(),
				),
			]
		: params.delegatedApproval
			? [
					db.$with("audited", { id: auditTable.id }).as(
						db
							.insert(auditTable)
							.select(
								db
									.select({
										id: sql<string>`${p.decisionId}`.as("id"),
										organizationId: resolved.orgId,
										actorId:
											sql<string>`${params.delegatedApproval.actorId}`.as(
												"actor_id",
											),
										actorType:
											sql<string>`${params.delegatedApproval.actorType}`.as(
												"actor_type",
											),
										action:
											sql<string>`'approval_request.delegated_decision'`.as(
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

function buildKernelPolicyAuditStatement(
	db: DbClient,
	decisionId: string,
	resolvedAt: string,
	audit: ResolveKernelPolicyApprovalParams,
	resolved?: typeof d1TediApprovalRequests,
) {
	const approval = resolved ?? coreTable(db, d1TediApprovalRequests);
	const metadata = jsonParameter(db, audit.metadata);
	return db.insert(auditWriteTable(db)).select(
		db
			.select({
				id: sql<string>`${decisionId}`.as("id"),
				organizationId: approval.orgId,
				actorId: sql<string>`'policy'`.as("actor_id"),
				actorType: sql<string>`'service'`.as("actor_type"),
				action: sql<string>`'approval.approved'`.as("action"),
				resourceType: sql<string>`'approval_request'`.as("resource_type"),
				resourceId: approval.id,
				metadata: (resolved
					? sql<
							Record<string, JsonValue>
						>`${metadata} || jsonb_build_object('actionType', ${approval.actionType}, 'tediId', ${approval.tediId})`
					: sql<
							Record<string, JsonValue>
						>`json_set(${metadata}, '$.actionType', ${approval.actionType}, '$.tediId', ${approval.tediId})`
				).as("metadata"),
				timestamp: (resolved
					? sql<Date>`${resolvedAt}::timestamptz`
					: sql<Date>`${Math.floor(Date.parse(resolvedAt) / 1000)}`
				).as("timestamp"),
			})
			.from(approval)
			.where(
				resolved
					? undefined
					: and(
							eq(approval.id, audit.id),
							eq(approval.orgId, audit.organizationId),
							sql`changes() = 1`,
						),
			),
	);
}

/** On D1, follow the CAS or its conditional one-row policy audit without intervening writes. */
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
