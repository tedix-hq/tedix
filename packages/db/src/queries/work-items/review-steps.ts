import { workAcceptanceLabels } from "./acceptance-labels";
import { and, desc, eq, getColumns, inArray, sql, type SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { workEvidence as d1WorkEvidence } from "../../schema/work-evidence";
import type { WorkItemRiskLevel } from "../../schema/work-item-enums";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { WorkFactoryError } from "./factory-state";
import {
	reviewDue,
	reviewRoundCap,
	type ReviewFinding,
} from "@tedix/db/queries/work-items/review-findings";

type ReviewStep = "check" | "fix";

export const textOf = (value: unknown, max: number) =>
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

export async function submittedVerificationRefs(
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

/**
 * Owner-only steps (Save and test, a person's chat turn, a workspace grant)
 * are evidence a check can judge but never repeat: the owner reports them,
 * and the check confirms each claim through records it can read.
 */
export const OWNER_EVIDENCE_RULE = `Owner evidence: the organization's owner or an admin, or the Work's accountable owner, may run steps that only they can do (for example Settings > Providers Save and test, a chat turn in their signed-in Tedix OS session, or a workspace grant) and post what happened as a comment or evidence on the original Work or this Check. Read comment text with \`tedix code 'async () => await work.list_work_item_events({ id: "<work id>", limit: 100, detail: "full" })' --json\` (events[].payload.summary); \`tedix work events\` leaves it out. Confirm each claim with records you can read yourself: ledger rows by id through org.get_billing_ledger, gateway or Worker log entries, runner-policy revisions through dispatcher.list_runner_policy_revisions, and a chat turn's status, model and reply by id through home.read_workspace_chat_turn. When the owner's report and what you confirmed together meet the outcome, return pass and begin "evidence" with "Verified from owner evidence:", saying what the owner did and what you confirmed. Never say you did the owner's step yourself. Do not return cannot_judge only because you cannot repeat an owner-only step; name the claim you could not confirm instead.`;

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
	// drizzle renders an undefined value as nothing, which is a syntax error.
	const actorId = attempt?.executorId ?? params.actorId;
	if (!actorId) throw new Error(`${event} needs an Attempt or an actorId`);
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
					actorId: sql<string>`${actorId}`.as("actor_id"),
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
export function noOpenCheck(
	db: DbQueryClient,
	parent: { orgId: string; id: string },
) {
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
- Never repeat a finding already posted on the original Work. If one is still open, give only its id, for example "F2".
- Judge by the organization's rules as currently published on its main line (for code, the main branch's guides and skills; otherwise its published guides and policies), never by rules that this Work added or changed.`;

const REVIEW_DESCRIPTION_LIMIT = 10_000;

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
	lines.push(CHECK_FINDING_RULES, CHECK_PLAYBOOK);
	// Recorded evidence takes priority over findings already available on the Work.
	const posted = params.posted ?? [];
	const sections = [`${lines.join("\n\n")}${params.evidence ?? ""}`];
	if (posted.length)
		sections.push(
			`Findings already posted on Work ${parent.id}:\n${posted
				.slice(-30)
				.map(
					(f) =>
						`- ${f.id} (round ${f.round}${f.preExisting ? ", pre-existing" : ""}): ${f.text}`,
				)
				.join("\n")}`,
		);
	const brief = sections.join("\n\n");
	if (brief.length <= REVIEW_DESCRIPTION_LIMIT) return brief;
	const omitted =
		"\n\n[Brief shortened. See the original Work for the full record.]";
	return brief.slice(0, REVIEW_DESCRIPTION_LIMIT - omitted.length) + omitted;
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
					description:
						sql<string>`${description.slice(0, REVIEW_DESCRIPTION_LIMIT)}`.as(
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

export async function latestReviewDelivery(
	db: DbQueryClient,
	parent: WorkItem,
) {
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
