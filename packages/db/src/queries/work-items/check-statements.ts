import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/core";
import type { BatchItem } from "drizzle-orm/batch";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WorkRunBlockSchema } from "@tedix/api-contract/schemas/work-run-block";
import { checkPrerequisiteSubject } from "./run-block";
import { buildBlockInteraction } from "./run-block-statements";
import { deployWaitDetail, workVerificationTarget } from "./run-block-waits";
import {
	askCapabilityQuestion,
	capabilityQuestion,
	type CapabilityQuestion,
} from "./capability-questions";
import type { DbQueryClient } from "../../query-client";
import { type WorkAttempt } from "../../schema/work-attempts";
import { type WorkItem } from "../../schema/work-items";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { CHECK_VERDICT_HOLD_REASON } from "./lane-verdict-hold-grants";
import { reviewDue } from "@tedix/db/queries/work-items/review-findings";
import { OWNER_EVIDENCE_RULE } from "./review-check-brief";
import { reviewEvent } from "./review-event";
import { textOf } from "./review-verification";

export type ReviewVerdict = {
	verdict: "pass" | "fail" | "cannot_judge";
	evidence?: string;
	findings: string[];
	missing?: string;
	missingCapability?: string;
	/**
	 * cannot_judge only: the result is landed but not live. The check waits
	 * until Ship reports a deploy containing this commit, then runs again. It is
	 * not a failed check, so no Fix or rethink is opened for it.
	 */
	deploy?: { commitSha: string; surface: string | null };
	/** The result version the check judged; it must be the one it was opened for. */
	coversVersion?: string;
};

const futureTime = (value: unknown) => {
	const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
};

/**
 * A check's result is the verdict in its lane result. The run outcome never
 * stands in for one: a crash, a missing result or "landed_unverified" is no
 * verdict, so the check stays open.
 */
export function reviewVerdictOf(
	laneResult: unknown,
	/** The version the check was opened for; a verdict on another version is none. */
	expectedVersion?: unknown,
): ReviewVerdict | undefined {
	if (!isRecord(laneResult)) return;
	const coversVersion = textOf(laneResult.coversVersion, 1000);
	if (
		coversVersion &&
		typeof expectedVersion === "string" &&
		coversVersion !== expectedVersion
	)
		return;
	if (laneResult.outcome !== "review_verdict") return;
	const verdict = laneResult.verdict;
	if (verdict !== "pass" && verdict !== "fail" && verdict !== "cannot_judge")
		return;
	// Older check prompts asked for recheckAt; the owner now decides when to
	// run the check again, so the time is kept as part of what is missing.
	const recheckAt = futureTime(laneResult.recheckAt);
	const missing = [
		textOf(laneResult.missing, 1700),
		recheckAt ? `It can be judged from ${recheckAt}.` : undefined,
	]
		.filter(Boolean)
		.join(" ");
	return {
		verdict,
		evidence: textOf(laneResult.evidence, 1800),
		findings: Array.isArray(laneResult.findings)
			? laneResult.findings.flatMap((f) => textOf(f, 600) ?? [])
			: [],
		missing: missing || undefined,
		missingCapability: textOf(laneResult.missingCapability, 200),
		...(verdict === "cannot_judge" ? deployWaitOf(laneResult.blocked) : {}),
		...(coversVersion ? { coversVersion } : {}),
	};
}

function deployWaitOf(blocked: unknown): Pick<ReviewVerdict, "deploy"> {
	const parsed = WorkRunBlockSchema.safeParse(blocked);
	return parsed.success && parsed.data.kind === "deploy"
		? {
				deploy: {
					commitSha: parsed.data.commitSha,
					surface: parsed.data.surface,
				},
			}
		: {};
}

export function checkRunComment(
	db: DbQueryClient,
	params: {
		check: WorkItem;
		parentId?: string;
		attempt: WorkAttempt;
		at: string;
		after: SQL;
		body: string;
	},
) {
	const { check, parentId, attempt, at, after, body } = params;
	const items = workItems;
	const comments = workItemComments;
	return db
		.insert(
			comments,
			"id",
			"orgId",
			"workItemId",
			"authorType",
			"body",
			"createdAt",
		)
		.select(
			db
				.select({
					id: sql<string>`${attempt.id + ":check-run:"} || ${items.id}`.as(
						"id",
					),
					orgId: items.orgId,
					workItemId: items.id,
					authorType: sql<"system">`'system'`.as("author_type"),
					body: sql<string>`${body.slice(0, 4000)}`.as("body"),
					createdAt: sql<string>`${at}`.as("created_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, check.orgId),
						parentId
							? inArray(items.id, [check.id, parentId])
							: eq(items.id, check.id),
						after,
					),
				),
		)
		.onConflictDoNothing();
}

export async function failedCheckRunStatements(
	db: DbQueryClient,
	params: {
		check: WorkItem;
		parent?: WorkItem;
		attempt: WorkAttempt;
		at: string;
		winner: SQL;
		summary?: string;
	},
): Promise<BatchItem<"sqlite">[]> {
	const { check, parent, attempt, at, winner } = params;
	const attempts = workAttempts;
	const [prior] = await db
		.select({ outcome: attempts.outcome })
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, check.orgId),
				eq(attempts.workItemId, check.id),
				sql`${attempts.attemptNumber} < ${attempt.attemptNumber}`,
			),
		)
		.orderBy(desc(attempts.attemptNumber))
		.limit(1);
	const retry =
		!prior?.outcome ||
		!["failed", "rejected", "expired"].includes(prior.outcome);
	const reason = (
		params.summary?.replace(/^Result:\s*/, "").trim() ||
		"The run ended before returning a verdict."
	).slice(0, 1200);
	const body = `The independent Check ${check.id} ended without a usable verdict. ${reason} ${retry ? "The Check will retry once." : "Automatic retry used. The owner's lead agent can review the result or requeue the Check."}`;
	const items = workItems;
	return [
		checkRunComment(db, {
			check,
			parentId: parent?.id,
			attempt,
			at,
			after: winner,
			body,
		}),
		...(parent
			? [
					reviewEvent(db, {
						item: parent,
						attempt,
						at,
						event: "work.check_run_failed",
						changesItem: false,
						after: winner,
						payload: { checkWorkItemId: check.id, reason, retry },
					}),
				]
			: []),
		...(!retry
			? [
					db
						.update(items)
						.set({
							dispatchState: "held",
							metadata: {
								...check.metadata,
								laneDispatch: {
									...(isRecord(check.metadata?.laneDispatch)
										? check.metadata.laneDispatch
										: {}),
									reason: CHECK_VERDICT_HOLD_REASON,
								},
							},
							updatedAt: at,
							version: sql`${items.version} + 1`,
						})
						.where(
							and(
								eq(items.orgId, check.orgId),
								eq(items.id, check.id),
								eq(items.version, check.version),
								eq(items.disposition, "accepted"),
								winner,
							),
						),
				]
			: []),
	];
}

type CheckWait =
	| { kind: "deploy"; commitSha: string; surface: string | null }
	| {
			kind: "person";
			question: string;
			target: { type: "external_agent" | "tedi"; id: string } | null;
			/** Asked once for every Check missing the same capability. */
			shared: CapabilityQuestion | null;
	  };

function waitCheckStatements(
	db: DbQueryClient,
	params: {
		check: WorkItem;
		wait: CheckWait;
		startedAt: string;
		at: string;
		fence: SQL;
	},
): BatchItem<"sqlite">[] {
	const { check, wait, startedAt, at, fence } = params;
	const items = workItems;
	const target = wait.kind === "person" ? wait.target : null;
	const shared = wait.kind === "person" ? wait.shared : null;
	const interactionId =
		shared?.interactionId ?? (target ? crypto.randomUUID() : null);
	const question = wait.kind === "person" ? wait.question.slice(0, 900) : "";
	const detail =
		wait.kind === "deploy"
			? deployWaitDetail(wait.commitSha, wait.surface)
			: (shared?.detail ??
				`Waiting for the verification delegate to confirm the prerequisite: ${question}`);
	const update = db
		.update(items)
		.set({
			dispatchState: "ready",
			metadata: {
				...check.metadata,
				runBlock: {
					...(wait.kind === "deploy"
						? wait
						: { kind: "person", question, checkPrerequisite: true }),
					...(shared
						? {
								capability: shared.capability,
								capabilityWorkItemId: shared.workItemId,
							}
						: {}),
					detail,
					version: check.version + 1,
					interactionId,
					startedAt,
					settledAt: at,
				},
			},
			updatedAt: at,
			version: sql`${items.version} + 1`,
		})
		.where(
			and(
				eq(items.orgId, check.orgId),
				eq(items.id, check.id),
				eq(items.version, check.version),
				eq(items.disposition, "accepted"),
				fence,
			),
		);
	return [
		update,
		...(shared
			? askCapabilityQuestion(db, {
					orgId: check.orgId,
					checkId: check.id,
					question: shared,
					at,
				})
			: []),
		...(!shared && interactionId && target
			? [
					buildBlockInteraction(db, {
						id: interactionId,
						target,
						subject: checkPrerequisiteSubject,
						prompt: question,
						at,
						kind: "question",
						expiresAt: null,
						fence: and(
							eq(items.orgId, check.orgId),
							eq(items.id, check.id),
							sql`${jsonRead(items.metadata, ["runBlock", "interactionId"])} = ${interactionId}`,
						),
					}),
				]
			: []),
	];
}

function ownerEvidenceHint(parent: WorkItem) {
	return parent.accountableOwnerType === "user"
		? `The accountable owner can also add the evidence to Work ${parent.id} without an Attempt (work.submit_work_evidence with no attemptId); the Check then runs again.`
		: "";
}

const CHECK_DESCRIPTION_LIMIT = 10_000;

/**
 * A Check parked on a missing prerequisite takes the owner's posted report as
 * evidence: the comment joins its brief and the version change lets it run
 * again. Only a parked Check changes; a running one keeps the brief it was
 * admitted with.
 */
export async function shareOwnerEvidenceWithParkedChecks(
	db: DbQueryClient,
	params: {
		orgId: string;
		/** The original Work or its Check, where the comment was posted. */
		workItemId: string;
		commentId: string;
		body: string;
		at: string;
	},
): Promise<string[]> {
	const items = workItems;
	const comments = workItemComments;
	const columns = {
		id: items.id,
		version: items.version,
		description: items.description,
		metadata: items.metadata,
	};
	const openCheck = and(
		eq(items.orgId, params.orgId),
		eq(items.disposition, "accepted"),
		sql`${jsonRead(items.metadata, ["reviewStep"])} = 'check'`,
	);
	// Two index seeks: the commented item itself, and the Checks under it.
	const [itself, children] = await Promise.all([
		db
			.select(columns)
			.from(items)
			.where(and(openCheck, eq(items.id, params.workItemId))),
		db
			.select(columns)
			.from(items)
			.where(and(openCheck, eq(items.parentWorkItemId, params.workItemId))),
	]);
	const candidates = [...itself, ...children];
	const parked = candidates.filter((check) => {
		const block = check.metadata?.runBlock;
		return (
			isRecord(block) &&
			block.kind === "person" &&
			block.checkPrerequisite === true &&
			block.version === check.version
		);
	});
	const statements: BatchItem<"sqlite">[] = [];
	const updated: { id: string; version: number }[] = [];
	for (const check of parked) {
		const description = check.description ?? "";
		const heading = `\n\nOwner evidence posted on Work ${params.workItemId} at ${params.at} (comment ${params.commentId}). ${OWNER_EVIDENCE_RULE}\n`;
		const room = CHECK_DESCRIPTION_LIMIT - description.length - heading.length;
		// A brief already at the limit keeps its text; the comment stays on the Work.
		if (room < 200) continue;
		const body =
			params.body.length > room
				? `${params.body.slice(0, room - 1)}…`
				: params.body;
		updated.push({ id: check.id, version: check.version + 1 });
		statements.push(
			db
				.update(items)
				.set({
					description: `${description}${heading}${body}`,
					updatedAt: params.at,
					version: sql`${items.version} + 1`,
				})
				.where(
					and(
						eq(items.orgId, params.orgId),
						eq(items.id, check.id),
						eq(items.version, check.version),
						eq(items.disposition, "accepted"),
					),
				),
			// Written only when the brief changed above.
			db
				.insert(
					comments,
					"id",
					"orgId",
					"workItemId",
					"authorType",
					"body",
					"createdAt",
				)
				.select(
					db
						.select({
							id: sql<string>`${`${params.commentId}:owner-evidence:${check.id}`}`.as(
								"id",
							),
							orgId: items.orgId,
							workItemId: items.id,
							authorType: sql<"system">`'system'`.as("author_type"),
							body: sql<string>`${`The owner's comment ${params.commentId} on Work ${params.workItemId} was added to this Check's brief as owner evidence. The Check runs again and judges it.`}`.as(
								"body",
							),
							createdAt: sql<string>`${params.at}`.as("created_at"),
						})
						.from(items)
						.where(
							and(
								eq(items.orgId, params.orgId),
								eq(items.id, check.id),
								eq(items.version, check.version + 1),
								sql`${items.description} LIKE ${`%(comment ${params.commentId})%`}`,
							),
						),
				)
				.onConflictDoNothing(),
		);
	}
	if (!statements.length) return [];
	await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
	const shared: string[] = [];
	for (const check of updated) {
		const [row] = await db
			.select({ id: items.id })
			.from(items)
			.where(
				and(
					eq(items.orgId, params.orgId),
					eq(items.id, check.id),
					eq(items.version, check.version),
				),
			);
		if (!row) continue;
		shared.push(row.id);
		announceCommittedWorkItemChange(params.orgId, row.id);
	}
	return shared;
}

/** The Check waits for Ship or asks a verification delegate for the missing fact. */
export async function cannotJudgeStatements(
	db: DbQueryClient,
	params: {
		check: WorkItem;
		parent: WorkItem;
		attempt: WorkAttempt;
		at: string;
		winner: SQL;
		verdict: ReviewVerdict;
		checks: RunnerChecks;
	},
): Promise<BatchItem<"sqlite">[]> {
	const { check, parent, attempt, at, winner, verdict, checks } = params;
	const items = workItems;
	const comments = workItemComments;
	const deploy = checks.waitForDeploy ? verdict.deploy : undefined;
	const capability = verdict.missingCapability;
	const missing =
		verdict.missing ??
		(verdict.deploy
			? `deployment evidence for ${verdict.deploy.commitSha}`
			: "the evidence or access needed");
	const shared =
		deploy || !capability
			? null
			: await capabilityQuestion(db, check.orgId, capability);
	const target =
		shared?.target ?? (deploy ? null : await workVerificationTarget(db, check));
	const prerequisite = `The independent Check could not judge: ${missing}${capability ? ` (needs ${capability})` : ""}.`;
	const statements = waitCheckStatements(db, {
		check,
		wait: deploy
			? { kind: "deploy", ...deploy }
			: {
					kind: "person",
					target,
					shared,
					question: `${prerequisite} Reply with evidence once the prerequisite is in place so the Check of “${parent.title}” can run again. ${ownerEvidenceHint(parent)}`,
				},
		startedAt: attempt.startedAt,
		at,
		fence: winner,
	});
	const note = deploy
		? `The independent Check waits for Ship to deploy ${deploy.commitSha} and runs again then.${verdict.missing ? ` ${verdict.missing}` : ""}`
		: `${prerequisite} ${shared ? `${shared.detail}.` : target ? `Check ${check.id} is waiting for verification from ${target.type} ${target.id}.` : `Check ${check.id} is held because no verification delegate is configured.`} ${ownerEvidenceHint(parent)}`;

	return [
		...statements,
		db
			.update(items)
			.set({
				reviewDueAt: reviewDue(at, checks),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(
				and(
					eq(items.orgId, parent.orgId),
					eq(items.id, parent.id),
					eq(items.reviewWorkItemId, check.id),
					eq(items.disposition, "accepted"),
					winner,
				),
			),
		reviewEvent(db, {
			item: parent,
			attempt,
			at,
			event: "work.review_cannot_judge",
			after: winner,
			payload: {
				reviewWorkItemId: check.id,
				missing,
				missingCapability: capability ?? null,
				wait: deploy ? "deploy" : target ? "verification_delegate" : "held",
				...(target ? { answerer: target } : {}),
				...(deploy ? { deployCommitSha: deploy.commitSha } : {}),
			},
		}),
		db
			.insert(
				comments,
				"id",
				"orgId",
				"workItemId",
				"authorType",
				"body",
				"createdAt",
			)
			.select(
				db
					.select({
						id: sql<string>`${attempt.id + ":cannot-judge"}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"system">`'system'`.as("author_type"),
						body: sql<string>`${note.slice(0, 4000)}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, parent.orgId), eq(items.id, parent.id), winner),
					),
			)
			.onConflictDoNothing(),
	];
}
