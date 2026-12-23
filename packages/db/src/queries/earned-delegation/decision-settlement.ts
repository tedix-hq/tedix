import { and, eq, gt } from "drizzle-orm";
import type { DbClient } from "../../client";
import { promotionDecisions } from "../../schema/earned-delegation-promotions";
import { EarnedDelegationError, hashSnapshot } from "./authority-policy";
import { applyApprovedPromotionDecision } from "./decision-application";
import {
	buildSettlementRevisionFence,
	revalidatePromotionDecision,
} from "./decision-settlement-policy";

export async function decidePromotionProposal(
	db: DbClient,
	input: {
		organizationId: string;
		decisionId: string;
		approved: boolean;
		decidedByType: "user" | "api_key" | "certification_service";
		decidedById: string;
		reason?: string | null;
		now: string;
	},
	testHooks?: { beforeApplicationBatch?: () => void | Promise<void> },
) {
	const decisions = await db
		.select()
		.from(promotionDecisions)
		.where(
			and(
				eq(promotionDecisions.id, input.decisionId),
				eq(promotionDecisions.organizationId, input.organizationId),
			),
		)
		.limit(1);
	const decision = decisions[0];
	if (!decision)
		throw new EarnedDelegationError(
			"not_found",
			"Promotion decision not found",
		);
	if (decision.status === "applied" && input.approved) return decision;
	const resumingReservation =
		input.approved &&
		decision.status === "approved" &&
		decision.decidedByType === input.decidedByType &&
		decision.decidedById === input.decidedById;
	const cancelApprovedReservation = async (reason: string) => {
		await db
			.update(promotionDecisions)
			.set({ status: "cancelled", reason, updatedAt: input.now })
			.where(
				and(
					eq(promotionDecisions.id, decision.id),
					eq(promotionDecisions.status, "approved"),
					eq(promotionDecisions.decidedByType, input.decidedByType),
					eq(promotionDecisions.decidedById, input.decidedById),
				),
			);
	};
	if (decision.status !== "proposed" && !resumingReservation)
		throw new EarnedDelegationError(
			"conflict",
			`Decision is already ${decision.status}`,
		);
	if (decision.proposalExpiresAt <= input.now) {
		if (resumingReservation)
			await cancelApprovedReservation(
				"Approved reservation expired before authority application",
			);
		throw new EarnedDelegationError(
			"expired",
			"Promotion proposal has expired",
		);
	}
	if (
		decision.proposedByType === input.decidedByType &&
		decision.proposedById === input.decidedById
	) {
		throw new EarnedDelegationError(
			"untrusted_authority",
			"The proposal author cannot dispose its own decision",
		);
	}
	if (!input.approved) {
		const rejected = await db
			.update(promotionDecisions)
			.set({
				status: "rejected",
				decidedByType: input.decidedByType,
				decidedById: input.decidedById,
				reason: input.reason ?? decision.reason,
				decidedAt: input.now,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(promotionDecisions.id, decision.id),
					eq(promotionDecisions.status, "proposed"),
					gt(promotionDecisions.proposalExpiresAt, input.now),
				),
			)
			.returning();
		if (!rejected[0])
			throw new EarnedDelegationError(
				"conflict",
				"Decision was settled concurrently",
			);
		return rejected[0];
	}

	const { activity, readiness, evidenceRevision } =
		await revalidatePromotionDecision(db, decision, input).catch(
			async (error: unknown) => {
				if (resumingReservation && error instanceof EarnedDelegationError) {
					await cancelApprovedReservation(
						`Approved reservation failed revalidation: ${error.message}`,
					);
				}
				throw error;
			},
		);
	const settlementRevisionFence = buildSettlementRevisionFence(
		db,
		decision,
		activity,
		evidenceRevision,
	);
	const evidenceSnapshot = {
		...decision.evidenceSnapshot,
		appliedReadiness: readiness,
		appliedEvidenceRevision: evidenceRevision,
		appliedAt: input.now,
	};
	const evidenceSnapshotHash = await hashSnapshot(evidenceSnapshot);

	if (!resumingReservation) {
		const latch = await db
			.update(promotionDecisions)
			.set({
				status: "approved",
				decidedByType: input.decidedByType,
				decidedById: input.decidedById,
				reason: input.reason ?? decision.reason,
				decidedAt: input.now,
				updatedAt: input.now,
				evidenceSnapshot,
			})
			.where(
				and(
					eq(promotionDecisions.id, decision.id),
					eq(promotionDecisions.status, "proposed"),
					gt(promotionDecisions.proposalExpiresAt, input.now),
				),
			)
			.returning({ id: promotionDecisions.id });
		if (!latch[0])
			throw new EarnedDelegationError(
				"conflict",
				"Decision was settled concurrently",
			);
	}

	let applied: typeof promotionDecisions.$inferSelect | undefined;
	const cancelReservation = async () => {
		await cancelApprovedReservation(
			"Application revision fence failed; no authority was changed",
		);
	};
	try {
		await testHooks?.beforeApplicationBatch?.();
		applied = await applyApprovedPromotionDecision(
			db,
			decision,
			input,
			activity,
			settlementRevisionFence,
			evidenceSnapshot,
			evidenceSnapshotHash,
		);
	} catch (error) {
		await cancelReservation();
		throw error;
	}

	if (applied) return applied;
	await cancelReservation();
	throw new EarnedDelegationError(
		"conflict",
		"Authority state changed after proposal; decision was not applied",
	);
}
