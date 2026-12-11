import type { BatchItem } from "drizzle-orm/batch";
import { workAcceptanceLabels } from "./acceptance-labels";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	inArray,
	isNotNull,
	isNull,
	sql,
	type SQL,
} from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	defaultRunnerChecks,
	type RunnerChecks,
} from "@tedix/api-contract/schemas/runner-policy";
import { getRunnerChecks } from "../runner-policy";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-items";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-items";
import { WorkRunBlockSchema } from "@tedix/api-contract/schemas/work-run-block";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import {
	buildBlockInteraction,
	checkPrerequisiteSubject,
	deployWaitDetail,
	getWorkRunBlockWait,
	workVerificationTarget,
} from "./run-block";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
	type WorkItem,
	type WorkItemRiskLevel,
	workItems as d1WorkItems,
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workEvidence as d1WorkEvidence,
	workItemRelations as d1WorkItemRelations,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import {
	ACTIVE_ATTEMPT_STATES,
	WorkFactoryError,
	getScopedWorkItem,
} from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { HandInReview } from "./review-level";
import { landedAndUnverified } from "./dependency-readiness";

/** Work needing an authority that the organization's checks keep for its owner. */
export function ownerOnlyCompletionProblem(
	item: Pick<WorkItem, "requiredAuthorities">,
	checks: Pick<RunnerChecks, "ownerOnly">,
): string | undefined {
	const kept = item.requiredAuthorities.find((authority) =>
		checks.ownerOnly.includes(authority),
	);
	return kept
		? `The organization's checks keep Work that needs ${kept} for its owner to complete.`
		: undefined;
}

/** "review" is an older name for "check": both mean one independent check. */
export function normalizeWorkReviewPolicy<
	P extends WorkItemReviewPolicy | undefined,
>(policy: P): P {
	return (policy === "review" ? "check" : policy) as P;
}

const policyOrder: readonly WorkItemReviewPolicy[] = [
	"none",
	"check",
	"approval",
];

export function defaultWorkReviewPolicy(
	risk: WorkItemRiskLevel = "medium",
): WorkItemReviewPolicy {
	// Most Work completes without a separate check; a check is raised
	// explicitly where it pays off (rework rates, organization choice).
	if (risk === "low" || risk === "medium") return "none";
	return "approval";
}

export function workReviewPolicy(item: WorkItem): WorkItemReviewPolicy {
	return item.riskLevel === "critical" || item.metadata?.destructive === true
		? "approval"
		: normalizeWorkReviewPolicy(item.reviewPolicy);
}

export function assertWorkReviewPolicyChange(
	item: WorkItem,
	policy: WorkItemReviewPolicy | undefined,
	actor: { type: string },
) {
	policy = normalizeWorkReviewPolicy(policy);
	const current = normalizeWorkReviewPolicy(item.reviewPolicy);
	if (policy === undefined || policy === current) return;
	if (item.handedInAt || item.reviewOfWorkItemId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Review policy is fixed after hand-in",
		);
	if (
		actor.type !== "user" &&
		policyOrder.indexOf(policy) < policyOrder.indexOf(current)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only a person can lower the review policy",
		);
}

const reviewDue = (at: string, checks: RunnerChecks) =>
	new Date(Date.parse(at) + checks.deadlineHours * 3_600_000).toISOString();

type ReviewStep = "check" | "fix";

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

function reviewRoundCap(item: WorkItem) {
	const cap = item.metadata?.reviewMaxRounds;
	return typeof cap === "number" ? cap : defaultRunnerChecks.maxRounds;
}

/** A finding posted on the original Work. Its id is how later checks refer to it. */
type ReviewFinding = {
	id: string;
	text: string;
	round: number;
	/** Existed before this Work: noted on it, not a reason to fail it. */
	preExisting?: boolean;
};

const findingKey = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

const PRE_EXISTING_TAG = /^\s*\[?\s*pre-?existing\s*\]?\s*[:\-–]?\s*/i;
const FINDING_REF = /^\s*\[?\s*(F\d{1,3})\s*\]?(?=[\s:\-–]|$)\s*[:\-–]?\s*/i;

export function postedReviewFindings(
	item: Pick<WorkItem, "metadata">,
): ReviewFinding[] {
	const list = item.metadata?.reviewFindings;
	return Array.isArray(list)
		? list.flatMap((f) =>
				isRecord(f) &&
				typeof f.id === "string" &&
				typeof f.text === "string" &&
				typeof f.round === "number"
					? [
							{
								id: f.id,
								text: f.text,
								round: f.round,
								...(f.preExisting === true ? { preExisting: true } : {}),
							},
						]
					: [],
			)
		: [];
}

/**
 * Sort a check's findings against what is already posted on the original.
 * A finding that names a posted id (F2) or repeats its text points at that
 * finding and is never posted again. "[pre-existing]" findings are only noted.
 */
function classifyReviewFindings(
	findings: readonly string[],
	posted: readonly ReviewFinding[],
	round: number,
	evidence?: string,
) {
	const fresh: ReviewFinding[] = [];
	const preExisting: ReviewFinding[] = [];
	const stillOpen: ReviewFinding[] = [];
	const seen = new Set<string>();
	let next = Math.max(0, ...posted.map((f) => Number(f.id.slice(1)) || 0)) + 1;
	for (const raw of findings) {
		let text = raw;
		let pre = false;
		let ref: string | undefined;
		for (let i = 0; i < 2; i++) {
			if (PRE_EXISTING_TAG.test(text)) {
				pre = true;
				text = text.replace(PRE_EXISTING_TAG, "");
			}
			const match = FINDING_REF.exec(text);
			if (match) {
				ref = match[1]!.toUpperCase();
				text = text.replace(FINDING_REF, "");
			}
		}
		text = text.trim();
		const prior =
			posted.find((f) => f.id === ref) ??
			(text
				? posted.find((f) => findingKey(f.text) === findingKey(text))
				: undefined);
		if (prior) {
			if (!prior.preExisting && !seen.has(prior.id)) stillOpen.push(prior);
			seen.add(prior.id);
			continue;
		}
		// A bare id that names nothing posted says nothing; the verdict's
		// evidence is what the check actually found.
		text ||= ref ? (evidence?.trim() ?? "") : raw.trim();
		const key = findingKey(text);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		const finding: ReviewFinding = {
			id: `F${next++}`,
			text: text.slice(0, 600),
			round,
			...(pre ? { preExisting: true } : {}),
		};
		(pre ? preExisting : fresh).push(finding);
	}
	return { fresh, preExisting, stillOpen };
}

/**
 * The exact version of a delivered result: its commits, or the Attempt that
 * delivered it when the result is not code (a document, an operation).
 */
function resultVersionOf(attempt: WorkAttempt): string {
	const commits = [...deliveredCommits(attempt)].sort();
	return commits.length
		? `commits ${commits.join(", ")}`
		: `attempt ${attempt.id}`;
}

function deliveredCommits(attempt: WorkAttempt): Set<string> {
	const meta = attempt.metadata;
	const settlement = WorkAttemptSettlementSchema.safeParse(meta?.settlement);
	const commits = new Set<string>(
		settlement.success ? workSettlementCommits(settlement.data) : [],
	);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (typeof lane.commitSha === "string") commits.add(lane.commitSha);
	if (Array.isArray(lane.existingCommits))
		for (const sha of lane.existingCommits)
			if (typeof sha === "string") commits.add(sha);
	return commits;
}

const textOf = (value: unknown, max: number) =>
	typeof value === "string" && value.trim()
		? value.trim().slice(0, max)
		: undefined;

export function settlementVerification(
	laneResult: unknown,
	submittedRefs: string[] = [],
) {
	const refs = isRecord(laneResult) ? laneResult.evidenceRefs : undefined;
	const declaredRefs = Array.isArray(refs)
		? refs.flatMap((ref) => textOf(ref, 2000) ?? [])
		: [];
	const evidenceRefs = [...new Set([...submittedRefs, ...declaredRefs])].slice(
		0,
		30,
	);
	return {
		verification: {
			method: evidenceRefs.length ? "self" : "none",
			evidenceRefs,
		},
	};
}

async function submittedVerificationRefs(
	db: DbQueryClient,
	attempt: Pick<WorkAttempt, "orgId" | "workItemId" | "id">,
) {
	const evidence = coreTable(db, d1WorkEvidence);
	const rows = await db
		.select({ id: evidence.id })
		.from(evidence)
		.where(
			and(
				eq(evidence.orgId, attempt.orgId),
				eq(evidence.workItemId, attempt.workItemId),
				eq(evidence.attemptId, attempt.id),
				eq(evidence.claimKey, "verification"),
				inArray(evidence.disposition, ["pending", "accepted"]),
			),
		)
		.orderBy(desc(evidence.submittedAt), desc(evidence.id))
		.limit(30);
	return rows.map(({ id }) => id);
}

const futureTime = (value: unknown) => {
	const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
};

/**
 * Owner-only steps (Save and test, a person's chat turn, a workspace grant)
 * are evidence a check can judge but never repeat: the owner reports them,
 * and the check confirms each claim through records it can read.
 */
const OWNER_EVIDENCE_RULE = `Owner evidence: the organization's owner or an admin, or the Work's accountable owner, may run steps that only they can do (for example Settings > Providers Save and test, a chat turn in their signed-in Tedix OS session, or a workspace grant) and post what happened as a comment or evidence on the original Work or this Check. Read comment text with \`tedix code 'async () => await work.list_work_item_events({ id: "<work id>", limit: 100, detail: "full" })' --json\` (events[].payload.summary); \`tedix work events\` leaves it out. Confirm each claim with records you can read yourself: ledger rows by id through org.get_billing_ledger, gateway or Worker log entries, runner-policy revisions through dispatcher.list_runner_policy_revisions, and a chat turn's status, model and reply by id through home.read_workspace_chat_turn. When the owner's report and what you confirmed together meet the outcome, return pass and begin "evidence" with "Verified from owner evidence:", saying what the owner did and what you confirmed. Never say you did the owner's step yourself. Do not return cannot_judge only because you cannot repeat an owner-only step; name the claim you could not confirm instead.`;

/** How a check verifies live, with the same tools as the session that did the Work. */
const CHECK_PLAYBOOK = `How to verify (you have the same tools, access and approvals as the session that did the Work):
- Logs: from the repository root run \`bun run logs -- --service <worker> --needle <text> --since 20m\` (\`--gateway\` for grants, sessions, approvals and audit; \`--trace <id>\` for a Cloudflare trace).
- Production data: read-only queries through the Tedix CLI or MCP Code Mode with \`-w connect\`; read Work, comments and evidence the same way.
- Tedix OS pages: from the repository root, \`bun apps/os/scripts/check-workspace-view.ts --computers <dir>\` opens Computers, Limits and Usage read-only under your own agent session, with no sign-in, and saves screenshots; \`--work <id>\` opens All work and one Work Item (docs/public/agent-guide.md lists every page it can open). Compare them with the before screenshots the original run recorded as \`ui_baseline\` evidence: \`--baselines <original Work id> <dir>\` saves those.
- Other UI: drive a browser against the Tedix OS web app of the organization (headless Playwright for proof; close what you open).
- Evidence: read the original Work's evidence and comments, including anything its accountable owner posted after this Check opened.
- ${OWNER_EVIDENCE_RULE}
- Code: \`bun install\` if packages are missing, then the focused type-check and test for the change.
Never end with "someone else should check". If something other than a deploy is missing (access, an ability, or time for data to build up), return cannot_judge and say in missing exactly what is missing and from when it can be judged; the owner decides and can run this check again. If an ability is truly missing, file it as a Work Item and name it in missingCapability.`;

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

/** What the reviewer needs from the original's recorded evidence, so it need not reach for live access. */
function originalEvidence(attempt: WorkAttempt): string {
	const meta = attempt.metadata;
	const lines: string[] = [];
	const commits = deliveredCommits(attempt);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (commits.size)
		lines.push(`Commits: ${[...commits].slice(0, 10).join(", ")}`);
	if (isRecord(lane.repositoryProof)) {
		const p = lane.repositoryProof;
		lines.push(
			`CI run: ${String(p.repository)} run ${String(p.runId)} (${String(p.workflowName)}) at ${String(p.commitSha)}`,
		);
	}
	const deployment = isRecord(meta?.repositoryLifecycle)
		? meta.repositoryLifecycle.deployment
		: undefined;
	if (isRecord(deployment) && deployment.status === "deployed")
		lines.push(
			`Deploy: ${String(deployment.surface)} at ${String(deployment.revision)} (${String(deployment.evidenceRef)})`,
		);
	if (Array.isArray(lane.evidenceRefs) && lane.evidenceRefs.length)
		lines.push(
			`Evidence refs: ${lane.evidenceRefs
				.filter((r) => typeof r === "string")
				.slice(0, 30)
				.join(", ")}`,
		);
	const unverified = textOf(lane.unverified, 1000);
	if (unverified)
		lines.push(`Not confirmed by the original run: ${unverified}`);
	return lines.length
		? `\n\nRecorded evidence from the original run:\n${lines.join("\n")}`
		: "";
}

const sessionOf = (attempt: WorkAttempt) => ({
	sessionId: attempt.executorSessionId,
	sessionKey: attempt.externalSessionKey,
});

/**
 * Independence is a different session (a fresh context), not a different
 * runner identity: one identity can cover every model on a machine, and an
 * organization with one runner must still be able to review its own Work.
 */
export function isReviewExcludedSession(
	item: Pick<WorkItem, "metadata">,
	executor: { sessionId?: string | null; sessionKey?: string | null },
): boolean {
	const m = item.metadata;
	return (
		(!!executor.sessionId &&
			m?.reviewExcludedSessionId === executor.sessionId) ||
		(!!executor.sessionKey &&
			m?.reviewExcludedSessionKey === executor.sessionKey)
	);
}

export function reviewEvent(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt?: WorkAttempt;
		reviewedAttemptId?: string | null;
		actorId?: string;
		/** Recorded by Tedix itself, not by a person or an Attempt. */
		system?: true;
		event: string;
		at: string;
		after: SQL;
		payload: Record<string, JsonValue>;
		changesItem?: false | "matched";
	},
) {
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	const attempts = coreTable(db, d1WorkAttempts);
	const { item, attempt, event, at, after, payload } = params;
	const payloadJson = jsonParameter(db, {
		...payload,
		projectId: item.projectId,
		sourceAttemptId: attempt?.id ?? null,
		workItemVersion: item.version + (params.changesItem === false ? 0 : 1),
	});
	const eventPayload =
		params.changesItem !== "matched"
			? payloadJson
			: coreStore(db) === "postgres"
				? sql`(${payloadJson} || jsonb_build_object('workItemVersion', ${items.version}))`
				: sql`json_set(${payloadJson}, '$.workItemVersion', ${items.version})`;
	const executor = attempt?.executorType;
	const actorType = params.system
		? "system"
		: executor === "human" || !executor
			? "user"
			: executor === "organization"
				? "system"
				: executor;
	return db
		.insert(
			events,
			"id",
			"orgId",
			"workItemId",
			"attemptId",
			"actorType",
			"actorId",
			"actorSessionId",
			"eventType",
			"occurredAt",
			"payload",
		)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					attemptId: (params.reviewedAttemptId
						? sql<string | null>`(SELECT reviewed.id FROM ${attempts} reviewed
								WHERE reviewed.id = ${params.reviewedAttemptId}
									AND reviewed.org_id = ${item.orgId} AND reviewed.work_item_id = ${item.id})`
						: sql<null>`NULL`
					).as("attempt_id"),
					actorType: sql<typeof actorType>`${actorType}`.as("actor_type"),
					actorId: sql<string>`${attempt?.executorId ?? params.actorId}`.as(
						"actor_id",
					),
					actorSessionId: sql<
						string | null
					>`${attempt?.executorSessionId ?? null}`.as("actor_session_id"),
					eventType: sql<string>`${event}`.as("event_type"),
					occurredAt: sql<string>`${at}`.as("occurred_at"),
					payload: sql<Record<string, JsonValue>>`${eventPayload}`.as(
						"payload",
					),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						params.changesItem !== undefined
							? undefined
							: eq(items.version, item.version + 1),
						after,
					),
				),
		);
}

/** True when the original has no open check step. */
function noOpenCheck(db: DbQueryClient, parent: { orgId: string; id: string }) {
	return sql`NOT EXISTS (SELECT 1 FROM work_items open_check
		WHERE open_check.org_id = ${parent.orgId}
		AND open_check.review_of_work_item_id = ${parent.id}
		AND open_check.disposition = 'accepted'
		AND ${jsonRead(db, sql`open_check.metadata`, ["reviewStep"])} = 'check')`;
}

/** Which surface a Check names when it waits for a deploy or release. */
const CHECK_DEPLOY_SURFACES = `Name the surface that must carry the commit: "desktop" when the result needs a stable Tedix for Mac release, "desktop-nightly" when either nightly or stable is acceptable, "cli" when it needs a Tedix CLI release, one Ship surface such as "api", "mcp", "os", "tedi-runtime" or "cms-runtime" when only that deploy proves it, or null when any Ship deploy containing the commit proves it. Ship deploys never end an app release wait; only that app's published release does.`;

/** How every check reports, for any kind of Work (code, documents, operations, sales). */
const CHECK_FINDING_RULES = `How to report:
- Name a class of problem once ("every place that does X"), not each instance.
- A problem that already existed before this Work started is pre-existing: begin that finding with "[pre-existing]". It is posted as a comment on the Work and is not a reason to fail it; pass when everything else is met.
- Never repeat a finding already posted (listed above, if any). If one is still open, give only its id, for example "F2".
- Judge by the organization's rules as currently published on its main line (for code, the main branch's guides and skills; otherwise its published guides and policies), never by rules that this Work added or changed.`;

function checkBrief(
	parent: WorkItem,
	params: {
		waitForDeploy: boolean;
		version?: string;
		priorVersion?: string;
		posted?: readonly ReviewFinding[];
		evidence?: string;
	},
) {
	const round = parent.reviewRound + 1;
	const lines = [
		`Independently verify the accepted outcome and evidence of Work ${parent.id}. Judge from the recorded evidence below and verify the live result yourself. Return a verdict: pass (give the evidence checked), fail (name each unmet part of the contract as a finding), or cannot_judge (say what evidence, access or time is missing).`,
		params.waitForDeploy
			? `Landed but not deployed is not a failed check: no fix can deploy it. If the delivered commits are on the main line and the only unmet part is that they are not live yet, return cannot_judge with blocked {"kind":"deploy","commitSha":"<full delivered commit>","surface":"<surface>"}. ${CHECK_DEPLOY_SURFACES} This check then waits, with no runs, until that surface carries the commit, and runs again on the live result. Use fail only for what a change to the delivered work can fix.`
			: "If deployment is the only missing evidence, return cannot_judge and explain what is missing. This organization does not automatically wait for Ship, so the owner decides.",
	];
	if (params.version)
		lines.push(
			`Check round ${round}. This verdict covers result version: ${params.version}. A verdict applies to this version only; if you return coversVersion, copy it exactly.`,
		);
	if (params.priorVersion)
		lines.push(
			`The last verdict (fail) covered version: ${params.priorVersion}. Check only what changed since then: whether the open findings are resolved and whether the change itself broke something. Do not re-check parts that did not change.`,
		);
	const posted = params.posted ?? [];
	if (posted.length)
		lines.push(
			`Findings already posted on Work ${parent.id}:\n${posted
				.slice(-30)
				.map(
					(f) =>
						`- ${f.id} (round ${f.round}${f.preExisting ? ", pre-existing" : ""}): ${f.text}`,
				)
				.join("\n")}`,
		);
	lines.push(CHECK_FINDING_RULES, CHECK_PLAYBOOK);
	return `${lines.join("\n\n")}${params.evidence ?? ""}`;
}

/** Add the next review or fix to the same transaction as its source settlement. */
function createReviewStep(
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
		/** A check of closed Work: its verdict is recorded and reopens nothing. */
		observe?: boolean;
		detachedFromCheck?: string;
	},
) {
	// A review step is never itself reviewed: its parent is always the original.
	if (parent.reviewOfWorkItemId || parent.metadata?.reviewStep)
		throw new WorkFactoryError(
			"NOT_READY",
			"A review step cannot have its own review",
		);
	const items = coreTable(db, d1WorkItems);
	const { checks } = params;
	const check = params.step === "check";
	const verb = check ? "Check" : params.rethink ? "Rethink" : "Fix";
	const description = check
		? checkBrief(parent, { ...params, waitForDeploy: checks.waitForDeploy })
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
					id: sql<string>`${params.id}`.as("id"),
					orgId: items.orgId,
					title: sql<string>`${title}`.as("title"),
					description: sql<string>`${description.slice(0, 10_000)}`.as(
						"description",
					),
					disposition: sql<"accepted">`'accepted'`.as("disposition"),
					workKind: sql<
						WorkItem["workKind"]
					>`${check ? "research" : parent.workKind}`.as("work_kind"),
					riskLevel:
						sql<WorkItemRiskLevel>`${check ? "low" : parent.riskLevel}`.as(
							"risk_level",
						),
					reviewPolicy: sql<"none">`'none'`.as("review_policy"),
					acceptanceContract: sql<
						WorkItem["acceptanceContract"]
					>`${jsonParameter(db, { version: 1, doneLooksLike })}`.as(
						"acceptance_contract",
					),
					requiredCapabilities: sql<
						string[]
					>`${jsonParameter(db, parent.requiredCapabilities)}`.as(
						"required_capabilities",
					),
					requiredAuthorities: sql<
						string[]
					>`${check ? jsonParameter(db, []) : items.requiredAuthorities}`.as(
						"required_authorities",
					),
					admissionSpecRevision: sql<string>`${params.id}`.as(
						"admission_spec_revision",
					),
					priority: items.priority,
					accountableOwnerType: items.accountableOwnerType,
					accountableOwnerId: items.accountableOwnerId,
					stewardType: items.stewardType,
					stewardId: items.stewardId,
					objectiveId: items.objectiveId,
					workClass: items.workClass,
					purposeExceptionExpiresAt: items.purposeExceptionExpiresAt,
					projectId: items.projectId,
					parentWorkItemId: items.id,
					executorType: sql<
						WorkItem["executorType"]
					>`${check ? "external_agent" : parent.executorType}`.as(
						"executor_type",
					),
					executorId: sql<
						string | null
					>`${check ? "any-local" : parent.executorId}`.as("executor_id"),
					// A Check is always offered to a runner; only a Fix waiting on the
					// owner's decision is held, and it says so.
					dispatchState: sql<
						"held" | "ready"
					>`${params.hold && !check ? "held" : "ready"}`.as("dispatch_state"),
					reviewOfWorkItemId: params.detachedFromCheck
						? sql<null>`NULL`.as("review_of_work_item_id")
						: items.id,
					deadline: sql<string>`${reviewDue(params.at, checks)}`.as("deadline"),
					metadata: sql<Record<string, JsonValue>>`${jsonParameter(db, {
						...labels,
						reviewStep: params.step,
						...(params.detachedFromCheck
							? { sourceCheckWorkItemId: params.detachedFromCheck }
							: {}),
						...(params.observe ? { reviewMode: "observe" } : {}),
						reviewExcludedSessionId: params.excludedSession?.sessionId ?? null,
						reviewExcludedSessionKey:
							params.excludedSession?.sessionKey ?? null,
						reviewExcludedLane: checks.differentModel
							? (params.excludedLane ?? null)
							: null,
						...(check && params.version
							? { reviewVersion: params.version }
							: {}),
						...(params.rethink ? { reviewRethink: true } : {}),
						...(params.hold && !check
							? {
									laneDispatch: {
										reason:
											"Waits for the accountable owner to decide after the Check following a rethink failed.",
									},
								}
							: {}),
					})}`.as("metadata"),
					createdAt: sql<string>`${params.at}`.as("created_at"),
					updatedAt: sql<string>`${params.at}`.as("updated_at"),
					acceptedAt: sql<string>`${params.at}`.as("accepted_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, parent.orgId),
						eq(items.id, parent.id),
						params.after,
						// One open check per original: a second hand-in, policy change or
						// backfill racing the first adds nothing.
						check ? noOpenCheck(db, parent) : undefined,
					),
				),
		);
}

async function latestReviewDelivery(db: DbQueryClient, parent: WorkItem) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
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
			AND ${jsonRead(db, sql`fix.metadata`, ["reviewStep"])} = 'fix'
		) deliveries`)
		.crossJoin(attempts)
		.where(
			and(
				eq(attempts.id, sql`deliveries.attempt_id`),
				eq(attempts.orgId, parent.orgId),
				inArray(attempts.outcome, ["succeeded", "landed_unverified"]),
			),
		)
		.orderBy(desc(attempts.finishedAt), desc(attempts.id))
		.limit(1);
	return delivery;
}

/**
 * Whether an owner can close this Work as landed: its commits are on main
 * (`landedAt`) or its latest landing was never confirmed, no approval
 * waits on a person and no Check is open on it.
 */
async function closableLandedWork(db: DbQueryClient, item: WorkItem) {
	if (item.metadata?.reviewStep === "check") return false;
	if (item.handedInAt && workReviewPolicy(item) === "approval") return false;
	const items = coreTable(db, d1WorkItems);
	if (item.reviewWorkItemId) {
		const [open] = await db
			.select({ id: items.id })
			.from(items)
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.reviewWorkItemId),
					eq(items.disposition, "accepted"),
					sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
				),
			)
			.limit(1);
		if (open) return false;
	}
	if (item.landedAt) return true;
	const [held] = await db
		.select({
			landed:
				sql<unknown>`${landedAndUnverified(db, items.orgId, items.id)}`.as(
					"landed_unverified",
				),
		})
		.from(items)
		.where(and(eq(items.orgId, item.orgId), eq(items.id, item.id)))
		.limit(1);
	return !!held?.landed;
}

/** Owner/admin closeout of landed Work with no Check or approval pending. */
async function closeLandedWork(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	note: string,
	at: string,
): Promise<WorkItem> {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const completionId = crypto.randomUUID();
	const after = sql`${jsonRead(db, items.metadata, ["reviewCompletionId"])} = ${completionId}`;
	const target = and(eq(items.orgId, item.orgId), eq(items.id, item.id));
	const [completed] = await db.batch([
		db
			.update(items)
			.set({
				disposition: "completed",
				completedAt: at,
				dispatchState: "held",
				// An open Fix stays open as its own Work.
				reviewWorkItemId: null,
				reviewDueAt: null,
				metadata: jsonWrite(
					db,
					items.metadata,
					["reviewCompletionId"],
					completionId,
				),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(
				and(
					target,
					eq(items.disposition, "accepted"),
					eq(items.version, item.version),
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			actorId,
			at,
			after,
			changesItem: "matched",
			event: "work.completed",
			payload: {
				reason: note,
				completion: "landed_closeout",
				requestedWorkItemId: item.id,
				...settlementVerification(undefined),
			},
		}),
		db.insert(comments).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					authorType: sql<"user">`'user'`.as("author_type"),
					authorId: sql<string>`${actorId}`.as("author_id"),
					body: sql<string>`${note}`.as("body"),
					createdAt: sql<string>`${at}`.as("created_at"),
				})
				.from(items)
				.where(and(target, after)),
		),
	]);
	if (!completed.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed while completion was evaluated",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

/** Complete a pending Check and its linked delivery as a human decision. */
export async function completeCheckedWork(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	note: string,
	at: string,
): Promise<WorkItem> {
	note = note.trim();
	if (!note)
		throw new WorkFactoryError(
			"NOT_READY",
			"Add a note to complete checked Work",
		);
	if (containsCardSecret(note)) throw new Error(CARD_SECRET_MESSAGE);
	if (item.disposition === "completed" && item.metadata?.reviewCompletionId)
		return item;
	if (item.disposition !== "accepted")
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is not waiting for an independent Check",
		);
	if (!workCompletionNeedsCheckNote(item)) {
		// Landed Work no Check or approval waits on, including a landed Fix and
		// Work held by a landed Attempt nothing confirmed, closes with a note.
		if (!(await closableLandedWork(db, item)))
			throw new WorkFactoryError(
				"NOT_READY",
				"Work is not waiting for an independent Check",
			);
		return closeLandedWork(db, item, actorId, note, at);
	}

	const check = item.metadata?.reviewStep === "check";
	const originalId = check
		? (item.reviewOfWorkItemId ?? item.parentWorkItemId)
		: null;
	const original = originalId
		? await getScopedWorkItem(db, item.orgId, originalId)
		: undefined;
	const primary =
		original?.disposition === "accepted" &&
		original.reviewWorkItemId === item.id &&
		workCompletionNeedsCheckNote(original)
			? original
			: item;
	const relatedId = primary.id !== item.id ? item.id : primary.reviewWorkItemId;
	const related = relatedId
		? await getScopedWorkItem(db, item.orgId, relatedId)
		: undefined;
	const step =
		related?.disposition === "accepted" &&
		related.reviewOfWorkItemId === primary.id
			? related
			: undefined;
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const completionId = crypto.randomUUID();
	const after = sql`${jsonRead(db, items.metadata, ["reviewCompletionId"])} = ${completionId}`;
	const inOrg = (target: WorkItem) =>
		and(eq(items.orgId, item.orgId), eq(items.id, target.id));
	const cancelsFix = (target: WorkItem) =>
		target.metadata?.reviewStep === "fix";
	const update = (target: WorkItem, fence: SQL | undefined) =>
		db
			.update(items)
			.set({
				...(cancelsFix(target)
					? { disposition: "cancelled" as const, cancelledAt: at }
					: { disposition: "completed" as const, completedAt: at }),
				dispatchState: "held",
				reviewDueAt: null,
				reviewWorkItemId: null,
				metadata: jsonWrite(
					db,
					items.metadata,
					["reviewCompletionId"],
					completionId,
				),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(and(inOrg(target), eq(items.disposition, "accepted"), fence))
			.returning({ id: items.id });
	const record = (target: WorkItem) =>
		[
			reviewEvent(db, {
				item: target,
				actorId,
				at,
				after,
				changesItem: "matched",
				event: cancelsFix(target) ? "work.cancelled" : "work.completed",
				payload: {
					reason: note,
					completion: "review_override",
					requestedWorkItemId: item.id,
					...settlementVerification(undefined),
				},
			}),
			db.insert(comments).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"user">`'user'`.as("author_type"),
						authorId: sql<string>`${actorId}`.as("author_id"),
						body: sql<string>`${note}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(and(inOrg(target), after)),
			),
		] as const;
	const [completed] = await db.batch([
		update(primary, eq(items.version, primary.version)),
		...record(primary),
		...(step
			? [
					update(
						step,
						sql`EXISTS (
						SELECT 1 FROM ${items} WHERE ${inOrg(primary)} AND ${after}
					)`,
					),
					...record(step),
				]
			: []),
	]);
	if (!completed.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed while completion was evaluated",
		);
	announceCommittedWorkItemChange(item.orgId, primary.id);
	if (step) announceCommittedWorkItemChange(item.orgId, step.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

export function awaitsEscalatedReviewDecision(item: WorkItem) {
	const policy = workReviewPolicy(item);
	return (
		item.disposition === "accepted" &&
		item.handedInAt &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep &&
		policy === "check" &&
		item.reviewRound > reviewRoundCap(item) &&
		(!item.reviewWorkItemId ||
			item.reviewWorkItemId !== item.metadata?.reviewExtraCheckId)
	);
}

export async function decideEscalatedWorkReview(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	decision: { action: "close" | "recheck"; reason: string },
	at: string,
) {
	if (
		item.accountableOwnerType !== "user" ||
		item.accountableOwnerId !== actorId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only the accountable owner can decide",
		);
	if (!awaitsEscalatedReviewDecision(item))
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is not waiting for an escalated review decision",
		);

	const checks = await getRunnerChecks(db, item.orgId);
	const pending = item.reviewWorkItemId
		? await getScopedWorkItem(db, item.orgId, item.reviewWorkItemId)
		: undefined;
	if (
		pending &&
		(pending.reviewOfWorkItemId !== item.id ||
			pending.metadata?.reviewStep !== "fix" ||
			(pending.disposition !== "completed" &&
				pending.disposition !== "cancelled" &&
				(pending.disposition !== "accepted" ||
					pending.dispatchState !== "held")))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Wait for the current review or fix to finish",
		);
	const heldFix = pending?.disposition === "accepted" ? pending : undefined;

	const recheck = decision.action === "recheck";
	const delivery = recheck ? await latestReviewDelivery(db, item) : undefined;
	if (recheck && !delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The delivery Attempt could not be found",
		);

	const version = delivery ? resultVersionOf(delivery) : undefined;
	const lastVerdict = item.metadata?.reviewLastVerdict;
	const priorVersion = isRecord(lastVerdict)
		? textOf(lastVerdict.version, 1000)
		: undefined;
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const decisionId = crypto.randomUUID();
	const checkId = recheck ? decisionId : null;
	const noActiveAttempt = (workItemId: string) => sql`NOT EXISTS (
		SELECT 1 FROM ${attempts}
		WHERE ${and(
			eq(attempts.orgId, item.orgId),
			eq(attempts.workItemId, workItemId),
			inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
			sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
		)}
	)`;
	const changed = sql`${jsonRead(db, items.metadata, ["reviewOwnerDecisionId"])} = ${decisionId}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				disposition: recheck ? "accepted" : "completed",
				completedAt: recheck ? null : at,
				reviewWorkItemId: checkId,
				reviewDueAt: recheck ? reviewDue(at, checks) : null,
				metadata: {
					...item.metadata,
					reviewOwnerDecisionId: decisionId,
					reviewExtraCheckId: checkId,
				},
				updatedAt: at,
				version: item.version + 1,
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, item.version),
					noOpenCheck(db, item),
					noActiveAttempt(item.id),
					heldFix
						? sql`EXISTS (
				SELECT 1 FROM ${items} fix
				WHERE fix.org_id = ${item.orgId} AND fix.id = ${heldFix.id}
				AND fix.version = ${heldFix.version} AND fix.dispatch_state = 'held'
				AND ${noActiveAttempt(heldFix.id)}
			)`
						: undefined,
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			actorId,
			at,
			after: changed,
			event: recheck ? "work.review_queued" : "work.completed",
			payload: {
				ownerDecision: decision.action,
				reason: decision.reason,
				reviewRound: item.reviewRound,
				reviewWorkItemId: checkId,
				deliveryAttemptId: delivery?.id ?? null,
				cancelledFixWorkItemId: heldFix?.id ?? null,
			},
		}),
		...(checkId && delivery
			? [
					createReviewStep(db, item, {
						checks,
						id: checkId,
						step: "check",
						at,
						after: changed,
						excludedSession: sessionOf(delivery),
						excludedLane:
							delivery.executorType === "external_agent"
								? (delivery.executorId ?? undefined)
								: undefined,
						version,
						priorVersion: priorVersion === version ? undefined : priorVersion,
						posted: postedReviewFindings(item),
						evidence: originalEvidence(delivery),
					}),
				]
			: []),
		...(heldFix
			? [
					db
						.update(items)
						.set({
							disposition: "cancelled",
							cancelledAt: at,
							updatedAt: at,
							version: heldFix.version + 1,
							metadata: jsonWrite(
								db,
								items.metadata,
								["reviewOwnerDecisionId"],
								decisionId,
							),
						})
						.where(
							and(
								eq(items.orgId, item.orgId),
								eq(items.id, heldFix.id),
								eq(items.version, heldFix.version),
								sql`EXISTS (SELECT 1 FROM ${items} WHERE ${items.orgId} = ${item.orgId}
					AND ${items.id} = ${item.id} AND ${changed})`,
							),
						),
					reviewEvent(db, {
						item: heldFix,
						actorId,
						at,
						after: changed,
						event: "work.cancelled",
						payload: { reason: decision.reason, sourceWorkItemId: item.id },
					}),
				]
			: []),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed or has an active Attempt or Check",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	if (checkId) announceCommittedWorkItemChange(item.orgId, checkId);
	if (heldFix) announceCommittedWorkItemChange(item.orgId, heldFix.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

/** Offer a fresh observation of a closed delivery, keeping its closeout intact. */
export async function openHistoricalWorkCheck(
	db: DbQueryClient,
	source: WorkItem,
	actorId: string,
	at: string,
	reason?: string,
) {
	const checks = await getRunnerChecks(db, source.orgId);
	const items = coreTable(db, d1WorkItems);
	if (source.disposition !== "completed" && source.disposition !== "cancelled")
		throw new WorkFactoryError(
			"NOT_READY",
			"Historical Checks require closed Work",
		);
	const parent =
		source.reviewOfWorkItemId && source.metadata?.reviewStep === "check"
			? await getScopedWorkItem(db, source.orgId, source.reviewOfWorkItemId)
			: source;
	if (
		parent.disposition !== "completed" ||
		parent.reviewOfWorkItemId ||
		parent.metadata?.reviewStep ||
		!parent.handedInAttemptId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Historical Checks require a completed delivery",
		);

	const delivery = await latestReviewDelivery(db, parent);
	if (!delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The completed delivery Attempt could not be found",
		);

	const id = crypto.randomUUID();
	const [opened] = await db.batch([
		createReviewStep(db, parent, {
			checks,
			id,
			step: "check",
			at,
			after: sql`${items.version} = ${parent.version} AND ${items.disposition} = 'completed'`,
			observe: true,
			version: resultVersionOf(delivery),
			evidence: originalEvidence(delivery),
			excludedSession: sessionOf(delivery),
			posted: postedReviewFindings(parent),
		}).returning({ id: items.id }),
		reviewEvent(db, {
			item: parent,
			actorId,
			event: "work.historical_check_opened",
			at,
			changesItem: false,
			after: sql`EXISTS (SELECT 1 FROM ${items} check_item WHERE check_item.id = ${id} AND check_item.org_id = ${parent.orgId})`,
			payload: {
				checkWorkItemId: id,
				sourceWorkItemId: source.id,
				deliveryAttemptId: delivery.id,
				...(reason ? { reason } : {}),
			},
		}),
	]);
	if (opened.length) {
		announceCommittedWorkItemChange(parent.orgId, parent.id);
		announceCommittedWorkItemChange(parent.orgId, id);
		return getScopedWorkItem(db, parent.orgId, id);
	}

	const [existing] = await db
		.select({ id: items.id })
		.from(items)
		.where(
			and(
				eq(items.orgId, parent.orgId),
				eq(items.parentWorkItemId, parent.id),
				eq(items.reviewOfWorkItemId, parent.id),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
			),
		)
		.limit(1);
	if (existing) return getScopedWorkItem(db, parent.orgId, existing.id);
	throw new WorkFactoryError(
		"NOT_READY",
		"The delivery changed or already has an open Check",
	);
}

function checkRunComment(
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
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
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

async function failedCheckRunStatements(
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
	const attempts = coreTable(db, d1WorkAttempts);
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
	const items = coreTable(db, d1WorkItems);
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
									reason:
										"The Check ended twice without a verdict. Requeue it, or let the review deadline complete low and medium risk Work.",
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
	const items = coreTable(db, d1WorkItems);
	const target = wait.kind === "person" ? wait.target : null;
	const interactionId = target ? crypto.randomUUID() : null;
	const question = wait.kind === "person" ? wait.question.slice(0, 900) : "";
	const detail =
		wait.kind === "deploy"
			? deployWaitDetail(wait.commitSha, wait.surface)
			: `Waiting for the verification delegate to confirm the prerequisite: ${question}`;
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
		...(interactionId && target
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
							sql`${jsonRead(db, items.metadata, ["runBlock", "interactionId"])} = ${interactionId}`,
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
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const columns = {
		id: items.id,
		version: items.version,
		description: items.description,
		metadata: items.metadata,
	};
	const openCheck = and(
		eq(items.orgId, params.orgId),
		eq(items.disposition, "accepted"),
		sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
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
async function cannotJudgeStatements(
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
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const deploy = checks.waitForDeploy ? verdict.deploy : undefined;
	const capability = verdict.missingCapability;
	const missing =
		verdict.missing ??
		(verdict.deploy
			? `deployment evidence for ${verdict.deploy.commitSha}`
			: "the evidence or access needed");
	const target = deploy ? null : await workVerificationTarget(db, check);
	const prerequisite = `The independent Check could not judge: ${missing}${capability ? ` (needs ${capability})` : ""}.`;
	const statements = waitCheckStatements(db, {
		check,
		wait: deploy
			? { kind: "deploy", ...deploy }
			: {
					kind: "person",
					target,
					question: `${prerequisite} Reply with evidence once the prerequisite is in place so the Check of “${parent.title}” can run again. ${ownerEvidenceHint(parent)}`,
				},
		startedAt: attempt.startedAt,
		at,
		fence: winner,
	});
	const note = deploy
		? `The independent Check waits for Ship to deploy ${deploy.commitSha} and runs again then.${verdict.missing ? ` ${verdict.missing}` : ""}`
		: `${prerequisite} ${target ? `Check ${check.id} is waiting for verification from ${target.type} ${target.id}.` : `Check ${check.id} is held because no verification delegate is configured.`} ${ownerEvidenceHint(parent)}`;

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

/** The one-line reason an escalated hand-in shows on its item. */
function reviewReasonComment(
	db: DbQueryClient,
	params: { item: WorkItem; attempt: WorkAttempt; at: string; body: string },
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const { item, attempt, at } = params;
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
					id: sql<string>`${`${attempt.id}:review-level`}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					authorType: sql<"system">`'system'`.as("author_type"),
					body: sql<string>`${params.body.slice(0, 500)}`.as("body"),
					createdAt: sql<string>`${at}`.as("created_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version + 1),
						sql`handed_in_attempt_id = ${attempt.id}`,
					),
				),
		)
		.onConflictDoNothing();
}

export async function buildHandInStatements(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt: WorkAttempt;
		outcome: WorkAttemptOutcome;
		at: string;
		winner: SQL;
		summary?: string;
		laneResult?: JsonValue;
		/** The level chosen from the result, with its one-line reason. */
		review?: HandInReview;
		checks: RunnerChecks;
		ownerCompletionAuthorized?: boolean;
	},
): Promise<{ statements: BatchItem<"sqlite">[]; passParent?: WorkItem }> {
	const { item, attempt, outcome, at, winner, checks } = params;
	if (item.disposition !== "accepted" && item.metadata?.reviewCompletionId)
		return { statements: [] };
	const items = coreTable(db, d1WorkItems);
	const succeeded = outcome === "succeeded" || outcome === "landed_unverified";
	const check = item.metadata?.reviewStep === "check";
	const reviewOf =
		item.reviewOfWorkItemId ?? (check ? item.parentWorkItemId : null);
	// The verdict, not the run outcome, decides a check. A run that crashed,
	// timed out or returned no verdict is a failed run only.
	const verdict =
		check && outcome === "succeeded"
			? reviewVerdictOf(params.laneResult, item.metadata?.reviewVersion)
			: undefined;
	// Findings are judged against what is already posted on the original.
	const original =
		check && reviewOf
			? await getScopedWorkItem(db, item.orgId, reviewOf).catch(
					(error: unknown) => {
						if (error instanceof WorkFactoryError && error.code === "NOT_FOUND")
							return undefined;
						throw error;
					},
				)
			: undefined;
	const posted = original ? postedReviewFindings(original) : [];
	const sorted =
		original && verdict && verdict.verdict !== "cannot_judge"
			? classifyReviewFindings(
					verdict.findings,
					posted,
					original.reviewRound + 1,
					verdict.evidence,
				)
			: undefined;
	const fixSucceeded = !check && succeeded;
	const reviewPassed = verdict?.verdict === "pass";
	const reviewFailed = verdict?.verdict === "fail";
	// A check of closed Work only records its verdict.
	const observe = check && item.metadata?.reviewMode === "observe";
	const detached =
		!original ||
		original.disposition !== "accepted" ||
		original.reviewWorkItemId !== item.id;
	const statements: BatchItem<"sqlite">[] = [];
	if (
		succeeded &&
		(!check ||
			(verdict &&
				(verdict.verdict !== "cannot_judge" || observe || detached))) &&
		!item.handedInAt &&
		item.disposition === "accepted"
	) {
		// A review step is never itself reviewed.
		const policy = check || reviewOf ? "none" : workReviewPolicy(item);
		const ownerCloseout =
			policy === "none" &&
			!check &&
			!reviewOf &&
			!params.ownerCompletionAuthorized
				? ownerOnlyCompletionProblem(item, checks)
				: undefined;
		const completes = policy === "none" && !ownerCloseout;
		const verification =
			completes && outcome === "succeeded"
				? settlementVerification(
						params.laneResult,
						await submittedVerificationRefs(db, attempt),
					)
				: settlementVerification(undefined);
		const needsCheck = policy === "check";
		const stepId = needsCheck ? crypto.randomUUID() : null;
		const reviewerId =
			policy === "approval"
				? item.reviewerType === "user"
					? item.reviewerId
					: item.accountableOwnerType === "user"
						? item.accountableOwnerId
						: null
				: null;
		if (policy === "approval" && !reviewerId)
			throw new WorkFactoryError(
				"NOT_READY",
				"Name a person as the accountable owner before handing in Work that requires approval",
			);
		statements.push(
			db
				.update(items)
				.set({
					reviewPolicy: policy,
					handedInAt: ownerCloseout ? null : at,
					handedInAttemptId: ownerCloseout ? null : attempt.id,
					reviewWorkItemId: completes ? null : stepId,
					reviewDueAt:
						completes || ownerCloseout ? null : reviewDue(at, checks),
					reviewerType: reviewerId ? "user" : null,
					reviewerId,
					disposition: completes ? "completed" : "accepted",
					completedAt: completes ? at : null,
					dispatchState: "held",
					...(verdict || needsCheck
						? {
								metadata: {
									...item.metadata,
									...(verdict ? { reviewVerdict: verdict } : {}),
									...(needsCheck ? { reviewMaxRounds: checks.maxRounds } : {}),
								},
							}
						: {}),
					version: sql`${items.version} + 1`,
					updatedAt: at,
				})
				.where(
					and(
						eq(items.id, item.id),
						eq(items.orgId, item.orgId),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
						isNull(items.handedInAt),
						winner,
					),
				),
		);
		statements.push(
			reviewEvent(db, {
				item,
				attempt,
				at,
				event: ownerCloseout
					? "work.completion_required"
					: completes
						? "work.completed"
						: "work.handed_in",
				after: ownerCloseout
					? winner
					: sql`handed_in_attempt_id = ${attempt.id}`,
				payload: {
					...(ownerCloseout ? { reason: ownerCloseout } : {}),
					reviewPolicy: policy,
					reviewWorkItemId: stepId,
					...(verdict ? { verdict: verdict.verdict } : {}),
					...(params.review
						? {
								reviewReason: params.review.reason,
								reviewEvidence: params.review.evidence,
								unverifiedRounds: params.review.unverifiedRounds,
							}
						: {}),
					...(completes ? verification : {}),
				},
			}),
		);
		if (params.review && (policy === "approval" || needsCheck))
			statements.push(
				reviewReasonComment(db, {
					item,
					attempt,
					at,
					body: `${policy === "approval" ? "Needs approval" : "Sent to an independent check"}: ${params.review.reason}`,
				}),
			);
		if (stepId)
			statements.push(
				createReviewStep(db, item, {
					checks,
					id: stepId,
					step: "check",
					at,
					evidence: originalEvidence(attempt),
					version: resultVersionOf(attempt),
					posted: postedReviewFindings(item),
					after: sql`review_work_item_id = ${stepId}`,
					excludedSession: sessionOf(attempt),
					excludedLane:
						attempt.executorType === "external_agent"
							? item.executorId === "any-local"
								? attempt.externalSessionKey?.split(":", 1)[0]
								: (item.executorId ?? undefined)
							: undefined,
				}),
			);
	}

	if (check && !verdict) {
		if (["failed", "rejected", "expired"].includes(outcome))
			statements.push(
				...(await failedCheckRunStatements(db, {
					check: item,
					parent: original,
					attempt,
					at,
					winner,
					summary: params.summary,
				})),
			);
		return { statements };
	}
	if (!reviewOf) return { statements };
	if (observe) {
		if (!verdict || !original) return { statements };
		statements.push(
			reviewEvent(db, {
				item: original,
				attempt,
				at,
				event: "work.check_observed",
				changesItem: false,
				after: winner,
				payload: {
					checkWorkItemId: item.id,
					verdict: verdict.verdict,
					wouldBlock: !reviewPassed,
					evidence: verdict.evidence ?? null,
					findings: verdict.findings,
				},
			}),
		);
		return { statements };
	}
	if (!check && !fixSucceeded) return { statements };
	const parent = check
		? original
		: await getScopedWorkItem(db, item.orgId, reviewOf);
	if (!parent) return { statements };
	if (check && reviewFailed)
		statements.push(
			createReviewStep(db, parent, {
				checks,
				id: crypto.randomUUID(),
				step: "fix",
				at,
				detachedFromCheck: item.id,
				after: sql`${winner}
				AND (${items.disposition} = 'accepted' OR ${jsonRead(db, items.metadata, ["reviewCompletionId"])} IS NULL)
				AND (${items.disposition} <> 'accepted' OR ${items.reviewWorkItemId} IS NULL OR ${items.reviewWorkItemId} <> ${item.id})`,
				failure:
					[
						...verdict.findings.map((finding) => `- ${finding}`),
						verdict.evidence,
					]
						.filter(Boolean)
						.join("\n") || params.summary,
			}),
		);
	if (parent.disposition !== "accepted" || parent.reviewWorkItemId !== item.id)
		return { statements };
	if (verdict?.verdict === "cannot_judge") {
		statements.push(
			...(await cannotJudgeStatements(db, {
				check: item,
				parent,
				attempt,
				at,
				winner,
				verdict,
				checks,
			})),
		);
		return { statements };
	}

	const finished = check && reviewPassed;
	const ownerCloseout = finished
		? ownerOnlyCompletionProblem(parent, checks)
		: undefined;
	const round = parent.reviewRound + (check && reviewFailed ? 1 : 0);
	// The last allowed failed check asks the maker to rethink instead of
	// patching again; a failed check after that rethink waits on the owner.
	const maxRounds = reviewRoundCap(parent);
	const rethink = check && reviewFailed && round === maxRounds;
	const escalated = round > maxRounds;
	const stepId = finished || (!check && escalated) ? null : crypto.randomUUID();
	const followUp = check ? "fix" : "check";
	const comments = coreTable(db, d1WorkItemComments);
	const checkRound = parent.reviewRound + 1;
	const checkedVersion =
		textOf(item.metadata?.reviewVersion, 1000) ?? verdict?.coversVersion;
	const fresh = sorted?.fresh ?? [];
	const stillOpen = sorted?.stillOpen ?? [];
	const preExisting = sorted?.preExisting ?? [];
	const findings = [...posted, ...fresh, ...preExisting].slice(-100);
	const blocking = [...stillOpen, ...fresh];
	const listed = (list: readonly ReviewFinding[]) =>
		list.map((f) => `- ${f.id}: ${f.text}`).join("\n");
	if (check && verdict) {
		const note = [
			finished
				? `Check round ${checkRound} passed${checkedVersion ? ` on version ${checkedVersion}` : ""}. Rounds to pass: ${checkRound}.`
				: `Check round ${checkRound} failed${checkedVersion ? ` on version ${checkedVersion}` : ""}.`,
			fresh.length
				? `${finished ? "Noted, not blocking" : "New findings"}:\n${listed(fresh)}`
				: "",
			stillOpen.length && !finished
				? `Still open: ${stillOpen.map((f) => f.id).join(", ")}.`
				: "",
			preExisting.length
				? `Pre-existing, noted and not a reason to fail this Work:\n${listed(preExisting)}`
				: "",
			rethink
				? `That is ${maxRounds} failed checks. Instead of another fix round, the maker is asked to rethink the approach in Work ${stepId}.`
				: "",
		]
			.filter(Boolean)
			.join("\n\n");
		statements.push(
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
							id: sql<string>`${attempt.id + ":findings"}`.as("id"),
							orgId: items.orgId,
							workItemId: items.id,
							authorType: sql<"system">`'system'`.as("author_type"),
							body: sql<string>`${note.slice(0, 4000)}`.as("body"),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(items)
						.where(
							and(
								eq(items.orgId, parent.orgId),
								eq(items.id, parent.id),
								finished ? eq(items.version, parent.version) : undefined,
								winner,
							),
						),
				)
				.onConflictDoNothing(),
		);
	}
	if (check && reviewFailed) {
		const relations = coreTable(db, d1WorkItemRelations);
		if (escalated)
			statements.push(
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
								id: sql<string>`${attempt.id + ":escalated"}`.as("id"),
								orgId: items.orgId,
								workItemId: items.id,
								authorType: sql<"system">`'system'`.as("author_type"),
								body: sql<string>`${`The check after the rethink also failed (${round} failed checks). Work owner ${parent.accountableOwnerId} must review the findings and decide how to proceed with fix Work ${stepId}.`}`.as(
									"body",
								),
								createdAt: sql<string>`${at}`.as("created_at"),
							})
							.from(items)
							.where(
								and(
									eq(items.orgId, parent.orgId),
									eq(items.id, parent.id),
									winner,
								),
							),
					)
					.onConflictDoNothing(),
			);
		statements.push(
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
							id: sql<string>`${attempt.id + ":"} || ${relations.toWorkItemId}`.as(
								"id",
							),
							orgId: relations.orgId,
							workItemId: relations.toWorkItemId,
							authorType: sql<"system">`'system'`.as("author_type"),
							body: sql<string>`${`The independent check of dependency ${parent.id} failed. Follow fix Work ${stepId}.`}`.as(
								"body",
							),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(relations)
						.where(
							and(
								eq(relations.orgId, parent.orgId),
								eq(relations.fromWorkItemId, parent.id),
								eq(relations.relationType, "blocks"),
								winner,
								sql`EXISTS (SELECT 1 FROM work_attempts dependent
					WHERE dependent.org_id = ${relations.orgId} AND dependent.work_item_id = ${relations.toWorkItemId})`,
							),
						),
				)
				.onConflictDoNothing(),
		);
	}
	const lastVerdict =
		check && verdict
			? {
					verdict: verdict.verdict,
					round: checkRound,
					version: checkedVersion ?? null,
					checkWorkItemId: item.id,
					at,
				}
			: undefined;
	statements.push(
		db
			.update(items)
			.set({
				reviewRound: round,
				reviewWorkItemId: stepId,
				reviewDueAt: finished ? null : reviewDue(at, checks),
				disposition: finished && !ownerCloseout ? "completed" : "accepted",
				completedAt: finished && !ownerCloseout ? at : null,
				...(ownerCloseout ? { handedInAt: null, handedInAttemptId: null } : {}),
				...(lastVerdict
					? {
							metadata: {
								...parent.metadata,
								reviewFindings: findings,
								reviewMaxRounds: maxRounds,
								reviewLastVerdict: lastVerdict,
								...(finished ? { reviewRoundsToPass: checkRound } : {}),
							},
						}
					: {}),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(
				and(
					eq(items.orgId, parent.orgId),
					eq(items.id, parent.id),
					eq(items.reviewWorkItemId, item.id),
					eq(items.disposition, "accepted"),
					// Completion permission was evaluated against this revision.
					finished ? eq(items.version, parent.version) : undefined,
					winner,
				),
			),
	);
	statements.push(
		reviewEvent(db, {
			item: parent,
			attempt,
			at,
			event: ownerCloseout
				? "work.completion_required"
				: finished
					? "work.completed"
					: check
						? "work.review_failed"
						: "work.review_queued",
			after: finished
				? sql`${winner} AND ${items.reviewWorkItemId} IS NULL`
				: winner,
			payload: {
				...(ownerCloseout ? { reason: ownerCloseout } : {}),
				reviewWorkItemId: stepId,
				reviewRound: round,
				...(lastVerdict
					? {
							checkRound,
							version: lastVerdict.version,
							findingIds: fresh.map((f) => f.id),
							stillOpen: stillOpen.map((f) => f.id),
							preExisting: preExisting.map((f) => f.id),
						}
					: {}),
				...(finished ? { roundsToPass: checkRound } : {}),
				...(rethink ? { rethink: true } : {}),
				reviewPolicy: parent.reviewPolicy,
				...(finished
					? {
							verification: {
								method: "check",
								evidenceRefs: [],
								reviewWorkItemId: item.id,
							},
						}
					: {}),
			},
		}),
	);
	const lastVersion = textOf(
		isRecord(parent.metadata?.reviewLastVerdict)
			? parent.metadata.reviewLastVerdict.version
			: undefined,
		1000,
	);
	if (stepId)
		statements.push(
			createReviewStep(db, parent, {
				checks,
				id: stepId,
				step: followUp,
				at,
				after: sql`review_work_item_id = ${stepId}`,
				excludedSession: followUp === "check" ? sessionOf(attempt) : undefined,
				excludedLane:
					followUp === "check" && item.executorType === "external_agent"
						? (item.executorId ?? undefined)
						: undefined,
				failure: rethink
					? `Findings from the ${maxRounds} checks (open now: ${blocking.map((f) => f.id).join(", ") || "none named"}):\n${listed(findings.filter((f) => !f.preExisting))}${verdict?.evidence ? `\n\nEvidence from the last check: ${verdict.evidence}` : ""}`
					: blocking.length
						? `The independent check found these unmet parts of the accepted outcome:\n${listed(blocking)}${verdict?.evidence ? `\n\nEvidence: ${verdict.evidence}` : ""}`
						: (verdict?.evidence ?? params.summary),
				evidence: followUp === "check" ? originalEvidence(attempt) : undefined,
				version: followUp === "check" ? resultVersionOf(attempt) : undefined,
				priorVersion: followUp === "check" ? lastVersion : undefined,
				posted: followUp === "check" ? postedReviewFindings(parent) : undefined,
				rethink,
				hold: escalated,
			}),
		);
	// D1 checks the parent fence before this batch writes. If the parent
	// changes between statements on Postgres, leave a visible recovery note.
	if (finished)
		statements.push(
			checkRunComment(db, {
				check: item,
				parentId: parent.id,
				attempt,
				at,
				after: sql`${winner} AND EXISTS (
				SELECT 1 FROM ${items} pending_parent
				WHERE pending_parent.id = ${parent.id} AND pending_parent.org_id = ${parent.orgId}
					AND pending_parent.disposition = 'accepted' AND pending_parent.review_work_item_id = ${item.id}
			)`,
				body: `Check ${item.id} passed. The checked Work changed during closeout and still needs review settlement.`,
			}),
		);
	return { statements, passParent: finished ? parent : undefined };
}

export async function sendBackWorkHandIn(
	db: DbQueryClient,
	item: WorkItem,
	params: { reviewerId: string; expectedVersion: number; reason: string },
) {
	const reason = params.reason.trim();
	if (!reason || reason.length > 4000)
		throw new WorkFactoryError(
			"ACCEPTANCE_REQUIRED",
			"Enter a reason to send Work back",
		);
	if (containsCardSecret(reason))
		throw new WorkFactoryError("ACCEPTANCE_REQUIRED", CARD_SECRET_MESSAGE);
	if (
		item.version !== params.expectedVersion ||
		item.disposition !== "accepted" ||
		!item.handedInAt ||
		item.reviewPolicy !== "approval" ||
		item.reviewOfWorkItemId ||
		item.reviewerType !== "user" ||
		item.reviewerId !== params.reviewerId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in is no longer awaiting your review",
		);

	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const at = new Date().toISOString();
	const commentId = crypto.randomUUID();
	const recorded = sql`${jsonRead(db, items.metadata, ["handInFeedback", "commentId"])} = ${commentId}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				handedInAt: null,
				handedInAttemptId: null,
				reviewDueAt: null,
				reviewWorkItemId: null,
				dispatchState: item.executorId ? "ready" : null,
				metadata: {
					...item.metadata,
					handInFeedback: {
						commentId,
						reason,
						attemptId: item.handedInAttemptId,
						at,
					},
				},
				version: item.version + 1,
				updatedAt: at,
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, params.expectedVersion),
					eq(items.disposition, "accepted"),
					isNotNull(items.handedInAt),
					eq(items.reviewPolicy, "approval"),
					eq(items.reviewerType, "user"),
					eq(items.reviewerId, params.reviewerId),
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			reviewedAttemptId: item.handedInAttemptId,
			actorId: params.reviewerId,
			event: "work.hand_in_sent_back",
			at,
			after: recorded,
			payload: { handedInAttemptId: item.handedInAttemptId, commentId, reason },
		}),
		db
			.insert(
				comments,
				"id",
				"orgId",
				"workItemId",
				"authorType",
				"authorId",
				"body",
				"createdAt",
			)
			.select(
				db
					.select({
						id: sql<string>`${commentId}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"user">`'user'`.as("author_type"),
						authorId: sql<string>`${params.reviewerId}`.as("author_id"),
						body: sql<string>`${`Sent back for changes: ${reason}`}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, item.orgId), eq(items.id, item.id), recorded),
					),
			),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in changed before it could be sent back",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

export async function changePendingWorkReviewPolicy(
	db: DbQueryClient,
	item: WorkItem,
	policy: WorkItemReviewPolicy,
	actor: { type: string; id: string },
	at: string,
) {
	if (
		actor.type !== "user" ||
		item.disposition !== "accepted" ||
		!item.handedInAt ||
		item.reviewOfWorkItemId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only a person can change a pending Work review",
		);
	policy = normalizeWorkReviewPolicy(policy);
	if (policy === normalizeWorkReviewPolicy(item.reviewPolicy)) return item;
	if (workReviewPolicy({ ...item, reviewPolicy: policy }) !== policy)
		throw new WorkFactoryError(
			"NOT_READY",
			"Destructive Work requires approval",
		);

	const checks = await getRunnerChecks(db, item.orgId);
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const switchToCheck = item.reviewPolicy === "approval" && policy === "check";
	const completes = policy === "none";
	const replacementId = switchToCheck ? crypto.randomUUID() : null;
	const verification =
		policy === "none" || !item.handedInAttemptId
			? settlementVerification(undefined)
			: settlementVerification(
					undefined,
					await submittedVerificationRefs(db, {
						orgId: item.orgId,
						workItemId: item.id,
						id: item.handedInAttemptId,
					}),
				);
	const reviewerId =
		policy === "approval" && item.accountableOwnerType === "user"
			? item.accountableOwnerId
			: null;
	if (policy === "approval" && !reviewerId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Name a person responsible for approval",
		);
	const reviewWorkItemId =
		policy === "approval" || completes
			? null
			: (replacementId ?? item.reviewWorkItemId);
	const [delivery] = switchToCheck
		? await db
				.select({
					sessionId: attempts.executorSessionId,
					sessionKey: attempts.externalSessionKey,
				})
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, item.orgId),
						eq(attempts.workItemId, item.id),
						eq(attempts.id, item.handedInAttemptId!),
					),
				)
				.limit(1)
		: [];
	if (switchToCheck && !delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The original hand-in Attempt could not be found",
		);

	const update = db
		.update(items)
		.set({
			reviewPolicy: policy,
			reviewerType: reviewerId ? "user" : null,
			reviewerId,
			reviewWorkItemId,
			...(switchToCheck
				? { metadata: { ...item.metadata, reviewMaxRounds: checks.maxRounds } }
				: {}),
			reviewDueAt: completes ? null : reviewDue(at, checks),
			disposition: completes ? "completed" : "accepted",
			completedAt: completes ? at : null,
			updatedAt: at,
			version: item.version + 1,
		})
		.where(
			and(
				eq(items.orgId, item.orgId),
				eq(items.id, item.id),
				eq(items.version, item.version),
				eq(items.disposition, "accepted"),
				// Never point the original at a second check while one is open.
				switchToCheck ? noOpenCheck(db, item) : undefined,
			),
		)
		.returning({ id: items.id });
	const changed = sql`version = ${item.version + 1} AND updated_at = ${at} AND review_policy = ${policy}`;
	const [updated] = await db.batch([
		update,
		reviewEvent(db, {
			item,
			actorId: actor.id,
			at,
			after: changed,
			event: completes ? "work.completed" : "work.review_policy_changed",
			payload: {
				priorReviewPolicy: item.reviewPolicy,
				reviewPolicy: policy,
				...(completes ? verification : {}),
				...(completes && replacementId
					? { reviewWorkItemId: replacementId }
					: {}),
			},
		}),
		...(replacementId
			? [
					createReviewStep(
						db,
						{ ...item, reviewPolicy: policy },
						{
							id: replacementId,
							checks,
							step: "check",
							at,
							after: changed,
							excludedSession: delivery,
							excludedLane:
								item.executorType === "external_agent"
									? (item.executorId ?? undefined)
									: undefined,
						},
					),
				]
			: []),
		...(item.reviewWorkItemId && !reviewWorkItemId
			? [
					db
						.update(items)
						.set({
							dispatchState: "held",
							updatedAt: at,
							version: sql`${items.version} + 1`,
						})
						.where(
							and(
								eq(items.orgId, item.orgId),
								eq(items.id, item.reviewWorkItemId),
								eq(items.disposition, "accepted"),
								sql`EXISTS (SELECT 1 FROM ${items} WHERE org_id = ${item.orgId} AND id = ${item.id} AND ${changed})`,
							),
						),
				]
			: []),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed before its review policy could be updated",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	if (replacementId) announceCommittedWorkItemChange(item.orgId, replacementId);
	return getScopedWorkItem(db, item.orgId, item.id);
}

export function blockingWorkItem(item: SQL) {
	return sql`${item}.disposition NOT IN ('completed', 'cancelled')
		AND (${item}.handed_in_at IS NULL OR ${item}.review_policy = 'approval')`;
}

export function workReviewWaitDetail(
	item: WorkItem,
	checkExecutorId?: string,
	/** The open Check's current prerequisite. */
	checkWait?: string,
): string | undefined {
	if (!item.handedInAt || item.disposition !== "accepted") return;
	if (workReviewPolicy(item) === "approval")
		return `Handed in. Waiting on ${item.reviewerId} for approval by ${item.reviewDueAt}.`;
	if (awaitsEscalatedReviewDecision(item))
		return `Handed in. The check after a rethink failed. The accountable owner can run tedix work decide-review ${item.id} close --reason "<reason>" or use recheck in place of close.`;
	if (checkWait && !checkExecutorId)
		return `Handed in. Check ${item.reviewWorkItemId}: ${checkWait}.`;
	return checkExecutorId
		? `Handed in. Waiting on ${checkExecutorId} for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`
		: `Handed in. Waiting on an independent executor for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`;
}

/** A missed review deadline records a comment and preserves the Check's current wait. */
export async function recordOverdueWorkReviews(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	// Each notice is keyed by its specific review deadline.
	const overdue = await db
		.select()
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				sql`${items.reviewDueAt} < ${at}`,
				sql`NOT EXISTS (
					SELECT 1 FROM work_item_comments c
					WHERE c.id = ${items.id} || ':review-overdue:' || ${items.reviewDueAt}
				)`,
			),
		)
		.orderBy(asc(items.reviewDueAt), asc(items.id))
		.limit(100);
	for (const item of overdue) {
		const check =
			item.reviewWorkItemId &&
			workReviewPolicy(item) === "check" &&
			!awaitsEscalatedReviewDecision(item)
				? await getScopedWorkItem(db, orgId, item.reviewWorkItemId).catch(
						() => null,
					)
				: null;
		let action = "";
		if (
			check?.disposition === "accepted" &&
			check.metadata?.reviewStep === "check"
		) {
			const attempts = coreTable(db, d1WorkAttempts);
			const [active] = await db
				.select({ id: attempts.id })
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, orgId),
						eq(attempts.workItemId, check.id),
						inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
						sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
					),
				)
				.limit(1);
			if (active) continue;
			const parked = await getWorkRunBlockWait(db, orgId, check.id, at);
			action = parked
				? ` The Check ${check.id} is waiting: ${parked}.`
				: check.dispatchState === "held"
					? ` The Check ${check.id} is held.`
					: ` The Check ${check.id} remains available to the dispatcher.`;
		}
		await db
			.insert(comments)
			.values({
				id: `${item.id}:review-overdue:${item.reviewDueAt}`,
				orgId,
				workItemId: item.id,
				authorType: "system",
				body: `Review overdue. ${workReviewWaitDetail(item)}${action}`,
				createdAt: at,
			})
			.onConflictDoNothing();
	}
	return overdue.length;
}
