import { and, eq, exists, isNull, notExists, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { jsonLiteral, jsonSetPaths } from "./kernel-run-json";
import { type KernelRuntimeRun } from "./kernel-runtime-runs";
import { jsonRead } from "../core-store/pg-sql";
import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "../schema-pg/tables/kernel";
import { runtimeSubmissions } from "../schema-pg/tables/tedis";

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
 * Guard for taking over a stale claim. Admission can already exist for the
 * bound child, but provider dispatch requires a receipt.
 */
export function staleDelegationResolutionTakeoverGuard(
	db: DbQueryClient,
	takeover: StaleDelegationResolutionTakeover,
) {
	const claimField = (key: string) =>
		jsonRead(kernelRuntimeRuns.metadata, [
			"homeDelegationResolutionClaim",
			key,
		]);
	const claim = {
		phase: claimField("phase"),
		claimId: claimField("claimId"),
		claimedAt: claimField("claimedAt"),
		approvalEventId: claimField("approvalEventId"),
		approvalResolvedAt: claimField("approvalResolvedAt"),
	};
	const receipt = (extra: SQL) =>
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
					eq(kernelRuntimeEvents.kind, "approval.resolved"),
					extra,
				),
			);
	const base = and(
		sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`,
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
	const payloadStatus = jsonRead(kernelRuntimeEvents.payload, ["status"]);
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
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			updatedAt: input.updatedAt,
			...(input.requireNoDelegationResumeClaim
				? {
						metadata: jsonSetPaths(
							sql`coalesce(${kernelRuntimeRuns.metadata}, '{}'::jsonb)`,
							[
								[
									["homeDelegationResolutionClaim"],
									jsonLiteral({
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
									sql`to_jsonb(${kernelRuntimeRuns.conversationId})`,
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
						? staleDelegationResolutionTakeoverGuard(db, takeover)
						: and(
								sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`,
								sql`(${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim"])} is null or (${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "phase"])} = 'admission_failed' and ${homeDelegationResolutionReceiptExists(db)}))`,
							)
					: undefined,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length > 0;
}

export function homeDelegationResolutionReceiptExists(db: DbQueryClient) {
	return and(
		sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "version"], "number")} = 1`,
		sql`length(${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "claimId"])}) > 0`,
		sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "organizationId"])} = ${kernelRuntimeRuns.organizationId}`,
		sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "runId"])} = ${kernelRuntimeRuns.id}`,
		sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "conversationId"])} = ${kernelRuntimeRuns.conversationId}`,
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
						sql`${kernelRuntimeEvents.id} = ${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "approvalEventId"])}`,
						sql`${kernelRuntimeEvents.createdAt} = ${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "approvalResolvedAt"])}`,
						sql`${jsonRead(kernelRuntimeEvents.payload, ["status"])} = 'approved'`,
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
	const recordedFailure = jsonSetPaths(kernelRuntimeRuns.metadata, [
		[
			["homeDelegationResolutionClaim", "phase"],
			jsonLiteral("admission_failed"),
		],
		[
			["homeDelegationResolutionClaim", "admissionFailedAt"],
			jsonLiteral(input.now),
		],
	]);
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			// A refused admission without a receipt can be decided again. Keep
			// the receipt-backed marker for existing recorded continuations.
			metadata: sql`case when ${homeDelegationResolutionReceiptExists(db)}
				then ${recordedFailure}
				else ${kernelRuntimeRuns.metadata} - 'homeDelegationResolutionClaim' end`,
		})
		.where(
			and(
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
				sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResume"])} is null`,
				sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "claimId"])} = ${input.expectedClaimId}`,
				sql`${jsonRead(kernelRuntimeRuns.metadata, ["homeDelegationResolutionClaim", "phase"])} = 'resolving'`,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length === 1;
}
