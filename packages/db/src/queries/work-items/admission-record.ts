import type { TaskContractTerms } from "@tedix/api-contract/schemas/task-contract-terms";
import { hasAdoptedEmptyTaskBudget } from "@tedix/api-contract/utils/task-contract-terms";
import { evaluateOrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import { and, eq, exists, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { OrganizationResourceClaim } from "../durable-sqlite/organization-work-state-rpc";
import { coreTable } from "../../core-store/client";
import { chunkForBoundParams } from "../../utils/batch";
import { noteWorkItemChange } from "../../core-store/work-change";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workAdmissions as d1WorkAdmissions,
	workBudgetReservations as d1WorkBudgetReservations,
	workResourceReservations as d1WorkResourceReservations,
	type WorkAdmission,
} from "../../schema/work-factory";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import { approvalPolicyRevisionFence } from "../os-approval-rules";
import { buildActivePrincipalStatement } from "./factory-validation";
import { ownerWorkApprovalStatements } from "./planning-approval";
import {
	WorkAdmissionError,
	type Eligibility,
	type EvaluateWorkAdmissionParams,
	type PreviewWorkAdmissionParams,
	type WorkAdmissionRejectionCode,
} from "./admissions";
import { evaluateAdmissionEligibility } from "./admission-evaluate";

// A reservation row binds 12 parameters and D1 allows 100 per statement.
const RESERVATION_ROWS_PER_STATEMENT = 8;

/** Read current executor eligibility without creating admission or reservation records. */
export async function previewWorkAdmission(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
): Promise<Eligibility> {
	return evaluateAdmissionEligibility(db, p);
}

function rejectionKey(
	p: EvaluateWorkAdmissionParams,
	code: WorkAdmissionRejectionCode,
) {
	const window = Math.floor(Date.parse(p.now) / 60_000);
	return `${p.orgId}:${p.workItemId}:${p.expectedAdmissionSpecRevision}:${p.executorType}:${p.executorId}:${code}:${window}`;
}
export async function evaluateAndRecordWorkAdmission(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
): Promise<WorkAdmission> {
	if (
		!Number.isFinite(p.leaseTtlMs) ||
		p.leaseTtlMs < 1000 ||
		p.leaseTtlMs > 3_600_000
	)
		throw new WorkAdmissionError(
			"stale_specification",
			"leaseTtlMs must be 1000..3600000",
		);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const eligibility = await previewWorkAdmission(db, p);
	if (eligibility.rejection) {
		const key = rejectionKey(p, eligibility.rejection.code);
		const rejectionExpiresAt = new Date(
			(Math.floor(Date.parse(p.now) / 60_000) + 1) * 60_000,
		).toISOString();
		try {
			return (
				await db
					.insert(workAdmissions)
					.values({
						id: p.id,
						orgId: p.orgId,
						workItemId: p.workItemId,
						workItemVersion: eligibility.item.version,
						admissionSpecRevision: eligibility.item.admissionSpecRevision,
						executorType: p.executorType,
						executorId: p.executorId,
						executorSessionId: p.executorSessionId,
						externalSessionKey: p.externalSessionKey,
						decision: "rejected",
						rejectionCode: eligibility.rejection.code,
						rejectionReason: eligibility.rejection.reason,
						rejectionKey: key,
						maxCostMicros: p.maxCostMicros,
						decidedAt: p.now,
						expiresAt: rejectionExpiresAt,
						createdAt: p.now,
					})
					.returning()
			)[0]!;
		} catch {
			const existing = (
				await db
					.select()
					.from(workAdmissions)
					.where(
						and(
							eq(workAdmissions.orgId, p.orgId),
							eq(workAdmissions.rejectionKey, key),
							eq(workAdmissions.decision, "rejected"),
							sql`${workAdmissions.expiresAt}>${p.now}`,
						),
					)
					.limit(1)
			)[0];
			if (existing) return existing;
			throw new WorkAdmissionError(
				eligibility.rejection.code,
				eligibility.rejection.reason,
			);
		}
	}
	const { statements, admissionResultIndex } = buildWorkAdmissionStatements(
		db,
		p,
		eligibility,
	);
	try {
		const results = await db.batch(statements);
		const admission = (results[admissionResultIndex] as WorkAdmission[])[0];
		if (!admission)
			throw new WorkAdmissionError(
				"stale_specification",
				"Work or executor eligibility changed before admission",
			);
		return admission;
	} catch (error) {
		rethrowWorkAdmissionWriteError(error);
	}
}
/** Prepare the admission and reservations for the Attempt's atomic start batch. */
export async function prepareWorkAdmission(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
) {
	if (
		!Number.isFinite(p.leaseTtlMs) ||
		p.leaseTtlMs < 1000 ||
		p.leaseTtlMs > 3_600_000
	)
		throw new WorkAdmissionError(
			"stale_specification",
			"leaseTtlMs must be 1000..3600000",
		);
	const eligibility = await previewWorkAdmission(db, p);
	if (eligibility.rejection)
		throw new WorkAdmissionError(
			eligibility.rejection.code,
			eligibility.rejection.reason,
		);
	return buildWorkAdmissionStatements(db, p, eligibility);
}

export interface PreparedWorkAdmission {
	id: string;
	expiresAt: string;
	resourceClaims: OrganizationResourceClaim[];
	statements: Parameters<DbQueryClient["batch"]>[0];
}

function buildWorkAdmissionStatements(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
	eligibility: Eligibility,
): PreparedWorkAdmission & { admissionResultIndex: number } {
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const workEvents = coreTable(db, d1WorkEvents);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const item = eligibility.item;
	const policy = eligibility.approvalPolicy!;
	const policyRequirements = evaluateOrganizationApprovalPolicy({
		policy,
		organizationId: p.orgId,
		subject: "work",
		actionKind: "admission",
		riskLevel: item.riskLevel,
	}).requirements.filter(
		(
			requirement,
		): requirement is typeof requirement & {
			ruleId: string;
			approverType: "user" | "tedi";
			approverId: string;
		} =>
			requirement.ruleId !== null &&
			requirement.approverType !== null &&
			requirement.approverId !== null,
	);
	const proposals = coreTable(db, d1WorkApprovalProposals);
	const decisions = coreTable(db, d1WorkApprovalDecisions);
	const policyFence = and(
		approvalPolicyRevisionFence(db, p.orgId, policy.revision),
		...policyRequirements.map((requirement) =>
			and(
				exists(
					db
						.select({ id: proposals.id })
						.from(proposals)
						.innerJoin(
							decisions,
							and(
								eq(decisions.proposalId, proposals.id),
								eq(decisions.resolvedProposalVersion, proposals.version),
								eq(decisions.decision, "approved"),
								eq(decisions.deciderType, requirement.approverType),
								eq(decisions.deciderId, requirement.approverId),
							),
						)
						.where(
							and(
								eq(proposals.orgId, p.orgId),
								eq(proposals.workItemId, item.id),
								eq(proposals.workItemVersion, item.version),
								eq(proposals.action, "admission"),
								eq(proposals.authorityKey, requirement.key),
								eq(proposals.status, "approved"),
								sql`${proposals.expiresAt}>${p.now}`,
							),
						),
				),
				exists(
					buildActivePrincipalStatement(db, {
						orgId: p.orgId,
						type: requirement.approverType,
						id: requirement.approverId,
					}),
				),
			),
		),
	);
	noteWorkItemChange(p.orgId, p.workItemId);
	const explicitTerms = item.acceptanceContract?.taskContract;
	// Default terms authorize no additional model usage. Owners can allocate it explicitly.
	const terms: TaskContractTerms = explicitTerms ?? {
		version: 2,
		goal: [item.title, item.acceptanceContract?.doneLooksLike, item.description]
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 10_000),
		successCriterion: [{ path: ["completed"], equals: true }],
		budget: { maxTokens: 0, maxCostUsd: 0 },
		remainingDepth: Math.max(
			0,
			WORK_DELEGATION_DEFAULTS.maxDelegationDepth - (item.delegationDepth ?? 0),
		),
		errorAllowance: Math.min(
			19,
			Math.max(
				0,
				(item.maxAttempts ?? WORK_DELEGATION_DEFAULTS.maxAttempts) - 1,
			),
		),
		returnFormat: {
			type: "object",
			properties: { completed: { type: "boolean" } },
			required: ["completed"],
			additionalProperties: false,
		},
		deadline: new Date(
			Math.min(
				Date.parse(p.now) + 24 * 60 * 60 * 1000,
				item.deadline ? Date.parse(item.deadline) : Infinity,
				item.purposeExceptionExpiresAt && item.purposeExceptionExpiresAt > p.now
					? Date.parse(item.purposeExceptionExpiresAt)
					: Infinity,
			),
		).toISOString(),
	};
	const expiresAt = new Date(
		Math.min(
			Date.parse(p.now) + p.leaseTtlMs,
			explicitTerms ? Date.parse(explicitTerms.deadline) : Infinity,
		),
	).toISOString();
	const admissionInsert = db
		.insert(workAdmissions)
		.values({
			id: p.id,
			orgId: p.orgId,
			workItemId: p.workItemId,
			workItemVersion: p.expectedWorkItemVersion,
			admissionSpecRevision: p.expectedAdmissionSpecRevision,
			executorType: p.executorType,
			executorId: p.executorId,
			executorSessionId: p.executorSessionId,
			externalSessionKey: p.externalSessionKey,
			decision: "admitted",
			maxCostMicros: p.maxCostMicros,
			decidedAt: p.now,
			expiresAt: sql`CASE WHEN ${policyFence} THEN ${expiresAt} ELSE NULL END`,
			createdAt: p.now,
		})
		.returning();
	const resourceInserts = chunkForBoundParams(
		eligibility.requirements,
		RESERVATION_ROWS_PER_STATEMENT,
	).map((rows) =>
		db
			.insert(workResourceReservations)
			.values(
				rows.map((r) => ({
					id: crypto.randomUUID(),
					orgId: p.orgId,
					admissionId: p.id,
					workItemId: p.workItemId,
					poolId: r.poolId!,
					poolVersion: r.poolVersion!,
					resourceKey: r.resourceKey,
					quantity: r.quantity,
					state: "active" as const,
					reservedAt: p.now,
					expiresAt,
					version: 1,
				})),
			)
			.returning({ id: workResourceReservations.id }),
	);
	const budgetInserts = chunkForBoundParams(
		eligibility.envelopes,
		RESERVATION_ROWS_PER_STATEMENT,
	).map((rows) =>
		db
			.insert(workBudgetReservations)
			.values(
				rows.map((e) => ({
					id: crypto.randomUUID(),
					orgId: p.orgId,
					admissionId: p.id,
					workItemId: p.workItemId,
					envelopeId: e.id,
					envelopeVersion: e.version,
					amountMicros: e.reservationMicros,
					consumedMicros: null,
					state: "active" as const,
					reservedAt: p.now,
					expiresAt,
					version: 1,
				})),
			)
			.returning({ id: workBudgetReservations.id }),
	);
	const delegationStatements = ownerWorkApprovalStatements(db, item, p.now);
	return {
		id: p.id,
		expiresAt,
		resourceClaims: eligibility.requirements.map((requirement) => ({
			poolId: requirement.poolId!,
			resourceKey: requirement.resourceKey,
			quantity: requirement.quantity,
			capacity: requirement.capacity!,
		})),
		admissionResultIndex: delegationStatements.length,
		statements: [
			...delegationStatements,
			admissionInsert,
			db.insert(workEvents).values({
				id: p.id,
				orgId: p.orgId,
				workItemId: p.workItemId,
				eventType: "admission.task_contract",
				actorType: p.executorType === "human" ? "user" : p.executorType,
				actorId: p.executorId,
				payload: {
					taskContract: terms,
					defaulted: !explicitTerms,
					...(hasAdoptedEmptyTaskBudget(explicitTerms?.budget, item.metadata)
						? { adoptedEmptyAllocation: true }
						: {}),
					workVersion: p.expectedWorkItemVersion,
					admissionSpecRevision: p.expectedAdmissionSpecRevision,
				},
				occurredAt: p.now,
			}),
			...resourceInserts,
			...budgetInserts,
		] as const,
	};
}

export function rethrowWorkAdmissionWriteError(error: unknown): never {
	const detail = describeCause(error);
	const gates: Array<[RegExp, WorkAdmissionRejectionCode, string]> = [
		[
			/NOT NULL constraint failed: work_admissions.expires_at|null value in column "expires_at" of relation "work_admissions"/i,
			"approval_blocked",
			"Approval policy or a named decision changed before admission",
		],
		[
			/budget (?:exhausted|reservation (?:missing|does not match))/i,
			"budget_blocked",
			"Budget reservation is no longer available",
		],
		[
			/resource (?:capacity exhausted|reservation (?:missing|does not match))/i,
			"resource_blocked",
			"Resource reservation is no longer available",
		],
		[
			/work already running|uniq_work_attempt_active|work_attempts.org_id, work_attempts.work_item_id/i,
			"already_running",
			"An active Attempt already owns this Work Item",
		],
		[
			/dependency blocked/i,
			"dependencies_blocked",
			"A blocking dependency is no longer complete",
		],
		[
			/capability (?:missing|revoked)/i,
			"capability_blocked",
			"Executor capability is no longer available",
		],
		[
			/approval (?:missing|expired|revoked)/i,
			"approval_blocked",
			"Required approval is no longer valid",
		],
		[
			/stale admission|admission receipt is not current|active admission|expired admission|inactive .*executor|NOT NULL constraint failed: work_events.org_id|null value in column "org_id" of relation "work_events"/i,
			"stale_specification",
			"Work or executor eligibility changed before Attempt start",
		],
		[
			// The Attempt guard trigger aborts a handed-in Work Item, or a Check
			// started by the session that handed in the result. That is a refusal
			// the caller can act on, not a server fault.
			/waiting on independent review/i,
			"evaluation_required",
			"Work is waiting on independent review; a fresh session must run the check",
		],
		[
			/facts exceed admission cap/i,
			"evaluation_required",
			"Admission facts exceed the evaluation limit",
		],
	];
	for (const [pattern, code, reason] of gates)
		if (pattern.test(detail)) throw new WorkAdmissionError(code, reason);
	throw error;
}

function describeCause(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth += 1) {
		parts.push(current.message);
		const { code, column, table } = current as {
			code?: unknown;
			column?: unknown;
			table?: unknown;
		};
		if (
			code === "23502" &&
			typeof column === "string" &&
			typeof table === "string"
		)
			parts.push(
				`null value in column "${column}" of relation "${table}" violates not-null constraint`,
			);
		current = current.cause;
	}
	return parts.join(" | ");
}
