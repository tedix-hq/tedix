import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import type { BatchItem } from "drizzle-orm/batch";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { CHECK_EVIDENCE_LIMIT } from "@tedix/api-contract/utils/live-observation";
import { REVIEW_FINDING_LIMIT } from "@tedix/api-contract/utils/review-finding";
import { reportedRunnerCapability } from "@tedix/api-contract/utils/runner-requirements";
import { WorkRunBlockSchema } from "@tedix/api-contract/schemas/work-run-block";
import { checkPrerequisiteSubject } from "@tedix/api-contract/utils/request-outlives-work";
import { buildBlockInteraction } from "./run-block-statements";
import { deployWaitDetail, workAccountableHuman } from "./run-block-waits";
import {
	activeExecutor,
	canBeAsked,
	checkHelpTarget,
	evidenceRequestNote,
	checkSupplierOf,
	missingKey,
	ownerCheckDecision,
	priorCheckRequests,
	requestTargetName,
	supplierDetail,
	withdrawCheckRequest,
	type CheckSupplier,
	type PriorCheckRequest,
} from "./check-suppliers";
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
import { reviewDue } from "./review-findings";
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
	/**
	 * cannot_judge only: the time from which it can be judged. When nothing
	 * else is missing, the check runs again by itself then.
	 */
	recheckAt?: string;
	/** cannot_judge only: who can supply what is missing. */
	suppliedBy?: CheckSupplier;
	/** The result version the check judged; it must be the one it was opened for. */
	coversVersion?: string;
	/** fail only: people are affected by the fault now, so its Fix is urgent. */
	urgent?: true;
};

const isoTime = (value: unknown) => {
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
		coversVersion !== textOf(expectedVersion, 1000)
	)
		return;
	if (laneResult.outcome !== "review_verdict") return;
	const verdict = laneResult.verdict;
	if (verdict !== "pass" && verdict !== "fail" && verdict !== "cannot_judge")
		return;
	const recheckAt = isoTime(laneResult.recheckAt);
	const suppliedBy = checkSupplierOf(laneResult.suppliedBy);
	return {
		verdict,
		evidence: textOf(laneResult.evidence, CHECK_EVIDENCE_LIMIT),
		findings: Array.isArray(laneResult.findings)
			? laneResult.findings.flatMap(
					(f) => textOf(f, REVIEW_FINDING_LIMIT) ?? [],
				)
			: [],
		missing: textOf(laneResult.missing, 1700),
		missingCapability: textOf(laneResult.missingCapability, 200),
		...(verdict === "cannot_judge"
			? {
					...deployWaitOf(laneResult.blocked),
					...(recheckAt ? { recheckAt } : {}),
					...(suppliedBy ? { suppliedBy } : {}),
				}
			: {}),
		...(coversVersion ? { coversVersion } : {}),
		...(verdict === "fail" && laneResult.urgent === true
			? { urgent: true as const }
			: {}),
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
	| { kind: "time"; until: string; restarts: number; missing: string }
	| {
			kind: "person";
			question: string;
			missing: string;
			/** Who can supply it, and who was asked to bring it about. */
			supplier: string;
			supplierKind: CheckSupplier["kind"];
			/** The owner is asked because only they can still add the evidence. */
			ownerAttaches: boolean;
			detail: string;
			target: Parameters<typeof buildBlockInteraction>[1]["target"] | null;
			interactionId: string | null;
			/** Asked once for every Check missing the same capability. */
			shared: CapabilityQuestion | null;
			/** The request to create; null when nobody can be asked or one is open. */
			ask: Pick<
				Parameters<typeof buildBlockInteraction>[1],
				"target" | "prompt" | "subject" | "metadata" | "route"
			> | null;
	  };

/** After this many timed restarts in a row, someone looks at the Check. */
const MAX_TIMED_RESTARTS = 5;

/** The wait when time alone is missing; anything else needs its supplier. */
function timeWait(
	check: WorkItem,
	verdict: ReviewVerdict,
	missing: string,
	at: string,
): Extract<CheckWait, { kind: "time" }> | undefined {
	const until = verdict.recheckAt;
	if (!until || until <= at || verdict.suppliedBy || verdict.missingCapability)
		return;
	const previous = check.metadata?.runBlock;
	const restarts =
		isRecord(previous) &&
		previous.kind === "time" &&
		typeof previous.restarts === "number"
			? previous.restarts + 1
			: 1;
	if (restarts > MAX_TIMED_RESTARTS) return;
	return {
		kind: "time",
		until,
		restarts,
		missing,
	};
}

/** Name who can supply what is missing, and what to ask of whom. */
async function supplierWait(
	db: DbQueryClient,
	params: {
		check: WorkItem;
		parent: WorkItem;
		verdict: ReviewVerdict;
		missing: string;
		at: string;
	},
): Promise<{
	wait: Extract<CheckWait, { kind: "person" }>;
	outdated: PriorCheckRequest[];
}> {
	const { check, parent, verdict, missing, at } = params;
	const capability = verdict.missingCapability;
	const shared = capability
		? await capabilityQuestion(db, check.orgId, capability)
		: null;
	// Equipment such as computer use comes from a runner, never from a person.
	const equipment =
		!!shared || !!(capability && reportedRunnerCapability(capability));
	const named = verdict.suppliedBy;
	const supplierKind = equipment
		? "runner"
		: (named?.kind ?? (capability ? "runner" : "agent"));
	const person =
		supplierKind === "person" ? await workAccountableHuman(db, check) : null;
	// Evidence an agent is asked for goes to whoever can still add it: a running
	// Attempt, else a trusted tedi that can answer, else the accountable owner.
	const executor =
		supplierKind === "agent" ? await activeExecutor(db, parent, at) : null;
	const helper =
		supplierKind === "person"
			? person
			: (executor ??
				shared?.target ??
				(await checkHelpTarget(db, check, named?.name)));
	const ownerAttaches =
		!helper &&
		supplierKind === "agent" &&
		parent.accountableOwnerType === "user" &&
		!!parent.accountableOwnerId &&
		(await canBeAsked(db, parent.orgId, {
			type: "user",
			id: parent.accountableOwnerId,
		}));
	const target = ownerAttaches
		? { type: "user" as const, id: parent.accountableOwnerId! }
		: helper;
	const asked = target
		? await requestTargetName(db, check.orgId, target)
		: null;
	const supplier =
		(named?.kind === supplierKind ? named.name : undefined) ??
		(capability ? `a runner with ${capability}` : asked) ??
		"someone who can supply it";
	const prior = await priorCheckRequests(
		db,
		check,
		shared ? null : target,
		missing,
	);
	const answered = prior.answeredAt
		? `This was answered on ${prior.answeredAt}, but the Check still could not confirm it.`
		: "";
	const question = `The independent Check could not judge: ${missing}${capability ? ` (needs ${capability})` : ""}. Reply with evidence once the prerequisite is in place so the Check of “${parent.title}” can run again. ${ownerEvidenceHint(parent)}`;
	// Accept and send back apply only to Work that waits for this Check.
	const card =
		person && parent.reviewWorkItemId === check.id
			? ownerCheckDecision({
					check,
					parent,
					missing: `${missing}. ${answered}`.trim(),
					supplier,
				})
			: null;
	return {
		wait: {
			kind: "person",
			question: question.slice(0, 900),
			missing,
			supplier,
			supplierKind,
			ownerAttaches,
			detail:
				shared?.detail ??
				(supplierKind === "person"
					? supplierDetail({ supplier, asked, missing })
					: asked
						? `Unanswered — asked ${asked} for ${supplier}: ${missing.slice(0, 900)}`
						: `Unanswered — request not sent. No single active agent could be identified for ${supplier}: ${missing.slice(0, 900)}`),
			target,
			interactionId:
				shared?.interactionId ??
				prior.openId ??
				(target ? crypto.randomUUID() : null),
			shared,
			ask:
				shared || prior.openId || !target
					? null
					: {
							target,
							prompt: [
								answered,
								question,
								evidenceRequestNote({
									workItemId: parent.id,
									missing,
									attaches: executor
										? "attempt"
										: ownerAttaches
											? "owner"
											: null,
								}),
							]
								.filter(Boolean)
								.join("\n\n"),
							subject: card?.subject ?? checkPrerequisiteSubject,
							metadata: { ...card?.metadata, missing: missingKey(missing) },
							route: {
								judgment: null,
								ownerClass: null,
								answererRole: person || ownerAttaches ? "owner" : "delegate",
							},
						},
		},
		outdated: prior.outdated,
	};
}

function waitDetail(wait: CheckWait) {
	switch (wait.kind) {
		case "deploy":
			return deployWaitDetail(wait.commitSha, wait.surface);
		case "time":
			return `Waiting until ${wait.until}. The Check runs again by itself then: ${wait.missing}`;
		case "person":
			return wait.detail;
	}
}

function waitCheckStatements(
	db: DbQueryClient,
	params: {
		check: WorkItem;
		wait: CheckWait;
		outdated: PriorCheckRequest[];
		startedAt: string;
		at: string;
		fence: SQL;
	},
): BatchItem<"sqlite">[] {
	const { check, wait, outdated, startedAt, at, fence } = params;
	const items = workItems;
	const person = wait.kind === "person" ? wait : null;
	const interactionId = person?.interactionId ?? null;
	const update = db
		.update(items)
		.set({
			dispatchState: "ready",
			metadata: {
				...check.metadata,
				runBlock: {
					...(wait.kind === "person"
						? {
								kind: "person",
								question: wait.question,
								checkPrerequisite: true,
								missing: wait.missing,
								supplier: wait.supplier,
								supplierKind: wait.supplierKind,
								...(wait.ownerAttaches ? { ownerAttaches: true } : {}),
								...(wait.target?.type === "tedi"
									? { helpDelivery: "pending" }
									: wait.supplierKind !== "person" && !wait.target
										? { helpDelivery: "refused" }
										: {}),
							}
						: wait),
					...(person?.shared
						? {
								capability: person.shared.capability,
								capabilityWorkItemId: person.shared.workItemId,
							}
						: {}),
					detail: waitDetail(wait),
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
		...outdated.flatMap((row) => withdrawCheckRequest(db, row, at, fence)),
		...(person?.shared
			? askCapabilityQuestion(db, {
					orgId: check.orgId,
					checkId: check.id,
					question: person.shared,
					at,
				})
			: []),
		...(person?.ask && interactionId
			? [
					...buildBlockInteraction(db, {
						...person.ask,
						orgId: check.orgId,
						id: interactionId,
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
 * A Check parked on a missing prerequisite or a later time takes the owner's
 * posted report as evidence: the comment joins its brief and the version
 * change lets it run again. Only a parked Check changes; a running one keeps
 * the brief it was admitted with.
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
			(block.kind === "time" ||
				(block.kind === "person" && block.checkPrerequisite === true)) &&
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

/** The Check waits for Ship, for a time, or for whoever can supply the missing thing. */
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
	const missing = (
		verdict.missing ??
		(verdict.deploy
			? `deployment evidence for ${verdict.deploy.commitSha}`
			: "the evidence or access needed")
	).replace(/[\s.]+$/, "");
	const time = deploy ? undefined : timeWait(check, verdict, missing, at);
	const simple: CheckWait | undefined = deploy
		? { kind: "deploy", ...deploy }
		: time;
	const { wait, outdated } = simple
		? {
				wait: simple,
				outdated: (await priorCheckRequests(db, check, null, missing)).outdated,
			}
		: await supplierWait(db, {
				check,
				parent,
				verdict,
				at,
				missing: verdict.recheckAt
					? `${missing}. It can be judged from ${verdict.recheckAt}`
					: missing,
			});
	const statements = waitCheckStatements(db, {
		check,
		wait,
		outdated,
		startedAt: attempt.startedAt,
		at,
		fence: winner,
	});
	const person = wait.kind === "person" ? wait : null;
	const note = deploy
		? `The independent Check waits for Ship to deploy ${deploy.commitSha} and runs again then.${verdict.missing ? ` ${verdict.missing}` : ""}`
		: time
			? `The independent Check could not judge yet: ${missing}. It runs again by itself from ${time.until}; nobody needs to act.`
			: `The independent Check could not judge: ${missing}. Check ${check.id}: ${waitDetail(wait)}. ${ownerEvidenceHint(parent)}`;

	return [
		...statements,
		db
			.update(items)
			.set({
				// The deadline counts from when the Check can run again.
				reviewDueAt: reviewDue(time?.until ?? at, checks),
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
			...(parent.reviewWorkItemId === check.id
				? {}
				: { changesItem: false as const }),
			after: winner,
			payload: {
				reviewWorkItemId: check.id,
				missing,
				missingCapability: verdict.missingCapability ?? null,
				wait:
					wait.kind !== "person"
						? wait.kind
						: wait.interactionId
							? wait.supplierKind
							: "held",
				...(person
					? {
							supplier: person.supplier,
							interactionId: person.interactionId,
							...(person.target ? { answerer: person.target } : {}),
						}
					: {}),
				...(time ? { recheckAt: time.until } : {}),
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
