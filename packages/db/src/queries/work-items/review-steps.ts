import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import { workAttempts, workItems } from "../../schema-pg/core";
import { buildInboxProjectStatements } from "../projects/crud";
import { workAcceptanceLabels } from "./acceptance-labels";
import { and, desc, eq, getColumns, inArray, sql, type SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbQueryClient } from "../../query-client";
import type { WorkItemRiskLevel } from "../../schema/work-item-enums";
import { type WorkItem } from "../../schema/work-items";
import {
	publishedWithoutReview,
	type PublishedWithoutReview,
	versionCommits,
} from "./published-without-review";
import { WorkFactoryError } from "./factory-state";
import { deployWaitDetail } from "./run-block-waits";
import { checkBrief } from "./review-check-brief";
import {
	reviewDue,
	reviewRoundCap,
	type ReviewFinding,
} from "@tedix/db/queries/work-items/review-findings";

type ReviewStep = "check" | "fix";

/**
 * A check of Work with no project lands in the Inbox area, so a runner can take
 * it. Put these ahead of the step in its batch.
 */
export function reviewProjectStatements(
	db: DbQueryClient,
	work: { orgId: string; projectId: string | null },
	at: string,
) {
	return work.projectId
		? []
		: [buildInboxProjectStatements(db, work.orgId, at).insert];
}

/**
 * True when the original has no open check step. A Check of a published change
 * that the original does not wait for judges that change by itself.
 */
export function noOpenCheck(
	db: DbQueryClient,
	parent: { orgId: string; id: string },
) {
	return sql`NOT EXISTS (SELECT 1 FROM work_items open_check
		WHERE open_check.org_id = ${parent.orgId}
		AND open_check.review_of_work_item_id = ${parent.id}
		AND open_check.disposition = 'accepted'
		AND ${jsonRead(sql`open_check.metadata`, ["reviewStep"])} = 'check'
		AND (${jsonRead(sql`open_check.metadata`, ["coversPublished"], "json")} IS NULL
			OR EXISTS (SELECT 1 FROM work_items original
				WHERE original.org_id = ${parent.orgId} AND original.id = ${parent.id}
				AND original.review_work_item_id = open_check.id)))`;
}

/** Add the next review or fix to the same transaction as its source settlement. */
export function createReviewStep(
	db: DbQueryClient,
	parent: WorkItem,
	params: {
		id: string;
		checks: RunnerChecks;
		step: ReviewStep;
		at: string;
		after: SQL;
		/** The Attempt session whose context the review must never reuse. */
		excludedSession?: {
			sessionId?: string | null;
			sessionKey?: string | null;
			/** The tedi that ran it, which checks none of its own changes. */
			tedi?: string;
		};
		/** Preferred away from, never required: a different model checks first. */
		excludedLane?: string;
		failure?: string;
		hold?: boolean;
		/** The original's recorded evidence, copied into the check brief. */
		evidence?: string;
		/** The exact result version this check judges. */
		version?: string;
		/** The version the last verdict covered; set from the second check on. */
		priorVersion?: string;
		/** Findings already posted on the original, never to be repeated. */
		posted?: readonly ReviewFinding[];
		/** The fix after the last allowed failed check: rethink, do not patch. */
		rethink?: boolean;
		/** People are affected by the fault now. */
		urgent?: boolean;
		/** A check of closed Work: its verdict is recorded and reopens nothing. */
		observe?: boolean;
		/** How the run ended that published this change without handing it in. */
		publishedBy?: string;
		/** It replaces a Check of published commits that ended without a verdict. */
		replaces?: boolean;
		/** Published commits whose fault this step answers, besides its own. */
		answers?: readonly string[];
		/** The parent's published commits, when this settlement adds to them. */
		published?: PublishedWithoutReview;
		/** The Check of this Fix, when the parent does not wait for that Check. */
		sourceCheck?: string;
		/** The parent is closed or moved on, so the Fix is separate Work. */
		detached?: boolean;
	},
) {
	// A review step is never itself reviewed: its parent is always the original.
	// A separate Fix that a runner published without a review is an original.
	const published = params.published ?? publishedWithoutReview(parent);
	if (parent.reviewOfWorkItemId || (parent.metadata?.reviewStep && !published))
		throw new WorkFactoryError(
			"NOT_READY",
			"A review step cannot have its own review",
		);
	const { checks } = params;
	const check = params.step === "check";
	const surface = parent.metadata?.shipAndVerify;
	const commitSha = params.version?.match(
		/^commits ([a-f0-9]{40})(?:, |$)/,
	)?.[1];
	// Park the Check in the same batch that accepts it, including after a Fix.
	const deployment =
		check && typeof surface === "string" && commitSha && checks.waitForDeploy
			? {
					kind: "deploy",
					surface,
					commitSha,
					version: 1,
					startedAt: params.at,
					detail: deployWaitDetail(commitSha, surface),
				}
			: undefined;
	const { requiredCapabilities, runnerCapabilities, tags } =
		parent.metadata ?? {};
	const qaTags = Array.isArray(tags)
		? tags.filter((tag) => tag === "qa:desktop" || tag === "qa:web")
		: [];
	const own = versionCommits(params.version);
	// Other Checks cover the commits this one was not opened for.
	const unreviewed = check
		? (published?.commits.filter((sha) => !own.length || own.includes(sha)) ??
			[])
		: [];
	const covers = params.observe
		? []
		: [...new Set([...(params.answers ?? []), ...unreviewed])];
	const excludedTedis = [
		...new Set([
			...(published?.tedis ?? []),
			...(params.excludedSession?.tedi ? [params.excludedSession.tedi] : []),
		]),
	];
	const verb = check ? "Check" : params.rethink ? "Rethink" : "Fix";
	const description = check
		? checkBrief(parent, {
				...params,
				waitForDeploy: checks.waitForDeploy,
				published:
					published && unreviewed.length
						? { ...published, commits: unreviewed }
						: undefined,
			})
		: params.rethink
			? `Rethink the approach for Work ${parent.id}. ${reviewRoundCap(parent)} independent checks failed, so another patch of the same approach is unlikely to pass. Re-read the accepted outcome, work out why the earlier fixes did not hold, and choose an approach that settles each finding below as a class, not one instance at a time. Then deliver it; it is checked once more.\n\n${params.failure ?? "See the findings posted on the original Work."}`
			: `Correct the discrepancy reported for Work ${parent.id}.\n\n${params.failure ?? "See the original Work and its check Attempt."}`;
	const doneLooksLike = check
		? "Independent evidence confirms that the original Work meets its accepted outcome, and the evidence is recorded."
		: (parent.acceptanceContract?.doneLooksLike ??
			"The reported discrepancy is fixed.");
	const title = `${verb}: ${parent.title}`.slice(0, 500);
	const riskLevel = check ? "low" : parent.riskLevel;
	const labels = workAcceptanceLabels(
		{ title, description: check ? null : description, riskLevel },
		doneLooksLike,
	);
	return insertReviewWork(db, parent, {
		id: params.id,
		title,
		description,
		doneLooksLike,
		workKind: check ? "research" : parent.workKind,
		riskLevel,
		...(params.urgent ? { priority: "urgent" as const } : {}),
		keepsAuthorities: !check,
		executorType: check ? "external_agent" : parent.executorType,
		executorId: check ? "any-local" : parent.executorId,
		// A Check is always offered to a runner; only a Fix waiting on the
		// owner's decision is held, and it says so.
		dispatchState: params.hold && !check ? "held" : "ready",
		detached: params.detached,
		deadline: reviewDue(params.at, checks),
		metadata: {
			...labels,
			...(deployment
				? { runBlock: deployment, liveReviewVersion: params.version ?? null }
				: {}),
			...(surface ? { liveReviewSurface: surface } : {}),
			...(surface && parent.metadata?.approvalMode
				? { approvalMode: parent.metadata.approvalMode }
				: {}),
			...(check && {
				// Carry routing requirements, without inheriting the delivery
				// session's assignment, target bindings, or blockers.
				...(requiredCapabilities !== undefined && {
					requiredCapabilities,
				}),
				...(runnerCapabilities !== undefined && { runnerCapabilities }),
				...(qaTags.length > 0 && { tags: qaTags }),
			}),
			...(check ? {} : tediAssignment(parent)),
			reviewStep: params.step,
			...(params.sourceCheck
				? { sourceCheckWorkItemId: params.sourceCheck }
				: {}),
			...(params.observe ? { reviewMode: "observe" } : {}),
			...(covers.length ? { coversPublished: covers } : {}),
			reviewExcludedSessionId: params.excludedSession?.sessionId ?? null,
			reviewExcludedSessionKey: params.excludedSession?.sessionKey ?? null,
			...(check && excludedTedis.length
				? { reviewExcludedTedis: excludedTedis }
				: {}),
			reviewExcludedLane: checks.differentModel
				? (params.excludedLane ?? null)
				: null,
			...(check && params.version ? { reviewVersion: params.version } : {}),
			...(params.rethink ? { reviewRethink: true } : {}),
			...(params.hold && !check
				? {
						laneDispatch: {
							reason:
								"Waits for the accountable owner to decide after the Check following a rethink failed.",
						},
					}
				: {}),
		},
		at: params.at,
		after: and(
			params.after,
			// One open check per original: a second hand-in, policy change or
			// backfill racing the first adds nothing.
			check && !params.publishedBy && !params.replaces
				? noOpenCheck(db, parent)
				: undefined,
		),
	});
}

/** A Fix of a tedi's Work goes back to that tedi, on the same terms. */
function tediAssignment(parent: WorkItem): Record<string, JsonValue> {
	if (parent.executorId !== "tedi") return {};
	const { onlyExecutor, laneDispatch } = parent.metadata ?? {};
	const { repository, executor, model } = isRecord(laneDispatch)
		? laneDispatch
		: {};
	const authors = publishedWithoutReview(parent)?.tedis;
	return {
		...(authors?.length ? { onlyTedis: authors } : {}),
		...(onlyExecutor === undefined ? {} : { onlyExecutor }),
		laneDispatch: {
			...(repository === undefined ? {} : { repository }),
			...(executor === undefined ? {} : { executor }),
			...(model === undefined ? {} : { model }),
		},
	};
}

/** Insert Work that reviews or repairs `parent`, under the same people. */
export function insertReviewWork(
	db: DbQueryClient,
	parent: WorkItem,
	row: {
		id: string;
		title: string;
		description: string;
		doneLooksLike: string;
		workKind: WorkItem["workKind"];
		riskLevel: WorkItemRiskLevel;
		/** The parent's when left out. */
		priority?: WorkItem["priority"];
		/** Whether it needs the parent's authorities as well. */
		keepsAuthorities: boolean;
		executorType: WorkItem["executorType"];
		executorId: string | null;
		dispatchState: "held" | "ready";
		detached?: boolean;
		deadline: string;
		metadata: Record<string, JsonValue>;
		at: string;
		after: SQL | undefined;
	},
) {
	const items = workItems;
	return db
		.insert(
			items,
			"id",
			"orgId",
			"title",
			"description",
			"disposition",
			"workKind",
			"riskLevel",
			"reviewPolicy",
			"acceptanceContract",
			"requiredCapabilities",
			"requiredAuthorities",
			"admissionSpecRevision",
			"priority",
			"accountableOwnerType",
			"accountableOwnerId",
			"stewardType",
			"stewardId",
			"objectiveId",
			"workClass",
			"purposeExceptionExpiresAt",
			"projectId",
			"parentWorkItemId",
			"executorType",
			"executorId",
			"dispatchState",
			"reviewOfWorkItemId",
			"deadline",
			"metadata",
			"createdAt",
			"updatedAt",
			"acceptedAt",
		)
		.select(
			db
				.select({
					id: sql<string>`${row.id}`.as("id"),
					orgId: items.orgId,
					title: sql<string>`${row.title}`.as("title"),
					// Never cut here: a Fix carries every review finding in full. A
					// Check brief keeps itself short.
					description: sql<string>`${row.description}`.as("description"),
					disposition: sql<"accepted">`'accepted'`.as("disposition"),
					workKind: sql<WorkItem["workKind"]>`${row.workKind}`.as("work_kind"),
					riskLevel: sql<WorkItemRiskLevel>`${row.riskLevel}`.as("risk_level"),
					reviewPolicy: sql<"none">`'none'`.as("review_policy"),
					acceptanceContract: sql<
						WorkItem["acceptanceContract"]
					>`${jsonParameter({ version: 1, doneLooksLike: row.doneLooksLike })}`.as(
						"acceptance_contract",
					),
					requiredCapabilities: sql<
						string[]
					>`${jsonParameter(parent.requiredCapabilities)}`.as(
						"required_capabilities",
					),
					requiredAuthorities: sql<
						string[]
					>`${row.keepsAuthorities ? items.requiredAuthorities : jsonParameter([])}`.as(
						"required_authorities",
					),
					admissionSpecRevision: sql<string>`${row.id}`.as(
						"admission_spec_revision",
					),
					priority: row.priority
						? sql<WorkItem["priority"]>`${row.priority}`.as("priority_level")
						: items.priority,
					accountableOwnerType: items.accountableOwnerType,
					accountableOwnerId: items.accountableOwnerId,
					stewardType: items.stewardType,
					stewardId: items.stewardId,
					objectiveId: items.objectiveId,
					workClass: items.workClass,
					purposeExceptionExpiresAt: items.purposeExceptionExpiresAt,
					projectId: parent.projectId
						? items.projectId
						: buildInboxProjectStatements(
								db,
								parent.orgId,
								row.at,
							).projectId.as("project_id"),
					parentWorkItemId: items.id,
					executorType: sql<WorkItem["executorType"]>`${row.executorType}`.as(
						"executor_type",
					),
					executorId: sql<string | null>`${row.executorId}`.as("executor_id"),
					dispatchState: sql<"held" | "ready">`${row.dispatchState}`.as(
						"dispatch_state",
					),
					reviewOfWorkItemId: row.detached
						? sql<null>`NULL`.as("review_of_work_item_id")
						: items.id,
					deadline: sql<string>`${row.deadline}`.as("deadline"),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(row.metadata)}`.as("metadata"),
					createdAt: sql<string>`${row.at}`.as("created_at"),
					updatedAt: sql<string>`${row.at}`.as("updated_at"),
					acceptedAt: sql<string>`${row.at}`.as("accepted_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, parent.orgId),
						eq(items.id, parent.id),
						row.after,
					),
				),
		);
}

export async function latestReviewDelivery(
	db: DbQueryClient,
	parent: WorkItem,
) {
	const items = workItems;
	const attempts = workAttempts;
	// Drive the lookup from the delivery IDs so D1 seeks each Attempt by ID.
	const [delivery] = await db
		.select(getColumns(attempts))
		.from(sql`(
			SELECT ${parent.handedInAttemptId} AS attempt_id
			UNION ALL
			SELECT fix.handed_in_attempt_id FROM ${items} fix
			WHERE fix.parent_work_item_id = ${parent.id}
			AND fix.org_id = ${parent.orgId}
			AND fix.review_of_work_item_id = ${parent.id}
			AND fix.disposition = 'completed'
			AND ${jsonRead(sql`fix.metadata`, ["reviewStep"])} = 'fix'
		) deliveries`)
		.crossJoin(attempts)
		.where(
			and(
				eq(attempts.id, sql`deliveries.attempt_id`),
				eq(attempts.orgId, parent.orgId),
				// A result handed in after its lease expired keeps that outcome.
				inArray(attempts.outcome, [
					"succeeded",
					"landed_unverified",
					"expired",
				]),
			),
		)
		.orderBy(desc(attempts.finishedAt), desc(attempts.id))
		.limit(1);
	return delivery;
}
