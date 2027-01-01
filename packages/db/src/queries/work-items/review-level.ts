import { jsonRead } from "../../core-store/pg-sql";
import {
	projects,
	workAttempts,
	workEvidence,
} from "../../schema-pg/tables/work";
import { tediRuntimeEvents } from "../../schema-pg/tables/tedis";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import {
	ProjectReviewRuleSchema,
	type ProjectReviewRule,
} from "@tedix/api-contract/schemas/work-attention";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import { normalizeWorkReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
} from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";

/** Why Work whose commits a runner published gets a Check, whatever its risk. */
const PUBLISHED_WITHOUT_REVIEW_REASON =
	"The runner published this change without a review, so a different agent checks it.";

export type HandInReview = {
	policy: WorkItemReviewPolicy;
	/** One line that says why, shown on the item when it escalates. */
	reason: string;
	/** Whether the maker attached evidence to this Attempt. */
	evidence: boolean;
	/** Earlier and current hand-ins that did not pass self-verification. */
	unverifiedRounds: number;
	appliedHighRiskWrite?: true;
	/** Only the unreviewed publication asks for this Check. */
	publishedOnly?: true;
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
		checks: RunnerChecks;
		/** The maker's own second judgement: a level raised at settle. */
		requested?: WorkItemReviewPolicy;
		laneResult?: JsonValue;
		/** A runner published it unreviewed, and no other Check covers that. */
		publishedUnchecked: boolean;
	},
): Promise<HandInReview> {
	const { item, attempt } = params;
	const evidenceRows = workEvidence;
	const attempts = workAttempts;
	const projectRows = projects;
	const [evidence, prior, area, riskyWrite] = await Promise.all([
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
							sql`${jsonRead(attempts.metadata, ["failureCategory"])} = 'acceptance_failed'`,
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
		// Tool events exist for instrumented tedi runs. Missing evidence
		// leaves the declared risk in force.
		item.workKind !== "coding" &&
		attempt.executorType === "tedi" &&
		attempt.runId
			? db
					.select({ id: tediRuntimeEvents.id })
					.from(tediRuntimeEvents)
					.where(
						and(
							eq(tediRuntimeEvents.organizationId, item.orgId),
							eq(tediRuntimeEvents.tediId, attempt.executorId),
							eq(tediRuntimeEvents.runId, attempt.runId),
							inArray(tediRuntimeEvents.kind, [
								"tool.completed",
								"tool.failed",
							]),
							sql`${jsonRead(tediRuntimeEvents.payload, ["appliedHighRiskWrite"], "json")} = 'true'::jsonb`,
						),
					)
					.limit(1)
			: [],
	]);
	const verified = params.outcome === "succeeded" && evidence.length > 0;
	const unverifiedRounds = Number(prior[0]?.count ?? 0) + (verified ? 0 : 1);
	const project = area[0];
	const rule = ProjectReviewRuleSchema.safeParse(project?.metadata?.reviewRule);
	const lane = params.laneResult;
	const review = decideHandInReview({
		item,
		checks: params.checks,
		requested: params.requested,
		landedUnverified: params.outcome === "landed_unverified",
		unverified:
			lane && typeof lane === "object" && !Array.isArray(lane)
				? lane.unverified
				: undefined,
		verified,
		unverifiedRounds,
		appliedHighRiskWrite: riskyWrite.length > 0 ? true : undefined,
		required: workCheckRequirement(
			item,
			params.checks,
			rule.success ? rule.data : undefined,
			project?.name,
		),
	});
	return params.publishedUnchecked && review.policy === "none"
		? {
				...review,
				policy: "check",
				reason: PUBLISHED_WITHOUT_REVIEW_REASON,
				publishedOnly: true,
			}
		: review;
}

/**
 * Why finished Work must wait for an independent check before it completes,
 * or undefined when it completes on landing and the production verification
 * pass looks at it afterwards. The organization's `checks.reviewRisks` and
 * `checks.reviewKinds` decide, a project's `reviewRule` can override the
 * risks or always ask for a check.
 */
export function workCheckRequirement(
	item: Pick<WorkItem, "riskLevel" | "workKind">,
	checks: Pick<RunnerChecks, "reviewRisks" | "reviewKinds">,
	rule?: ProjectReviewRule,
	projectName?: string,
): string | undefined {
	if (rule?.alwaysCheck)
		return `${projectName ?? "This area"} always gets an independent check${rule.reason ? `: ${rule.reason}` : "."}`;
	const risks = rule?.reviewRisks ?? checks.reviewRisks;
	if (risks.includes(item.riskLevel))
		return `${item.riskLevel[0]!.toUpperCase()}${item.riskLevel.slice(1)}-risk Work gets an independent check before it completes.`;
	if (checks.reviewKinds.includes(item.workKind))
		return `${item.workKind[0]!.toUpperCase()}${item.workKind.slice(1)} Work gets an independent check before it completes.`;
	return undefined;
}

function decideHandInReview(input: {
	item: Pick<WorkItem, "riskLevel" | "reviewPolicy" | "metadata">;
	checks: RunnerChecks;
	requested?: WorkItemReviewPolicy;
	/** The maker landed the result but could not confirm it works. */
	landedUnverified?: boolean;
	unverified?: unknown;
	verified: boolean;
	unverifiedRounds: number;
	appliedHighRiskWrite?: true;
	/** Why policy keeps this Work for a check before completion. */
	required?: string;
}): HandInReview {
	const { item, verified, unverifiedRounds } = input;
	const asked = normalizeWorkReviewPolicy(item.reviewPolicy);
	const requested = normalizeWorkReviewPolicy(input.requested);
	const result = (policy: WorkItemReviewPolicy, reason: string) => ({
		policy,
		reason,
		evidence: verified,
		unverifiedRounds,
		...(input.appliedHighRiskWrite
			? { appliedHighRiskWrite: true as const }
			: {}),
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
	if (requested === "approval")
		return result("approval", "The maker asked for a person's approval.");
	if (input.appliedHighRiskWrite)
		return result("check", "The run applied a high-risk write.");
	if (asked === "check")
		return result("check", "This Work asks for an independent check.");
	if (requested === "check")
		return result("check", "The maker asked for an independent check.");
	if (
		item.reviewPolicy === "none" &&
		item.metadata?.reviewSkippedByUser === true
	)
		return result(
			"none",
			"A person set this Work to complete without an independent check.",
		);
	if (!input.checks.required)
		return result(
			"none",
			"Organization policy does not require automatic checks.",
		);
	if (input.required) return result("check", input.required);
	// Everything else completes on landing. The production verification pass
	// looks at the live result later and files Fix Work for real failures.
	const later =
		input.checks.verification === "off"
			? ""
			: " The production verification pass checks the live result later.";
	if (input.landedUnverified) {
		const what =
			typeof input.unverified === "string"
				? input.unverified.replace(/\s+/g, " ").trim().slice(0, 160)
				: "";
		return result(
			"none",
			`Landed without the maker confirming the result${what ? ` (${what})` : ""}; completes on landing.${later}`,
		);
	}
	return result(
		"none",
		verified
			? `The maker attached evidence of the result.${later}`
			: `No policy asks for a check before completion.${later}`,
	);
}
