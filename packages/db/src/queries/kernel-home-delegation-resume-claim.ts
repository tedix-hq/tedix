import { and, eq, exists, isNull, notExists, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { chatDispatchIdempotency as d1ChatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { kernelRuntimeEvents as d1KernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { workAttempts as d1WorkAttempts } from "../schema/work-attempts";
import { workItems as d1WorkItems } from "../schema/work-items";
import { runtimeSubmissions as d1RuntimeSubmissions } from "../schema/runtime-submissions";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { jsonRead, jsonType } from "../core-store/dialect";
import { pgTextArray } from "../core-store/pg-sql";
import { type KernelRuntimeEvent } from "../schema/runtime-event-ledgers";
import {
	type StoreDb,
	postgres,
	jsonDocument,
	jsonLiteral,
	jsonSetPaths,
	kernelRunStoredColumns,
	runWorkItemId,
	runTargetTediId,
} from "./kernel-run-json";
import { type KernelRuntimeRun } from "./kernel-runtime-runs";
import { homeDelegationResolutionReceiptExists } from "./kernel-delegation-resolution-claims";

export interface ApprovedHomeDelegationApprovalEventSet {
	digest: string;
	originalExpiresAt: string;
	events: KernelRuntimeEvent[];
}

export function validApprovalEventSet(
	value: unknown,
): value is ApprovedHomeDelegationApprovalEventSet {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proof = value as Partial<ApprovedHomeDelegationApprovalEventSet>;
	if (
		typeof proof.digest !== "string" ||
		!/^[a-f0-9]{64}$/.test(proof.digest) ||
		typeof proof.originalExpiresAt !== "string" ||
		!Number.isFinite(Date.parse(proof.originalExpiresAt)) ||
		!Array.isArray(proof.events) ||
		proof.events.length < 2 ||
		proof.events.length > 8 ||
		new TextEncoder().encode(JSON.stringify(proof)).byteLength > 256 * 1024
	)
		return false;
	const ids = new Set<string>();
	let previous = "";
	for (const event of proof.events) {
		if (
			!event ||
			typeof event !== "object" ||
			typeof event.id !== "string" ||
			!event.id ||
			typeof event.createdAt !== "string" ||
			!Number.isFinite(Date.parse(event.createdAt)) ||
			ids.has(event.id) ||
			![
				"id",
				"organizationId",
				"runId",
				"conversationId",
				"kind",
				"createdAt",
				"payload",
				"runtimeMetadata",
				"runtimeBackend",
				"runtimeExternalId",
				"runtimeExternalUrl",
				"delegatedTediId",
				"childRunId",
				"causeEventId",
				"messageId",
				"sequence",
				"delta",
				"traceId",
			].every((key) => Object.hasOwn(event, key))
		)
			return false;
		const key = `${event.createdAt}\0${event.id}`;
		if (key <= previous) return false;
		previous = key;
		ids.add(event.id);
	}
	return true;
}

/** Freeze the complete approval history, including producer fields, through the send boundary. */
export function approvedHomeApprovalHistoryGuard(
	db: StoreDb,
	input: Pick<
		ClaimApprovedHomeDelegationResumeParams,
		| "organizationId"
		| "runId"
		| "conversationId"
		| "approvalEventId"
		| "approvalResolvedAt"
		| "approvalEventSet"
	>,
	now: string,
) {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const proof = input.approvalEventSet;
	if (!proof)
		return sql`(select count(*) from ${kernelRuntimeEvents} where ${kernelRuntimeEvents.organizationId} = ${input.organizationId} and ${kernelRuntimeEvents.runId} = ${input.runId} and ${kernelRuntimeEvents.kind} = 'approval.resolved') = 1`;
	if (
		!validApprovalEventSet(proof) ||
		!Number.isFinite(Date.parse(now)) ||
		Date.parse(proof.originalExpiresAt) <= Date.parse(now) ||
		proof.events.at(-1)?.id !== input.approvalEventId ||
		proof.events.at(-1)?.createdAt !== input.approvalResolvedAt ||
		proof.events.some(
			(event) =>
				event.organizationId !== input.organizationId ||
				event.runId !== input.runId ||
				event.conversationId !== input.conversationId ||
				event.kind !== "approval.resolved",
		)
	)
		return postgres(db) ? sql`false` : sql`0`;
	if (postgres(db)) {
		const field = (name: string) => sql`(approval_snapshot.value ->> ${name})`;
		return sql`
		${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "expiresAt"])} = ${proof.originalExpiresAt}
		and (select count(*) from ${kernelRuntimeEvents} where ${kernelRuntimeEvents.organizationId} = ${input.organizationId} and ${kernelRuntimeEvents.runId} = ${input.runId} and ${kernelRuntimeEvents.kind} = 'approval.resolved') = ${proof.events.length}
		and not exists (
			select 1 from ${kernelRuntimeEvents} where ${kernelRuntimeEvents.organizationId} = ${input.organizationId} and ${kernelRuntimeEvents.runId} = ${input.runId} and ${kernelRuntimeEvents.kind} = 'approval.resolved'
			and not exists (select 1 from jsonb_array_elements(${JSON.stringify(proof.events)}::text::jsonb) as approval_snapshot(value) where
				${kernelRuntimeEvents.id} IS NOT DISTINCT FROM ${field("id")}
				and ${kernelRuntimeEvents.organizationId} IS NOT DISTINCT FROM ${field("organizationId")}
				and ${kernelRuntimeEvents.runId} IS NOT DISTINCT FROM ${field("runId")}
				and ${kernelRuntimeEvents.conversationId} IS NOT DISTINCT FROM ${field("conversationId")}
				and ${kernelRuntimeEvents.kind} IS NOT DISTINCT FROM ${field("kind")}
				and ${kernelRuntimeEvents.createdAt} IS NOT DISTINCT FROM ${field("createdAt")}
				and coalesce(${kernelRuntimeEvents.payload}, 'null'::jsonb) = (approval_snapshot.value -> 'payload')
				and coalesce(${kernelRuntimeEvents.runtimeMetadata}, 'null'::jsonb) = (approval_snapshot.value -> 'runtimeMetadata')
				and ${kernelRuntimeEvents.runtimeBackend} IS NOT DISTINCT FROM ${field("runtimeBackend")}
				and ${kernelRuntimeEvents.runtimeExternalId} IS NOT DISTINCT FROM ${field("runtimeExternalId")}
				and ${kernelRuntimeEvents.runtimeExternalUrl} IS NOT DISTINCT FROM ${field("runtimeExternalUrl")}
				and ${kernelRuntimeEvents.delegatedTediId} IS NOT DISTINCT FROM ${field("delegatedTediId")}
				and ${kernelRuntimeEvents.childRunId} IS NOT DISTINCT FROM ${field("childRunId")}
				and ${kernelRuntimeEvents.causeEventId} IS NOT DISTINCT FROM ${field("causeEventId")}
				and ${kernelRuntimeEvents.messageId} IS NOT DISTINCT FROM ${field("messageId")}
				and ${kernelRuntimeEvents.sequence} IS NOT DISTINCT FROM (${field("sequence")})::bigint
				and ${kernelRuntimeEvents.delta} IS NOT DISTINCT FROM ${field("delta")}
				and ${kernelRuntimeEvents.traceId} IS NOT DISTINCT FROM ${field("traceId")}
			)
		)`;
	}
	return sql`
		json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegation.expiresAt') = ${proof.originalExpiresAt}
		and (select count(*) from ${kernelRuntimeEvents} where ${kernelRuntimeEvents.organizationId} = ${input.organizationId} and ${kernelRuntimeEvents.runId} = ${input.runId} and ${kernelRuntimeEvents.kind} = 'approval.resolved') = ${proof.events.length}
		and not exists (
			select 1 from ${kernelRuntimeEvents} where ${kernelRuntimeEvents.organizationId} = ${input.organizationId} and ${kernelRuntimeEvents.runId} = ${input.runId} and ${kernelRuntimeEvents.kind} = 'approval.resolved'
			and not exists (select 1 from json_each(${JSON.stringify(proof.events)}) as approval_snapshot where
				${kernelRuntimeEvents.id} is json_extract(approval_snapshot.value, '$.id')
				and ${kernelRuntimeEvents.organizationId} is json_extract(approval_snapshot.value, '$.organizationId')
				and ${kernelRuntimeEvents.runId} is json_extract(approval_snapshot.value, '$.runId')
				and ${kernelRuntimeEvents.conversationId} is json_extract(approval_snapshot.value, '$.conversationId')
				and ${kernelRuntimeEvents.kind} is json_extract(approval_snapshot.value, '$.kind')
				and ${kernelRuntimeEvents.createdAt} is json_extract(approval_snapshot.value, '$.createdAt')
				and json(${kernelRuntimeEvents.payload}) is json_extract(approval_snapshot.value, '$.payload')
				and json(${kernelRuntimeEvents.runtimeMetadata}) is json_extract(approval_snapshot.value, '$.runtimeMetadata')
				and ${kernelRuntimeEvents.runtimeBackend} is json_extract(approval_snapshot.value, '$.runtimeBackend')
				and ${kernelRuntimeEvents.runtimeExternalId} is json_extract(approval_snapshot.value, '$.runtimeExternalId')
				and ${kernelRuntimeEvents.runtimeExternalUrl} is json_extract(approval_snapshot.value, '$.runtimeExternalUrl')
				and ${kernelRuntimeEvents.delegatedTediId} is json_extract(approval_snapshot.value, '$.delegatedTediId')
				and ${kernelRuntimeEvents.childRunId} is json_extract(approval_snapshot.value, '$.childRunId')
				and ${kernelRuntimeEvents.causeEventId} is json_extract(approval_snapshot.value, '$.causeEventId')
				and ${kernelRuntimeEvents.messageId} is json_extract(approval_snapshot.value, '$.messageId')
				and ${kernelRuntimeEvents.sequence} is json_extract(approval_snapshot.value, '$.sequence')
				and ${kernelRuntimeEvents.delta} is json_extract(approval_snapshot.value, '$.delta')
				and ${kernelRuntimeEvents.traceId} is json_extract(approval_snapshot.value, '$.traceId')
			)
		)`;
}

export interface ClaimApprovedHomeDelegationResumeParams {
	organizationId: string;
	runId: string;
	conversationId: string;
	expectedUpdatedAt: string;
	expectedLatestEventAt: string | null;
	expectedMetadata: Record<string, JsonValue>;
	approvalEventId: string;
	approvalResolvedAt: string;
	approvalEventSet?: ApprovedHomeDelegationApprovalEventSet;
	workItemId: string;
	workItemVersion: number;
	admissionSpecRevision: string;
	scopeDigest: string;
	targetTediId: string;
	expectedChildRunId: string;
	now: string;
	claimId: string;
}

/** Claim one exact recorded approval without rewriting its actor, receipt or selected Work. */
export async function claimApprovedHomeDelegationResume(
	db: DbQueryClient,
	input: ClaimApprovedHomeDelegationResumeParams,
): Promise<KernelRuntimeRun | null> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const chatDispatchIdempotency = coreTable(db, d1ChatDispatchIdempotency);
	const runtimeSubmissions = coreTable(db, d1RuntimeSubmissions);
	const currentWork = db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.id, input.workItemId),
				eq(workItems.orgId, input.organizationId),
				eq(workItems.disposition, "accepted"),
				eq(workItems.version, input.workItemVersion),
				eq(workItems.admissionSpecRevision, input.admissionSpecRevision),
			),
		);
	const approvedReceipt = db
		.select({ payload: kernelRuntimeEvents.payload })
		.from(kernelRuntimeEvents)
		.where(
			and(
				eq(kernelRuntimeEvents.id, input.approvalEventId),
				eq(kernelRuntimeEvents.organizationId, input.organizationId),
				eq(kernelRuntimeEvents.runId, input.runId),
				eq(kernelRuntimeEvents.conversationId, input.conversationId),
				eq(kernelRuntimeEvents.kind, "approval.resolved"),
				eq(kernelRuntimeEvents.createdAt, input.approvalResolvedAt),
				sql`${jsonRead(db, kernelRuntimeEvents.payload, ["status"])} = 'approved'`,
				sql`${jsonType(db, kernelRuntimeEvents.payload, ["delegationWorkOrder"])} = 'object'`,
				sql`${jsonRead(db, kernelRuntimeEvents.payload, ["delegationWorkOrder", "targetTediId"])} = ${runTargetTediId(db)}`,
				sql`(${jsonRead(db, kernelRuntimeEvents.payload, ["delegationWorkOrder", "workItemId"])} is null or ${jsonRead(db, kernelRuntimeEvents.payload, ["delegationWorkOrder", "workItemId"])} = ${input.workItemId})`,
			),
		);
	const receiptWorkOrder = postgres(db)
		? sql`((${approvedReceipt}) #> '{delegationWorkOrder}')`
		: sql`json_extract((${approvedReceipt}), '$.delegationWorkOrder')`;
	const receiptField = (key: string) =>
		postgres(db)
			? sql`((${approvedReceipt}) #> ${pgTextArray([key])}::text[])`
			: sql`json_extract((${approvedReceipt}), ${"$." + key})`;
	const [run] = await db
		.update(kernelRuntimeRuns)
		.set({
			updatedAt: input.now,
			metadata: jsonSetPaths(
				db,
				jsonDocument(db, {
					...input.expectedMetadata,
					homeDelegationResume: {
						version: 1,
						phase: "claimed",
						claimId: input.claimId,
						approvalEventId: input.approvalEventId,
						approvalResolvedAt: input.approvalResolvedAt,
						workItemId: input.workItemId,
						workItemVersion: input.workItemVersion,
						admissionSpecRevision: input.admissionSpecRevision,
						scopeDigest: input.scopeDigest,
						targetTediId: input.targetTediId,
						expectedChildRunId: input.expectedChildRunId,
						claimedAt: input.now,
						...(input.approvalEventSet
							? { approvalEventSet: input.approvalEventSet }
							: {}),
					},
				}),
				[
					[["homeDelegation", "workOrder"], receiptWorkOrder],
					[["delegationWorkOrder"], receiptWorkOrder],
					[["homeDelegation", "resolutionStatus"], jsonLiteral(db, "approved")],
					[
						["homeDelegation", "resolvedAt"],
						jsonLiteral(db, input.approvalResolvedAt),
					],
					[["homeDelegation", "resolution"], receiptField("resolution")],
					[["homeDelegation", "resolvedBy"], receiptField("resolvedBy")],
				],
			),
		})
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.runId),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.conversationId, input.conversationId),
				eq(kernelRuntimeRuns.status, "requires_approval"),
				eq(kernelRuntimeRuns.updatedAt, input.expectedUpdatedAt),
				input.expectedLatestEventAt === null
					? isNull(kernelRuntimeRuns.latestEventAt)
					: eq(kernelRuntimeRuns.latestEventAt, input.expectedLatestEventAt),
				eq(kernelRuntimeRuns.metadata, input.expectedMetadata),
				isNull(kernelRuntimeRuns.childRunId),
				isNull(kernelRuntimeRuns.delegatedTediId),
				isNull(kernelRuntimeRuns.childConversationId),
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`,
				sql`(${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim"])} is null or (${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "phase"])} = 'admission_failed' and ${homeDelegationResolutionReceiptExists(db)} and ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "approvalEventId"])} = ${input.approvalEventId} and ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "approvalResolvedAt"])} = ${input.approvalResolvedAt} and (${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "workItemId"])} is null or ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "workItemId"])} = ${input.workItemId}) and (${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "scopeDigest"])} is null or ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "scopeDigest"])} = ${input.scopeDigest})))`,
				sql`${jsonType(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder"])} = 'object'`,
				sql`coalesce(${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "resolutionStatus"])}, '') <> 'rejected'`,
				sql`coalesce(${runWorkItemId(db)}, ${jsonRead(db, kernelRuntimeRuns.runtimeMetadata, ["workItemId"])}, ${jsonRead(db, kernelRuntimeRuns.metadata, ["redriveInput", "runtimeMetadata", "workItemId"])}, ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder", "workItemId"])}) = ${input.workItemId}`,
				sql`(${runWorkItemId(db)} is null or ${runWorkItemId(db)} = ${input.workItemId})`,
				sql`(${jsonRead(db, kernelRuntimeRuns.runtimeMetadata, ["workItemId"])} is null or ${jsonRead(db, kernelRuntimeRuns.runtimeMetadata, ["workItemId"])} = ${input.workItemId})`,
				sql`(${jsonRead(db, kernelRuntimeRuns.metadata, ["redriveInput", "runtimeMetadata", "workItemId"])} is null or ${jsonRead(db, kernelRuntimeRuns.metadata, ["redriveInput", "runtimeMetadata", "workItemId"])} = ${input.workItemId})`,
				sql`(${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder", "workItemId"])} is null or ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder", "workItemId"])} = ${input.workItemId})`,
				notExists(
					db
						.select({ id: workAttempts.id })
						.from(workAttempts)
						.where(
							and(
								eq(workAttempts.orgId, input.organizationId),
								eq(workAttempts.executorType, "tedi"),
								eq(workAttempts.executorId, input.targetTediId),
								eq(workAttempts.runId, input.expectedChildRunId),
							),
						),
				),

				notExists(
					db
						.select({ id: workAttempts.id })
						.from(workAttempts)
						.where(
							and(
								eq(workAttempts.orgId, input.organizationId),
								eq(workAttempts.workItemId, input.workItemId),
								eq(workAttempts.runId, input.expectedChildRunId),
							),
						),
				),
				notExists(
					db
						.select({ id: chatDispatchIdempotency.idempotencyKey })
						.from(chatDispatchIdempotency)
						.where(
							and(
								eq(chatDispatchIdempotency.tediId, input.targetTediId),
								eq(chatDispatchIdempotency.runId, input.expectedChildRunId),
							),
						),
				),
				notExists(
					db
						.select({ id: runtimeSubmissions.id })
						.from(runtimeSubmissions)
						.where(
							and(
								eq(runtimeSubmissions.organizationId, input.organizationId),
								eq(runtimeSubmissions.runId, input.expectedChildRunId),
							),
						),
				),

				approvedHomeApprovalHistoryGuard(db, input, input.now),
				exists(currentWork),
				exists(approvedReceipt),
				notExists(
					db
						.select({ id: runtimeSubmissions.id })
						.from(runtimeSubmissions)
						.where(
							and(
								eq(runtimeSubmissions.organizationId, input.organizationId),
								eq(runtimeSubmissions.runId, input.runId),
								sql`${runtimeSubmissions.abortRequestedAt} is not null`,
							),
						),
				),
			),
		)
		.returning(kernelRunStoredColumns(db));
	return run ?? null;
}
