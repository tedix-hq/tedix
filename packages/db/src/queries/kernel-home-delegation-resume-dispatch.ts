import { and, eq, exists, inArray, isNull, notExists, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { kernelRuntimeEvents as d1KernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { workItems as d1WorkItems } from "../schema/work-items";
import { runtimeSubmissions as d1RuntimeSubmissions } from "../schema/runtime-submissions";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { jsonRead, jsonType, pgTextArray } from "../core-store/dialect";
import {
	type StoreDb,
	postgres,
	jsonLiteral,
	jsonSetPaths,
	kernelRunStoredColumns,
	runTargetTediId,
	canonicalIsoInstant,
	instantSeconds,
} from "./kernel-run-json";
import { type KernelRuntimeRun } from "./kernel-runtime-runs";
import {
	type ApprovedHomeDelegationApprovalEventSet,
	type ClaimApprovedHomeDelegationResumeParams,
	approvedHomeApprovalHistoryGuard,
	validApprovalEventSet,
} from "./kernel-home-delegation-resume-claim";

export type ApprovedHomeDelegationResumeScope = Pick<
	ClaimApprovedHomeDelegationResumeParams,
	| "organizationId"
	| "runId"
	| "conversationId"
	| "claimId"
	| "approvalEventId"
	| "approvalResolvedAt"
	| "approvalEventSet"
	| "workItemId"
	| "workItemVersion"
	| "admissionSpecRevision"
	| "scopeDigest"
	| "targetTediId"
	| "expectedChildRunId"
>;

export function parseApprovedHomeDelegationResumeScope(input: {
	organizationId: string;
	runId: string;
	conversationId: string;
	metadata: Record<string, JsonValue> | null;
}): ApprovedHomeDelegationResumeScope | null {
	const value = input.metadata?.homeDelegationResume;
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.version !== 1
	)
		return null;
	const keys = [
		"claimId",
		"approvalEventId",
		"approvalResolvedAt",
		"workItemId",
		"admissionSpecRevision",
		"scopeDigest",
		"targetTediId",
		"expectedChildRunId",
	] as const;
	for (const key of keys)
		if (typeof value[key] !== "string" || !value[key].trim()) return null;
	if (
		typeof value.workItemVersion !== "number" ||
		!Number.isSafeInteger(value.workItemVersion) ||
		value.workItemVersion < 1 ||
		(value.approvalEventSet !== undefined &&
			!validApprovalEventSet(value.approvalEventSet))
	)
		return null;
	return {
		organizationId: input.organizationId,
		runId: input.runId,
		conversationId: input.conversationId,
		claimId: value.claimId as string,
		approvalEventId: value.approvalEventId as string,
		approvalResolvedAt: value.approvalResolvedAt as string,
		workItemId: value.workItemId as string,
		admissionSpecRevision: value.admissionSpecRevision as string,
		scopeDigest: value.scopeDigest as string,
		targetTediId: value.targetTediId as string,
		expectedChildRunId: value.expectedChildRunId as string,
		workItemVersion: value.workItemVersion,
		...(value.approvalEventSet
			? {
					approvalEventSet:
						value.approvalEventSet as unknown as ApprovedHomeDelegationApprovalEventSet,
				}
			: {}),
	};
}

function approvedHomeResumeScope(
	db: StoreDb,
	input: ApprovedHomeDelegationResumeScope,
) {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return and(
		eq(kernelRuntimeRuns.id, input.runId),
		eq(kernelRuntimeRuns.organizationId, input.organizationId),
		eq(kernelRuntimeRuns.conversationId, input.conversationId),
		sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "version"], "number")} = 1`,
		postgres(db)
			? sql`(${kernelRuntimeRuns.metadata} #>> ${pgTextArray(["homeDelegationResume", "approvalEventSet"])}::text[]) IS NOT DISTINCT FROM (${JSON.stringify({ proof: input.approvalEventSet ?? null })}::text::jsonb #>> '{proof}')`
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResume.approvalEventSet') is json_extract(${JSON.stringify({ proof: input.approvalEventSet ?? null })}, '$.proof')`,
		...(
			[
				"claimId",
				"approvalEventId",
				"approvalResolvedAt",
				"workItemId",
				"workItemVersion",
				"admissionSpecRevision",
				"scopeDigest",
				"targetTediId",
				"expectedChildRunId",
			] as const
		).map(
			(key) =>
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", key], key === "workItemVersion" ? "number" : "text")} = ${input[key]}`,
		),
	);
}

function approvedHomeResumeAuthority(
	db: DbQueryClient,
	input: ApprovedHomeDelegationResumeScope,
) {
	const workItems = coreTable(db, d1WorkItems);
	const runtimeSubmissions = coreTable(db, d1RuntimeSubmissions);
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	return and(
		exists(
			db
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
				),
		),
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
		exists(
			db
				.select({ id: kernelRuntimeEvents.id })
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
					),
				),
		),
	);
}

export interface BeginApprovedHomeDelegationResumeDispatchParams extends ApprovedHomeDelegationResumeScope {
	targetTediId: string;
	expectedChildRunId: string;
	now: string;
}

/** Reserve the sole send before any enqueue; unknown delivery never reopens this phase. */
export async function beginApprovedHomeDelegationResumeDispatch(
	db: DbQueryClient,
	input: BeginApprovedHomeDelegationResumeDispatchParams,
): Promise<boolean> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			updatedAt: input.now,
			metadata: jsonSetPaths(db, kernelRuntimeRuns.metadata, [
				[["homeDelegationResume", "phase"], jsonLiteral(db, "dispatching")],
				[
					["homeDelegationResume", "expectedChildRunId"],
					jsonLiteral(db, input.expectedChildRunId),
				],
				[
					["homeDelegationResume", "targetTediId"],
					jsonLiteral(db, input.targetTediId),
				],
				[
					["homeDelegationResume", "dispatchStartedAt"],
					jsonLiteral(db, input.now),
				],
			]),
		})
		.where(
			and(
				approvedHomeResumeScope(db, input),
				approvedHomeResumeAuthority(db, input),
				approvedHomeApprovalHistoryGuard(db, input, input.now),
				eq(kernelRuntimeRuns.status, "requires_approval"),
				isNull(kernelRuntimeRuns.childRunId),
				isNull(kernelRuntimeRuns.delegatedTediId),
				isNull(kernelRuntimeRuns.childConversationId),
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "phase"])} = 'claimed'`,
				sql`${runTargetTediId(db)} = ${input.targetTediId}`,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length === 1;
}

export interface RecordApprovedHomeDelegationResumeDispatchParams extends ApprovedHomeDelegationResumeScope {
	expectedChildRunId: string;
	observedChildRunId?: string | null;
	childConversationId?: string | null;
	outcome: "acknowledged" | "failed" | "unknown";
	error?: string;
	now: string;
}

/** Retain the real enqueue outcome even when cancellation has won the parent. */
export async function recordApprovedHomeDelegationResumeDispatch(
	db: DbQueryClient,
	input: RecordApprovedHomeDelegationResumeDispatchParams,
): Promise<{
	run: KernelRuntimeRun | null;
	livePersisted: boolean;
	observationPersisted: boolean;
}> {
	const matchesChild = input.observedChildRunId === input.expectedChildRunId;
	const outcome =
		(input.observedChildRunId && !matchesChild) ||
		(input.outcome === "acknowledged" && !matchesChild)
			? "unknown"
			: input.outcome;
	const observationId = crypto.randomUUID();
	const observation = {
		id: observationId,
		outcome,
		observedChildRunId: input.observedChildRunId ?? null,
		childConversationId: input.childConversationId ?? null,
		error: input.error?.slice(0, 1000) ?? null,
		observedAt: input.now,
	};
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const observed = db
		.update(kernelRuntimeRuns)
		.set({
			metadata: jsonSetPaths(db, kernelRuntimeRuns.metadata, [
				[["homeDelegationResume", "phase"], jsonLiteral(db, "observed")],
				[["homeDelegationResume", "observation"], jsonLiteral(db, observation)],
			]),
		})
		.where(
			and(
				approvedHomeResumeScope(db, input),
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "phase"])} = 'dispatching'`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "expectedChildRunId"])} = ${input.expectedChildRunId}`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "observation"])} is null`,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	const lateObserved = db
		.update(kernelRuntimeRuns)
		.set({
			metadata: jsonSetPaths(db, kernelRuntimeRuns.metadata, [
				[
					["homeDelegationResume", "lateObservation"],
					jsonLiteral(db, observation),
				],
			]),
		})
		.where(
			and(
				approvedHomeResumeScope(db, input),
				sql`${outcome} = 'acknowledged'`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "phase"])} = 'observed'`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "observation", "outcome"])} = 'unknown'`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "lateObservation"])} is null`,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });

	const dispatchStartedAt = jsonRead(db, kernelRuntimeRuns.metadata, [
		"homeDelegationResume",
		"dispatchStartedAt",
	]);
	const physical = db
		.update(kernelRuntimeRuns)
		.set({
			status: outcome === "acknowledged" ? "queued" : "failed",
			...(outcome === "acknowledged"
				? {
						startedAt: dispatchStartedAt,
						childRunId: input.observedChildRunId!,
						childConversationId: input.childConversationId ?? null,
						delegatedTediId: jsonRead(db, kernelRuntimeRuns.metadata, [
							"homeDelegationResume",
							"targetTediId",
						]),
					}
				: {}),
			...(outcome === "failed" ? { completedAt: input.now } : {}),
			updatedAt: input.now,
		})
		.where(
			and(
				approvedHomeResumeScope(db, input),
				approvedHomeResumeAuthority(db, input),
				inArray(kernelRuntimeRuns.status, [
					"requires_approval",
					"queued",
					"running",
				]),
				sql`${outcome} <> 'unknown'`,
				outcome === "acknowledged"
					? and(
							sql`${jsonType(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "dispatchStartedAt"])} = 'string'`,
							canonicalIsoInstant(db, dispatchStartedAt),
							sql`${instantSeconds(db, dispatchStartedAt)} <= ${instantSeconds(db, sql`${input.now}`)}`,
							sql`${instantSeconds(db, dispatchStartedAt)} >= ${instantSeconds(db, jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "claimedAt"]))}`,
							sql`${instantSeconds(db, dispatchStartedAt)} >= ${instantSeconds(db, jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "approvalResolvedAt"]))}`,
						)
					: undefined,
				sql`(${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "observation", "id"])} = ${observationId} or ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "lateObservation", "id"])} = ${observationId})`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume", "expectedChildRunId"])} = ${input.expectedChildRunId}`,
				isNull(kernelRuntimeRuns.childRunId),
				isNull(kernelRuntimeRuns.delegatedTediId),
				isNull(kernelRuntimeRuns.childConversationId),
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	const canonical = db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(approvedHomeResumeScope(db, input))
		.limit(1);
	const [saved, lateSaved, live, runs] = await db.batch([
		observed,
		lateObserved,
		physical,
		canonical,
	]);
	return {
		run: runs[0] ?? null,
		livePersisted: live.length === 1,
		observationPersisted: saved.length === 1 || lateSaved.length === 1,
	};
}

export interface RecordApprovedHomeDelegationResumeStopOutcomeParams extends ApprovedHomeDelegationResumeScope {
	stopAttemptId: string;
	outcome: "attempted" | "succeeded" | "failed" | "unknown";
	error?: string;
	now: string;
}

/** Reserve one stop for the acknowledged child, then retain its result without reviving its parent. */
export async function recordApprovedHomeDelegationResumeStopOutcome(
	db: DbQueryClient,
	input: RecordApprovedHomeDelegationResumeStopOutcomeParams,
): Promise<boolean> {
	if (!input.stopAttemptId.trim()) return false;
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const runtimeSubmissions = coreTable(db, d1RuntimeSubmissions);
	const read = (path: readonly string[]) =>
		jsonRead(db, kernelRuntimeRuns.metadata, path);
	const acknowledgement = sql`((${read(["homeDelegationResume", "observation", "outcome"])} = 'acknowledged' and ${read(["homeDelegationResume", "observation", "observedChildRunId"])} = ${input.expectedChildRunId}) or (${read(["homeDelegationResume", "observation", "outcome"])} = 'unknown' and ${read(["homeDelegationResume", "lateObservation", "outcome"])} = 'acknowledged' and ${read(["homeDelegationResume", "lateObservation", "observedChildRunId"])} = ${input.expectedChildRunId}))`;
	const attempt = input.outcome === "attempted";
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: attempt
				? jsonSetPaths(db, kernelRuntimeRuns.metadata, [
						[
							["homeDelegationResume", "stopObservation"],
							jsonLiteral(db, {
								attemptId: input.stopAttemptId,
								outcome: "attempted",
								attemptedAt: input.now,
							}),
						],
					])
				: jsonSetPaths(db, kernelRuntimeRuns.metadata, [
						[
							["homeDelegationResume", "stopObservation", "completion"],
							jsonLiteral(db, {
								outcome: input.outcome,
								completedAt: input.now,
								error: input.error?.slice(0, 1000) ?? null,
							}),
						],
					]),
		})
		.where(
			and(
				approvedHomeResumeScope(db, input),
				acknowledgement,
				sql`${read(["homeDelegationResume", "phase"])} = 'observed'`,
				attempt
					? and(
							sql`${read(["homeDelegationResume", "stopObservation"])} is null`,
							sql`(${kernelRuntimeRuns.status} = 'canceled' or ${exists(
								db
									.select({ id: runtimeSubmissions.id })
									.from(runtimeSubmissions)
									.where(
										and(
											eq(
												runtimeSubmissions.organizationId,
												input.organizationId,
											),
											eq(runtimeSubmissions.runId, input.runId),
											sql`${runtimeSubmissions.abortRequestedAt} is not null`,
										),
									),
							)})`,
						)
					: and(
							sql`${read(["homeDelegationResume", "stopObservation", "attemptId"])} = ${input.stopAttemptId}`,
							sql`${read(["homeDelegationResume", "stopObservation", "completion"])} is null`,
						),
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length === 1;
}
