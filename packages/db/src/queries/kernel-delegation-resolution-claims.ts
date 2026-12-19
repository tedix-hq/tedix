import { and, eq, exists, isNull, notExists, type SQL, sql } from "drizzle-orm";
import { kernelRuntimeEvents as d1KernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { runtimeSubmissions as d1RuntimeSubmissions } from "../schema/runtime-submissions";
import { QueryBuilder } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import {
	type StoreDb,
	emptyJsonDocument,
	jsonLiteral,
	jsonStringValue,
	jsonSetPaths,
} from "./kernel-run-json";
import { type KernelRuntimeRun } from "./kernel-runtime-runs";

/**
 * A cut-off resolver's `resolving` claim the next decision may take over.
 * `claimId` is compared and swapped, so two takers cannot both win.
 */
export interface StaleDelegationResolutionTakeover {
	claimId: string;
	/** The claim must have been taken at or before this instant. */
	staleBefore: string;
	/**
	 * The decision the cut-off resolver already recorded. Present: the receipt
	 * must exist and the new claim finishes that decision. Absent: no receipt
	 * may exist, because a recorded decision is never decided twice.
	 */
	recorded?: {
		approvalEventId: string;
		approvalResolvedAt: string;
		status: "approved" | "rejected";
	};
}

/**
 * Guard for taking over a stale claim. A resolver records its receipt before
 * it starts any Work or dispatch, so "no receipt" also means "no effect".
 */
export function staleDelegationResolutionTakeoverGuard(
	takeover: StaleDelegationResolutionTakeover,
	db?: StoreDb,
) {
	const kernelRuntimeRuns = db
		? coreTable(db, d1KernelRuntimeRuns)
		: d1KernelRuntimeRuns;
	const kernelRuntimeEvents = db
		? coreTable(db, d1KernelRuntimeEvents)
		: d1KernelRuntimeEvents;
	const claimPath = (key: string) =>
		["homeDelegationResolutionClaim", key] as const;
	const claim = {
		phase: db
			? jsonRead(db, kernelRuntimeRuns.metadata, claimPath("phase"))
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResolutionClaim.phase')`,
		claimId: db
			? jsonRead(db, kernelRuntimeRuns.metadata, claimPath("claimId"))
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResolutionClaim.claimId')`,
		claimedAt: db
			? jsonRead(db, kernelRuntimeRuns.metadata, claimPath("claimedAt"))
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResolutionClaim.claimedAt')`,
		approvalEventId: db
			? jsonRead(db, kernelRuntimeRuns.metadata, claimPath("approvalEventId"))
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResolutionClaim.approvalEventId')`,
		approvalResolvedAt: db
			? jsonRead(
					db,
					kernelRuntimeRuns.metadata,
					claimPath("approvalResolvedAt"),
				)
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResolutionClaim.approvalResolvedAt')`,
	};
	const receipt = (extra: SQL) =>
		(db
			? db.select({ id: kernelRuntimeEvents.id })
			: new QueryBuilder().select({ id: kernelRuntimeEvents.id })
		)
			.from(kernelRuntimeEvents)
			.where(
				and(
					eq(
						kernelRuntimeEvents.organizationId,
						kernelRuntimeRuns.organizationId,
					),
					eq(kernelRuntimeEvents.runId, kernelRuntimeRuns.id),
					eq(kernelRuntimeEvents.kind, "approval.resolved"),
					extra,
				),
			);
	const base = and(
		db
			? sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`
			: sql`json_extract(${kernelRuntimeRuns.metadata}, '$.homeDelegationResume') is null`,
		eq(kernelRuntimeRuns.status, "requires_approval"),
		sql`${claim.phase} = 'resolving'`,
		sql`${claim.claimId} = ${takeover.claimId}`,
		sql`${claim.claimedAt} <= ${takeover.staleBefore}`,
	)!;
	const recorded = takeover.recorded;
	if (!recorded)
		return and(
			base,
			notExists(
				receipt(
					sql`(${kernelRuntimeEvents.id} = ${claim.approvalEventId} or ${kernelRuntimeEvents.createdAt} >= ${claim.claimedAt})`,
				),
			),
		)!;
	const payloadStatus = db
		? jsonRead(db, kernelRuntimeEvents.payload, ["status"])
		: sql`json_extract(${kernelRuntimeEvents.payload}, '$.status')`;
	return and(
		base,
		sql`${claim.approvalEventId} = ${recorded.approvalEventId}`,
		sql`${claim.approvalResolvedAt} = ${recorded.approvalResolvedAt}`,
		exists(
			receipt(
				and(
					eq(
						kernelRuntimeEvents.conversationId,
						kernelRuntimeRuns.conversationId,
					),
					eq(kernelRuntimeEvents.id, recorded.approvalEventId),
					eq(kernelRuntimeEvents.createdAt, recorded.approvalResolvedAt),
					sql`${payloadStatus} = ${recorded.status}`,
				)!,
			),
		),
	)!;
}

/**
 * Single-statement compare-and-set on a run's `updatedAt`: advances it only
 * when the row still has the status and `updatedAt` the caller read. Two
 * resolvers that read the same row cannot both win, which is what makes a
 * read-then-decide approval latch atomic. Home delegation also retains a
 * durable owner marker so a fresh reread cannot overtake an in-flight resolver.
 */
export async function compareAndTouchKernelRuntimeRun(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		status: KernelRuntimeRun["status"];
		expectedUpdatedAt: string;
		updatedAt: string;
		requireNoDelegationResumeClaim?: boolean;
		delegationResolutionClaimId?: string;
		delegationApprovalEventId?: string;
		delegationWorkItemId?: string;
		delegationScopeDigest?: string;
		/** The recorded decision time when finishing a decision a cut-off resolver recorded. */
		delegationApprovalResolvedAt?: string;
		/** Take over a cut-off resolver's claim instead of requiring none. */
		staleDelegationResolutionClaim?: StaleDelegationResolutionTakeover;
	},
): Promise<boolean> {
	if (
		input.requireNoDelegationResumeClaim &&
		(!input.delegationResolutionClaimId?.trim() ||
			!input.delegationApprovalEventId?.trim())
	)
		return false;
	const takeover = input.staleDelegationResolutionClaim;
	if (takeover && (!input.requireNoDelegationResumeClaim || !takeover.claimId))
		return false;
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			updatedAt: input.updatedAt,
			...(input.requireNoDelegationResumeClaim
				? {
						metadata: jsonSetPaths(
							db,
							sql`coalesce(${kernelRuntimeRuns.metadata}, ${emptyJsonDocument(db)})`,
							[
								[
									["homeDelegationResolutionClaim"],
									jsonLiteral(db, {
										version: 1,
										phase: "resolving",
										claimId: input.delegationResolutionClaimId,
										claimedAt: input.updatedAt,
										approvalEventId: input.delegationApprovalEventId,
										approvalResolvedAt:
											input.delegationApprovalResolvedAt ?? input.updatedAt,
										organizationId: input.organizationId,
										runId: input.id,
										workItemId: input.delegationWorkItemId ?? null,
										scopeDigest: input.delegationScopeDigest ?? null,
										...(takeover ? { takeoverOf: takeover.claimId } : {}),
									}),
								],
								[
									["homeDelegationResolutionClaim", "conversationId"],
									jsonStringValue(db, kernelRuntimeRuns.conversationId),
								],
							],
						),
					}
				: {}),
		})
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.status, input.status),
				eq(kernelRuntimeRuns.updatedAt, input.expectedUpdatedAt),
				input.requireNoDelegationResumeClaim
					? takeover
						? staleDelegationResolutionTakeoverGuard(takeover, db)
						: and(
								sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`,
								sql`(${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim"])} is null or (${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "phase"])} = 'admission_failed' and ${homeDelegationResolutionReceiptExists(db)}))`,
							)
					: undefined,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length > 0;
}

export function homeDelegationResolutionReceiptExists(db: DbQueryClient) {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	return and(
		sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "version"], "number")} = 1`,
		sql`length(${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "claimId"])}) > 0`,
		sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "organizationId"])} = ${kernelRuntimeRuns.organizationId}`,
		sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "runId"])} = ${kernelRuntimeRuns.id}`,
		sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "conversationId"])} = ${kernelRuntimeRuns.conversationId}`,
		exists(
			db
				.select({ id: kernelRuntimeEvents.id })
				.from(kernelRuntimeEvents)
				.where(
					and(
						eq(
							kernelRuntimeEvents.organizationId,
							kernelRuntimeRuns.organizationId,
						),
						eq(kernelRuntimeEvents.runId, kernelRuntimeRuns.id),
						eq(
							kernelRuntimeEvents.conversationId,
							kernelRuntimeRuns.conversationId,
						),
						eq(kernelRuntimeEvents.kind, "approval.resolved"),
						sql`${kernelRuntimeEvents.id} = ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "approvalEventId"])}`,
						sql`${kernelRuntimeEvents.createdAt} = ${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "approvalResolvedAt"])}`,
						sql`${jsonRead(db, kernelRuntimeEvents.payload, ["status"])} = 'approved'`,
					),
				),
		),
	);
}

/** Only a caller that proved admission failed before provider entry may retire its own fence. */
export async function markHomeDelegationResolutionAdmissionFailed(
	db: DbQueryClient,
	input: {
		organizationId: string;
		runId: string;
		expectedClaimId: string;
		now: string;
	},
): Promise<boolean> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const runtimeSubmissions = coreTable(db, d1RuntimeSubmissions);
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: jsonSetPaths(db, kernelRuntimeRuns.metadata, [
				[
					["homeDelegationResolutionClaim", "phase"],
					jsonLiteral(db, "admission_failed"),
				],
				[
					["homeDelegationResolutionClaim", "admissionFailedAt"],
					jsonLiteral(db, input.now),
				],
			]),
		})
		.where(
			and(
				homeDelegationResolutionReceiptExists(db),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.id, input.runId),
				eq(kernelRuntimeRuns.status, "requires_approval"),
				isNull(kernelRuntimeRuns.childRunId),
				isNull(kernelRuntimeRuns.delegatedTediId),
				isNull(kernelRuntimeRuns.childConversationId),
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
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "claimId"])} = ${input.expectedClaimId}`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "phase"])} = 'resolving'`,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length === 1;
}
