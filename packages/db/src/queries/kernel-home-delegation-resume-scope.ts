import { and, eq, exists, notExists, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { kernelRuntimeEvents as d1KernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { workItems as d1WorkItems } from "../schema/work-items";
import { runtimeSubmissions as d1RuntimeSubmissions } from "../schema/runtime-submissions";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import { pgTextArray } from "../core-store/pg-sql";
import { type StoreDb, postgres } from "./kernel-run-json";
import {
	type ApprovedHomeDelegationApprovalEventSet,
	type ClaimApprovedHomeDelegationResumeParams,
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

export function approvedHomeResumeScope(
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

export function approvedHomeResumeAuthority(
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
