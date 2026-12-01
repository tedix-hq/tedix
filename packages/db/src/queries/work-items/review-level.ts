import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { ProjectReviewRuleSchema } from "@tedix/api-contract/schemas/work-attention";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-items";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { projects as d1Projects } from "../../schema/projects";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
	type WorkItem,
	workAttempts as d1WorkAttempts,
	workEvidence as d1WorkEvidence,
} from "../../schema/work-items";

/** Hand-ins in a row without passing self-verification before a check is pulled in. */
export const SELF_VERIFICATION_ROUNDS = 3;

export type HandInReview = {
	policy: WorkItemReviewPolicy;
	/** One line that says why, shown on the item when it escalates. */
	reason: string;
	/** Whether the maker attached evidence to this Attempt. */
	evidence: boolean;
	/** Earlier and current hand-ins that did not pass self-verification. */
	unverifiedRounds: number;
};

/**
 * Choose the review level when Work is handed in, from the result rather than
 * the value set at acceptance: what it touched (risk, destructive), its area's
 * rule, and the evidence the maker attached. A person's approval requirement
 * stays. Escalation is the exception, and its reason is one line.
 */
export async function chooseHandInReview(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt: WorkAttempt;
		outcome: WorkAttemptOutcome;
		/** The maker's own second judgement: a level raised at settle. */
		requested?: WorkItemReviewPolicy;
		laneResult?: JsonValue;
	},
): Promise<HandInReview> {
	const { item, attempt } = params;
	const evidenceRows = coreTable(db, d1WorkEvidence);
	const attempts = coreTable(db, d1WorkAttempts);
	const projectRows = coreTable(db, d1Projects);
	const [evidence, prior, area] = await Promise.all([
		db
			.select({ id: evidenceRows.id })
			.from(evidenceRows)
			.where(
				and(
					eq(evidenceRows.orgId, item.orgId),
					eq(evidenceRows.workItemId, item.id),
					eq(evidenceRows.attemptId, attempt.id),
					inArray(evidenceRows.disposition, ["pending", "accepted"]),
				),
			)
			.limit(1),
		db
			.select({ count: sql<number>`count(*)`.as("unverified_rounds") })
			.from(attempts)
			.where(
				and(
					eq(attempts.orgId, item.orgId),
					eq(attempts.workItemId, item.id),
					ne(attempts.id, attempt.id),
					or(
						eq(attempts.outcome, "landed_unverified"),
						and(
							inArray(attempts.outcome, ["failed", "rejected"]),
							sql`${jsonRead(db, attempts.metadata, ["failureCategory"])} = 'acceptance_failed'`,
						),
					),
				),
			),
		item.projectId
			? db
					.select({ name: projectRows.name, metadata: projectRows.metadata })
					.from(projectRows)
					.where(
						and(
							eq(projectRows.orgId, item.orgId),
							eq(projectRows.id, item.projectId),
						),
					)
					.limit(1)
			: Promise.resolve([]),
	]);
	const verified = params.outcome === "succeeded" && evidence.length > 0;
	const unverifiedRounds = Number(prior[0]?.count ?? 0) + (verified ? 0 : 1);
	const project = area[0];
	const rule = ProjectReviewRuleSchema.safeParse(project?.metadata?.reviewRule);
	const lane = params.laneResult;
	return decideHandInReview({
		item,
		requested: params.requested,
		landedUnverified: params.outcome === "landed_unverified",
		unverified:
			lane && typeof lane === "object" && !Array.isArray(lane)
				? lane.unverified
				: undefined,
		verified,
		unverifiedRounds,
		area:
			rule.success && rule.data.alwaysCheck && project
				? { name: project.name, reason: rule.data.reason }
				: undefined,
	});
}

function decideHandInReview(input: {
	item: Pick<WorkItem, "riskLevel" | "reviewPolicy" | "metadata">;
	requested?: WorkItemReviewPolicy;
	/** The maker landed the result but could not confirm it works. */
	landedUnverified?: boolean;
	unverified?: unknown;
	verified: boolean;
	unverifiedRounds: number;
	area?: { name: string; reason?: string };
}): HandInReview {
	const { item, verified, unverifiedRounds, area } = input;
	const result = (policy: WorkItemReviewPolicy, reason: string) => ({
		policy,
		reason,
		evidence: verified,
		unverifiedRounds,
	});
	if (item.riskLevel === "critical")
		return result("approval", "Critical-risk Work needs a person's approval.");
	if (item.metadata?.destructive === true)
		return result(
			"approval",
			"Work that deletes or overwrites needs a person's approval.",
		);
	if (item.reviewPolicy === "approval")
		return result("approval", "A person asked to approve this Work.");
	if (input.requested === "approval")
		return result("approval", "The maker asked for a person's approval.");
	if (area)
		return result(
			"check",
			`${area.name} always gets an independent check${area.reason ? `: ${area.reason}` : "."}`,
		);
	if (unverifiedRounds >= SELF_VERIFICATION_ROUNDS)
		return result(
			"check",
			`Handed in ${unverifiedRounds} times without passing its own verification.`,
		);
	if (input.requested === "check" || input.requested === "review")
		return result("check", "The maker asked for an independent check.");
	if (input.landedUnverified) {
		const what =
			typeof input.unverified === "string"
				? input.unverified.replace(/\s+/g, " ").trim().slice(0, 160)
				: "";
		return result(
			"check",
			`Landed without the maker confirming the result${what ? `: ${what}` : "."}`,
		);
	}
	if (!verified && item.riskLevel === "high")
		return result(
			"check",
			"High-risk Work was handed in without evidence of the result.",
		);
	return result(
		"none",
		verified
			? "The maker attached evidence of the result; no area rule asks for more."
			: "No area rule or repeated failure asks for a check.",
	);
}
