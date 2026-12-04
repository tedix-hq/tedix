import { capabilityKeys, capabilityMatchKey } from "./capability-match";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/approval-policy";
import { withoutNegatedClauses } from "@tedix/api-contract/utils/work-instructions";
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
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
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
import { carryWorkRunBlock, getWorkRunBlockWait } from "./run-block";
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

/** Human-reserved classes whose Work only the owner may complete. */
const OWNER_COMPLETION_CLASSES = new Set([
	"credentials",
	"money",
	"external_message",
]);

/** Accepted billing, credential, payment or messaging actions stay owner-only. */
export function ownerOnlyCompletionProblem(item: WorkItem): string | undefined {
	// The accepted outcome defines the action; descriptions can contain past incidents.
	const completionScope =
		item.acceptanceContract?.doneLooksLike?.trim() || item.description || "";
	const scope = withoutNegatedClauses(`${item.title}\n${completionScope}`);
	// In coding closeout, a UI edit or description of what users see can name
	// the consent interface. Leave other clauses for the shared action matcher.
	const actionScope =
		item.workKind === "coding"
			? scope
					.replace(
						/^([ \t]*(?:simplify|redesign|restyle|reword)[ \t]+(?:the[ \t]+)?(?:[\w-]+[ \t]+)?OAuth)[ \t]+consent(?=[ \t]+(?:screen|page|UI)(?:[ \t]+with[ \t]+[\w-]+)?[ \t]*$)/gim,
						"$1",
					)
					.replace(
						/^([ \t]*In[ \t]+(?:[\w-]+[ \t]+){0,4}inbound[ \t]+OAuth)[ \t]+consent(?=,[ \t]+users can\b)/gim,
						"$1",
					)
			: scope;
	const reserved = humanReservedActionClasses(actionScope);
	if (
		/\bbilling\b/i.test(scope) ||
		reserved.some((id) => OWNER_COMPLETION_CLASSES.has(id))
	)
		return "The accepted action requires the Work owner to complete it.";
	return undefined;
}

const policyOrder: readonly WorkItemReviewPolicy[] = [
	"none",
	"check",
	"review",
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
		: item.reviewPolicy;
}

export function assertWorkReviewPolicyChange(
	item: WorkItem,
	policy: WorkItemReviewPolicy | undefined,
	actor: { type: string },
) {
	if (policy === undefined || policy === item.reviewPolicy) return;
	if (item.handedInAt || item.reviewOfWorkItemId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Review policy is fixed after hand-in",
		);
	if (
		actor.type !== "user" &&
		policyOrder.indexOf(policy) < policyOrder.indexOf(item.reviewPolicy)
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
	/** cannot_judge only: the done-when needs time; run this check again then. */
	recheckAt?: string;
	/**
	 * cannot_judge only: the result is landed but not live. The check is parked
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
	/** Existed before this Work: filed as its own Work and never blocks this one. */
	preExisting?: boolean;
	workItemId?: string;
};

const findingKey = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

const PRE_EXISTING_TAG = /^\s*\[?\s*pre-?existing\s*\]?\s*[:\-–]?\s*/i;
const FINDING_REF = /^\s*\[?\s*(F\d{1,3})\s*\]?(?=[\s:\-–]|$)\s*[:\-–]?\s*/i;

function postedReviewFindings(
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
								...(typeof f.workItemId === "string"
									? { workItemId: f.workItemId }
									: {}),
							},
						]
					: [],
			)
		: [];
}

/**
 * Sort a check's findings against what is already posted on the original.
 * A finding that names a posted id (F2) or repeats its text points at that
 * finding and is never posted again. "[pre-existing]" findings never block.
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

/** How a check verifies live, with the same tools as the session that did the Work. */
export const CHECK_PLAYBOOK = `How to verify (you have the same tools, access and approvals as the session that did the Work):
- Logs: from the repository root run \`bun run logs -- --service <worker> --needle <text> --since 20m\` (\`--gateway\` for grants, sessions, approvals and audit; \`--trace <id>\` for a Cloudflare trace).
- Production data: read-only queries through the Tedix CLI or MCP Code Mode with \`-w connect\`; read Work, comments and evidence the same way.
- UI: drive a browser against the Tedix OS web app of the organization (headless Playwright for proof; close what you open).
- Code: \`bun install\` if packages are missing, then the focused type-check and test for the change.
Never end with "someone else should check". If time must pass (24 h of data, 2 days of growth), return cannot_judge with recheckAt (ISO time) and this check runs again then. If an ability is truly missing, file it as a Work Item, name it in missing and missingCapability, and return cannot_judge.`;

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
	// Runners on CLI 0.40.0 and older report a passed check as a completed run.
	// Read that as a pass until every lane sends review_verdict (CLI 0.41.0).
	if (
		laneResult.outcome === "completed" ||
		laneResult.outcome === "already_satisfied"
	)
		return {
			verdict: "pass",
			evidence: textOf(laneResult.summary, 1800),
			findings: [],
		};
	if (laneResult.outcome !== "review_verdict") return;
	const verdict = laneResult.verdict;
	if (verdict !== "pass" && verdict !== "fail" && verdict !== "cannot_judge")
		return;
	return {
		verdict,
		evidence: textOf(laneResult.evidence, 1800),
		findings: Array.isArray(laneResult.findings)
			? laneResult.findings.flatMap((f) => textOf(f, 600) ?? [])
			: [],
		missing: textOf(laneResult.missing, 1800),
		missingCapability: textOf(laneResult.missingCapability, 200),
		recheckAt: futureTime(laneResult.recheckAt),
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

function reviewEvent(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt?: WorkAttempt;
		actorId?: string;
		event: string;
		at: string;
		after: SQL;
		payload: Record<string, JsonValue>;
		changesItem?: false | "matched";
	},
) {
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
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
	const actorType =
		executor === "human" || !executor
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

/** How every check reports, for any kind of Work (code, documents, operations, sales). */
const CHECK_FINDING_RULES = `How to report:
- Name a class of problem once ("every place that does X"), not each instance.
- A problem that already existed before this Work started is pre-existing: begin that finding with "[pre-existing]". It does not block this Work and is filed as its own Work.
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
		`Independently verify the accepted outcome and evidence of Work ${parent.id}. Judge from the recorded evidence below and verify the live result yourself. Return a verdict: pass (give the evidence checked), fail (name each unmet part of the contract as a finding), or cannot_judge (say what evidence or access is missing, or recheckAt when only time is missing).`,
		params.waitForDeploy
			? `Landed but not deployed is not a failed check: no fix can deploy it. If the delivered commits are on the main line and the only unmet part is that they are not live yet, return cannot_judge with blocked {"kind":"deploy","commitSha":"<full delivered commit>","surface":null}. This check then waits, with no runs, until Ship reports a deploy that contains that commit, and runs again on the live result. Use fail only for what a change to the delivered work can fix.`
			: "If deployment is the only missing evidence, return cannot_judge and explain what is missing. This organization does not automatically wait for Ship.",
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
						`- ${f.id} (round ${f.round}${f.preExisting ? ", pre-existing, filed separately" : ""}): ${f.text}`,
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
	const verb = check
		? parent.reviewPolicy === "review"
			? "Review"
			: "Check"
		: params.rethink
			? "Rethink"
			: "Fix";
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
					dispatchState: sql<
						"held" | "ready"
					>`${params.hold ? "held" : "ready"}`.as("dispatch_state"),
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
	if (item.disposition !== "accepted" || !workCompletionNeedsCheckNote(item))
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is not waiting for an independent Check",
		);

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

function awaitsEscalatedReviewDecision(item: WorkItem) {
	const policy = workReviewPolicy(item);
	return (
		item.disposition === "accepted" &&
		item.handedInAt &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep &&
		(policy === "check" || policy === "review") &&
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
					reviewWaiter: null,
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

/**
 * The reviewer could not judge. The check records what is missing and is
 * offered to executors that have that capability; if the reviewer named none,
 * or a second reviewer also could not judge, the owner's lead agent is asked
 * once and the original's readiness shows that waiter and its due date.
 */
function cannotJudgeStatements(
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
): BatchItem<"sqlite">[] {
	const { check, parent, attempt, at, winner, verdict, checks } = params;
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	if (verdict.deploy && checks.waitForDeploy) {
		// Only a deploy is missing. The check is parked on the deploy event
		// (the same run blocker the dispatcher honors) and runs again once
		// Ship reports a deploy containing the commit. Nothing is failed and
		// no Fix is opened: a fix cannot deploy.
		const { commitSha, surface } = verdict.deploy;
		const detail = `Waiting for Ship to report ${commitSha} live${surface ? ` on ${surface}` : ""}`;
		const dueAt = reviewDue(at, checks);
		const note = `The independent check found the result landed but not live. It waits for Ship to deploy ${commitSha} and runs again then; no Fix is opened.${verdict.missing ? ` ${verdict.missing}` : ""}`;
		return [
			db
				.update(items)
				.set({
					dispatchState: "ready",
					metadata: {
						...check.metadata,
						runBlock: {
							kind: "deploy",
							commitSha,
							surface,
							detail,
							version: check.version + 1,
							interactionId: null,
							startedAt: attempt.startedAt,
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
						winner,
					),
				),
			db
				.update(items)
				.set({
					metadata: {
						...parent.metadata,
						reviewWaiter: {
							on: `Ship deploy of ${commitSha}`,
							what: `The check runs again on the live result once the deploy is reported.`,
							dueAt,
						},
					},
					reviewDueAt: dueAt,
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
					missing: detail,
					deployCommitSha: commitSha,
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
							id: sql<string>`${attempt.id + ":deploy-wait"}`.as("id"),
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
								winner,
							),
						),
				)
				.onConflictDoNothing(),
		];
	}
	if (verdict.recheckAt && Date.parse(verdict.recheckAt) > Date.parse(at)) {
		// Only time is missing: the check runs again then, nobody is asked,
		// and the original's due date moves past the re-check.
		const recheckAt = verdict.recheckAt;
		const note = `The independent check needs time to pass (${verdict.missing ?? "waiting for data"}). It runs again at ${recheckAt}.`;
		return [
			db
				.update(items)
				.set({
					startAt: recheckAt,
					dispatchState: "ready",
					metadata: { ...check.metadata, reviewRecheckAt: recheckAt },
					updatedAt: at,
					version: sql`${items.version} + 1`,
				})
				.where(
					and(
						eq(items.orgId, check.orgId),
						eq(items.id, check.id),
						eq(items.disposition, "accepted"),
						winner,
					),
				),
			db
				.update(items)
				.set({
					reviewDueAt: reviewDue(recheckAt, checks),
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
							id: sql<string>`${attempt.id + ":recheck"}`.as("id"),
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
								winner,
							),
						),
				)
				.onConflictDoNothing(),
		];
	}
	const prior = Number(check.metadata?.reviewCannotJudgeCount ?? 0);
	const count = prior + 1;
	const capability = verdict.missingCapability;
	const offerAgain =
		!!capability &&
		count < 2 &&
		!capabilityKeys(check.requiredCapabilities).has(
			capabilityMatchKey(capability),
		);
	const missing =
		verdict.missing ??
		(verdict.deploy
			? `deployment evidence for ${verdict.deploy.commitSha}`
			: "the evidence or access needed");
	const dueAt = reviewDue(at, checks);
	const waiter = offerAgain
		? undefined
		: {
				on: `lead agent of ${parent.accountableOwnerId}`,
				what: `Check ${missing}${capability ? ` (needs ${capability})` : ""} for Work ${parent.id}: ${parent.acceptanceContract?.doneLooksLike ?? parent.title}`.slice(
					0,
					1800,
				),
				dueAt,
			};
	const statements: BatchItem<"sqlite">[] = [
		db
			.update(items)
			.set({
				metadata: {
					...check.metadata,
					reviewCannotJudgeCount: count,
					reviewMissing: missing,
					reviewMissingCapability: capability ?? null,
				},
				requiredCapabilities: offerAgain
					? [...check.requiredCapabilities, capability!]
					: check.requiredCapabilities,
				// A new required capability changes what admission must check.
				...(offerAgain ? { admissionSpecRevision: crypto.randomUUID() } : {}),
				dispatchState: offerAgain ? "ready" : "held",
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(
				and(
					eq(items.orgId, check.orgId),
					eq(items.id, check.id),
					eq(items.disposition, "accepted"),
					winner,
				),
			),
		db
			.update(items)
			.set({
				metadata: {
					...parent.metadata,
					reviewWaiter: waiter ?? null,
				},
				reviewDueAt: dueAt,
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
						body: sql<string>`${(waiter ? `The independent check could not judge: ${missing}. Waiting on ${waiter.on} by ${dueAt}: ${waiter.what}` : `The independent check could not judge: ${missing}. It is offered to executors with ${capability}.`).slice(0, 4000)}`.as(
							"body",
						),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, parent.orgId), eq(items.id, parent.id), winner),
					),
			)
			.onConflictDoNothing(),
	];
	return statements;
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
		checkMode: "off" | "observe" | "enforce";
		checks: RunnerChecks;
		ownerCompletionAuthorized?: boolean;
	},
): Promise<{ statements: BatchItem<"sqlite">[]; passParent?: WorkItem }> {
	const { item, attempt, outcome, at, winner, checkMode, checks } = params;
	if (item.disposition !== "accepted" && item.metadata?.reviewCompletionId)
		return { statements: [] };
	const items = coreTable(db, d1WorkItems);
	const succeeded = outcome === "succeeded" || outcome === "landed_unverified";
	const check = item.metadata?.reviewStep === "check";
	const reviewOf =
		item.reviewOfWorkItemId ?? (check ? item.parentWorkItemId : null);
	// The verdict, not the run outcome, decides a check. A run that crashed,
	// timed out or returned no verdict is a failed run only.
	const rawVerdict =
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
		original && rawVerdict && rawVerdict.verdict !== "cannot_judge"
			? classifyReviewFindings(
					rawVerdict.findings,
					posted,
					original.reviewRound + 1,
					rawVerdict.evidence,
				)
			: undefined;
	// A fail that names only pre-existing problems does not block this Work.
	const verdict: ReviewVerdict | undefined =
		rawVerdict?.verdict === "fail" &&
		sorted &&
		rawVerdict.findings.length > 0 &&
		!sorted.fresh.length &&
		!sorted.stillOpen.length
			? { ...rawVerdict, verdict: "pass" }
			: rawVerdict;
	const fixSucceeded = !check && succeeded;
	const reviewPassed = verdict?.verdict === "pass";
	const reviewFailed = verdict?.verdict === "fail";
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
		const wouldComplete =
			policy === "none" || (policy === "check" && checkMode !== "enforce");
		const ownerCloseout =
			wouldComplete && !check && !reviewOf && !params.ownerCompletionAuthorized
				? ownerOnlyCompletionProblem(item)
				: undefined;
		const completes = wouldComplete && !ownerCloseout;
		const observeCheck =
			completes && policy === "check" && checkMode === "observe";
		const verification =
			completes && outcome === "succeeded"
				? settlementVerification(
						params.laneResult,
						await submittedVerificationRefs(db, attempt),
					)
				: settlementVerification(undefined);
		const needsCheck =
			!ownerCloseout &&
			((policy === "check" && checkMode !== "off") || policy === "review");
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
					...(policy === "check" ? { checkMode } : {}),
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
					body: `${policy === "approval" ? "Needs approval" : observeCheck ? "Independent check in observe mode" : "Sent to an independent check"}: ${params.review.reason}`,
				}),
			);
		if (stepId)
			statements.push(
				createReviewStep(db, item, {
					checks,
					id: stepId,
					step: "check",
					at,
					observe: observeCheck,
					evidence: originalEvidence(attempt),
					version: resultVersionOf(attempt),
					posted: postedReviewFindings(item),
					after: observeCheck
						? sql`handed_in_attempt_id = ${attempt.id} AND ${winner}`
						: sql`review_work_item_id = ${stepId}`,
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
			...cannotJudgeStatements(db, {
				check: item,
				parent,
				attempt,
				at,
				winner,
				verdict,
				checks,
			}),
		);
		return { statements };
	}

	const finished = check && reviewPassed;
	const ownerCloseout = finished
		? ownerOnlyCompletionProblem(parent)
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
	// Pre-existing problems become their own Work (a few per check, the rest
	// stay listed) and never block this one.
	const preExisting = (sorted?.preExisting ?? []).map((f, i) =>
		i < 5 ? { ...f, workItemId: crypto.randomUUID() } : f,
	);
	const findings = [...posted, ...fresh, ...preExisting].slice(-100);
	const blocking = [...stillOpen, ...fresh];
	const listed = (list: readonly ReviewFinding[]) =>
		list
			.map(
				(f) =>
					`- ${f.id}: ${f.text}${f.workItemId ? ` (Work ${f.workItemId})` : ""}`,
			)
			.join("\n");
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
				? `Pre-existing, filed as their own Work and not blocking this one:\n${listed(preExisting)}`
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
		const filed = preExisting.filter((f) => f.workItemId);
		if (filed.length) {
			const { lifecycleEventInsert } = await import("./crud");
			for (const finding of filed)
				statements.push(
					db.insert(items).select(
						db
							.select({
								id: sql<string>`${finding.workItemId!}`.as("id"),
								orgId: items.orgId,
								title: sql<string>`${finding.text.slice(0, 500)}`.as("title"),
								description:
									sql<string>`${`Found by check round ${checkRound} of Work ${parent.id} as finding ${finding.id}. It existed before that Work started, so it did not block it.\n\n${finding.text}`}`.as(
										"description",
									),
								workKind: items.workKind,
								disposition: sql<"proposed">`'proposed'`.as("disposition"),
								priority: items.priority,
								projectId: items.projectId,
								accountableOwnerType: items.accountableOwnerType,
								accountableOwnerId: items.accountableOwnerId,
								admissionSpecRevision: sql<string>`${finding.workItemId!}`.as(
									"admission_spec_revision",
								),
								metadata: sql<Record<string, JsonValue>>`${jsonParameter(db, {
									source: "review_pre_existing",
									foundInWorkItemId: parent.id,
									reviewFindingId: finding.id,
									checkWorkItemId: item.id,
								})}`.as("metadata"),
								createdAt: sql<string>`${at}`.as("created_at"),
								updatedAt: sql<string>`${at}`.as("updated_at"),
							})
							.from(items)
							.where(
								and(
									eq(items.orgId, parent.orgId),
									eq(items.id, parent.id),
									winner,
								),
							),
					),
					lifecycleEventInsert(db, {
						orgId: parent.orgId,
						workItemId: finding.workItemId!,
						disposition: "proposed",
						expectedVersion: 1,
						eventType: "work.created",
						actor: { type: "system", id: "review" },
						occurredAt: at,
						payload: { foundInWorkItemId: parent.id, checkWorkItemId: item.id },
					}),
				);
		}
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
								// A verdict ends any earlier wait (a deploy, missing access).
								reviewWaiter: null,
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
								method: parent.reviewPolicy === "review" ? "review" : "check",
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
	if (policy === item.reviewPolicy) return item;
	if (workReviewPolicy({ ...item, reviewPolicy: policy }) !== policy)
		throw new WorkFactoryError(
			"NOT_READY",
			"Destructive Work requires approval",
		);

	const checks = await getRunnerChecks(db, item.orgId);
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const switchToCheck =
		item.reviewPolicy === "approval" &&
		(policy === "check" || policy === "review");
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
): string | undefined {
	if (!item.handedInAt || item.disposition !== "accepted") return;
	if (workReviewPolicy(item) === "approval")
		return `Handed in. Waiting on ${item.reviewerId} for approval by ${item.reviewDueAt}.`;
	const waiter = item.metadata?.reviewWaiter;
	if (isRecord(waiter) && typeof waiter.on === "string")
		return `Handed in. The independent check could not judge. Waiting on ${waiter.on} by ${String(waiter.dueAt ?? item.reviewDueAt)}: ${String(waiter.what ?? "see the Work comments")}`;
	if (awaitsEscalatedReviewDecision(item))
		return `Handed in. The check after a rethink failed. The accountable owner can run tedix work decide-review ${item.id} close --reason "<reason>" or use recheck in place of close.`;
	return checkExecutorId
		? `Handed in. Waiting on ${checkExecutorId} for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`
		: `Handed in. Waiting on an independent executor for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`;
}

/**
 * Act on overdue reviews. The first deadline opens the review to any executor
 * in a fresh session (dropping the different-model preference) and gives it
 * one more day. If it is still unreviewed after that, the accountable person
 * gets a decision card with the evidence. Either way the Work shows a comment.
 */
export async function recordOverdueWorkReviews(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const checks = await getRunnerChecks(db, orgId);
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const overdue = await db
		.select()
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				// An escalated fix is held for an explicit owner decision.
				sql`(${items.reviewRound} <= coalesce(${jsonRead(db, items.metadata, ["reviewMaxRounds"], "number")}, ${defaultRunnerChecks.maxRounds})
					OR ${items.reviewPolicy} = 'approval'
					OR ${items.reviewWorkItemId} = ${jsonRead(db, items.metadata, ["reviewExtraCheckId"])})`,
				sql`(
					(${items.reviewPolicy} IN ('check', 'review') AND EXISTS (
						SELECT 1 FROM ${items} finished_review
						WHERE finished_review.org_id = ${items.orgId}
						AND finished_review.id = ${items.reviewWorkItemId}
						AND finished_review.disposition IN ('completed', 'cancelled')
					)) OR (${items.reviewDueAt} < ${at} AND NOT EXISTS (
						SELECT 1 FROM work_item_comments c
						WHERE c.id = ${items.id} || ':review-overdue:' || ${items.reviewDueAt}
					))
				)`,
			),
		)
		.orderBy(asc(items.reviewDueAt), asc(items.id))
		.limit(100);
	// Each notice is keyed by its specific review deadline.
	for (const item of overdue) {
		const review =
			item.reviewWorkItemId && workReviewPolicy(item) !== "approval"
				? await getScopedWorkItem(db, orgId, item.reviewWorkItemId).catch(
						() => null,
					)
				: null;
		if (
			review &&
			(review.disposition === "completed" || review.disposition === "cancelled")
		) {
			// Older Checks were themselves handed in for review. Offer the Check
			// again; creating another child would perpetuate that nested chain.
			if (item.reviewOfWorkItemId && item.metadata?.reviewStep === "check") {
				const [reopened] = await db.batch([
					db
						.update(items)
						.set({
							reviewPolicy: "none",
							handedInAt: null,
							handedInAttemptId: null,
							reviewWorkItemId: null,
							reviewDueAt: null,
							executorType: "external_agent",
							executorId: "any-local",
							dispatchState: "ready",
							updatedAt: at,
							version: sql`${items.version} + 1`,
						})
						.where(
							and(
								eq(items.orgId, orgId),
								eq(items.id, item.id),
								eq(items.version, item.version),
								eq(items.disposition, "accepted"),
								eq(items.reviewWorkItemId, review.id),
								sql`NOT EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id = ${orgId}
							AND a.work_item_id = ${item.id} AND a.runtime_state IN ('queued', 'running', 'waiting', 'retrying')
							AND a.expires_at > ${at})`,
							),
						)
						.returning({ id: items.id }),
					db.insert(comments).select(
						db
							.select({
								id: sql<string>`${item.id + ":nested-review-recovered:" + review.id}`.as(
									"id",
								),
								orgId: items.orgId,
								workItemId: items.id,
								authorType: sql<"system">`'system'`.as("author_type"),
								body: sql<string>`${`Nested review Work ${review.id} is ${review.disposition}. Reopened this Check for an executor to judge the original Work ${item.reviewOfWorkItemId}; Checks do not need their own review.`}`.as(
									"body",
								),
								createdAt: sql<string>`${at}`.as("created_at"),
							})
							.from(items)
							.where(
								and(
									eq(items.orgId, orgId),
									eq(items.id, item.id),
									eq(items.version, item.version + 1),
									eq(items.updatedAt, at),
									isNull(items.reviewWorkItemId),
									isNull(items.handedInAt),
								),
							),
					),
				]);
				if (reopened.length) announceCommittedWorkItemChange(orgId, item.id);
				continue;
			}
			const attempts = coreTable(db, d1WorkAttempts);
			const [source] = await db
				.select()
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, orgId),
						eq(
							attempts.workItemId,
							review.metadata?.reviewStep === "fix" ? review.id : item.id,
						),
						inArray(attempts.outcome, ["succeeded", "landed_unverified"]),
					),
				)
				.orderBy(desc(attempts.attemptNumber))
				.limit(1);
			const id = crypto.randomUUID();
			const after = sql`review_work_item_id = ${id}`;
			const [repaired] = await db.batch([
				db
					.update(items)
					.set({
						reviewWorkItemId: id,
						...(item.reviewRound > reviewRoundCap(item)
							? {
									metadata: jsonWrite(
										db,
										items.metadata,
										["reviewExtraCheckId"],
										id,
									),
								}
							: {}),
						reviewDueAt: reviewDue(at, checks),
						updatedAt: at,
						version: sql`${items.version} + 1`,
					})
					.where(
						and(
							eq(items.orgId, orgId),
							eq(items.id, item.id),
							eq(items.version, item.version),
							eq(items.disposition, "accepted"),
							eq(items.reviewWorkItemId, review.id),
							noOpenCheck(db, item),
						),
					)
					.returning({ id: items.id }),
				createReviewStep(db, item, {
					checks,
					id,
					step: "check",
					at,
					after,
					excludedSession:
						review.metadata?.reviewStep === "check"
							? {
									sessionId: textOf(
										review.metadata.reviewExcludedSessionId,
										1000,
									),
									sessionKey: textOf(
										review.metadata.reviewExcludedSessionKey,
										1000,
									),
								}
							: source
								? sessionOf(source)
								: undefined,
					evidence:
						review.metadata?.reviewStep === "check"
							? (review.description ?? undefined)
							: source
								? originalEvidence(source)
								: undefined,
					version:
						textOf(review.metadata?.reviewVersion, 1000) ??
						(source ? resultVersionOf(source) : undefined),
					posted: postedReviewFindings(item),
				}),
				db.insert(comments).select(
					db
						.select({
							id: sql<string>`${id + ":recovered"}`.as("id"),
							orgId: items.orgId,
							workItemId: items.id,
							authorType: sql<"system">`'system'`.as("author_type"),
							body: sql<string>`${`Review Work ${review.id} is ${review.disposition} without resolving this parent. Opened fresh Check ${id}.`}`.as(
								"body",
							),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(items)
						.where(and(eq(items.orgId, orgId), eq(items.id, item.id), after)),
				),
			]);
			if (repaired.length) {
				announceCommittedWorkItemChange(orgId, item.id);
				announceCommittedWorkItemChange(orgId, id);
			}
			continue;
		}
		let action = "";
		if (review && review.disposition === "accepted") {
			// A check parked on its named event (usually Ship deploying the
			// result) is not unchecked: nobody can run it until that event.
			const parked = review.metadata?.reviewOpenedAt
				? await getWorkRunBlockWait(db, orgId, review.id, at)
				: null;
			if (!review.metadata?.reviewOpenedAt) {
				const [opened] = await db.batch([
					db
						.update(items)
						.set({
							executorType: "external_agent",
							executorId: "any-local",
							dispatchState: "ready",
							// SQL writes keep a concurrent Ship release (runBlock.liveAt).
							metadata: carryWorkRunBlock(
								db,
								jsonWrite(
									db,
									jsonWrite(db, items.metadata, ["reviewExcludedLane"], null),
									["reviewOpenedAt"],
									at,
								),
								review,
							),
							updatedAt: at,
							version: sql`${items.version} + 1`,
						})
						.where(
							and(
								eq(items.orgId, orgId),
								eq(items.id, review.id),
								eq(items.version, review.version),
							),
						)
						.returning({ id: items.id }),
					db
						.update(items)
						.set({
							reviewDueAt: reviewDue(at, checks),
							updatedAt: at,
							version: sql`${items.version} + 1`,
						})
						.where(
							and(
								eq(items.orgId, orgId),
								eq(items.id, item.id),
								eq(items.version, item.version),
							),
						),
				]);
				if (opened.length) {
					announceCommittedWorkItemChange(orgId, review.id);
					action = ` The check ${review.id} is now open to any executor in a fresh session.`;
				}
			} else if (parked) {
				// Keep the owner's card for a check that could run and did not;
				// restart its clock so it still comes once the wait ends.
				await db
					.update(items)
					.set({
						reviewDueAt: reviewDue(at, checks),
						updatedAt: at,
						version: sql`${items.version} + 1`,
					})
					.where(
						and(
							eq(items.orgId, orgId),
							eq(items.id, item.id),
							eq(items.version, item.version),
						),
					);
				action = ` The check ${review.id} is parked: ${parked}.`;
			} else if (item.accountableOwnerType === "user") {
				const { createWorkInteraction, getWorkInteraction } =
					await import("./interactions");
				const id = `review-overdue:${item.id}:${item.reviewDueAt}`;
				if (!(await getWorkInteraction(db, { orgId, interactionId: id })))
					await createWorkInteraction(db, {
						id,
						orgId,
						workItemId: item.id,
						kind: "question",
						subject: `Nobody has checked “${item.title}”`.slice(0, 500),
						prompt: `${workReviewWaitDetail(item)} It was open to any executor in a fresh session and is still unchecked. Approve it, reject it, or take it over yourself.`,
						creator: { type: "system", id: "tedix" },
						targetType: "user",
						targetId: item.accountableOwnerId!,
						metadata: {
							triage: { status: "ok", urgency: "now" },
							decisionDeck: reviewOverdueDecision(item, review.id),
						},
						now: at,
					}).catch(async (error) => {
						if (!(await getWorkInteraction(db, { orgId, interactionId: id })))
							throw error;
					});
				action = " A decision card is waiting for the owner.";
			}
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

function reviewOverdueDecision(item: WorkItem, reviewId: string) {
	return DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "decision",
		classId: "work.review_overdue",
		proposal: `Nobody has checked “${item.title}”`.slice(0, 500),
		whyNow: `Its check (Work ${reviewId}) was due ${item.reviewDueAt} and is still waiting, even after it was opened to any executor in a fresh session.`,
		recommendation:
			"Read the evidence on the Work and approve it if it matches the outcome; otherwise reject it or take it over.",
		reversibility: "two_way",
		tasteOrStrategy: false,
		protectedEffects: [],
		blastRadius: `Work ${item.id} and anything waiting on it`,
		confidence: null,
		costOfWaiting:
			"The Work stays handed in and anything waiting on it stays blocked.",
		reasoning: "The check was never picked up.",
		options: [
			{
				id: "approve",
				label: "Approve",
				intent: "approve",
				consequence: "Marks the Work completed without a further check.",
				cost: "None",
				effect: { kind: "complete_work", workItemId: item.id },
			},
			{
				id: "reject",
				label: "Reject",
				intent: "reject",
				consequence: "Cancels the Work and its pending check.",
				cost: "The delivered result is not kept as accepted.",
				effect: {
					kind: "cancel_work",
					workItemId: item.id,
					workVersion: item.version,
				},
			},
			{
				id: "reassign",
				label: "I will check it",
				intent: "delegate",
				consequence: "Makes you the owner so you can review it yourself.",
				cost: "Your time",
				effect: {
					kind: "own_work",
					workItemId: item.id,
					workVersion: item.version,
				},
			},
		],
	});
}
