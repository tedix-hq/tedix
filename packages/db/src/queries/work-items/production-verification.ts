import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	lte,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	ProductionVerificationCadence,
	RunnerChecks,
} from "@tedix/api-contract/schemas/runner-policy";
import { ProjectReviewRuleSchema } from "@tedix/api-contract/schemas/work-attention";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { projects as d1Projects } from "../../schema/projects";
import {
	type WorkItem,
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { getRunnerChecks, listRunnerPolicyOrgs } from "../runner-policy";
import { chunkForBoundParams } from "../../utils/batch";
import { workAcceptanceLabels } from "./acceptance-labels";
import { ACTIVE_ATTEMPT_STATES, getScopedWorkItem } from "./factory-state";
import {
	latestLandingRefuted,
	heldLandingAttemptId,
	heldLandingFinishedAt,
} from "./dependency-readiness";
import { ownerOnlyCompletionProblem } from "@tedix/db/queries/work-items/work-review-policy";
import { reviewEvent } from "@tedix/db/queries/work-items/review-steps";
import { workCheckRequirement } from "./review-level";

/** Work bundled into one pass; the rest waits for the next one. */
const PASS_MAX_ITEMS = 25;
/** How far back the first pass of an organization looks. */
const FIRST_PASS_LOOKBACK_MS = 24 * 3_600_000;

type Rule = ReturnType<typeof ProjectReviewRuleSchema.safeParse>["data"];

async function projectRules(
	db: DbQueryClient,
	orgId: string,
	projectIds: readonly (string | null)[],
) {
	const ids = [...new Set(projectIds.filter((id): id is string => !!id))];
	if (!ids.length) return new Map<string, { name: string; rule: Rule }>();
	const projects = coreTable(db, d1Projects);
	const rows = await db
		.select({
			id: projects.id,
			name: projects.name,
			metadata: projects.metadata,
		})
		.from(projects)
		.where(and(eq(projects.orgId, orgId), inArray(projects.id, ids)));
	return new Map(
		rows.map((row) => [
			row.id,
			{
				name: row.name,
				rule: ProjectReviewRuleSchema.safeParse(row.metadata?.reviewRule).data,
			},
		]),
	);
}

/** Hand-in reasons for a check someone asked for, not one policy added. */
const EXPLICIT_CHECK_REASONS = new Set([
	"This Work asks for an independent check.",
	"The maker asked for an independent check.",
]);

/**
 * Complete low and medium risk Work that is handed in and only waiting on an
 * independent check its organization no longer asks for. The open Check is
 * cancelled; the production verification pass looks at the result instead.
 * Work an area rule or risk policy keeps for review, Work whose check was
 * explicitly asked for, and Work only its owner may complete keep waiting.
 */
export async function completeWorkWaitingOnUnrequiredChecks(
	db: DbQueryClient,
	params: {
		orgId: string;
		now: string;
		limit?: number;
		/** Only this original, for example right after its Fix landed. */
		workItemId?: string;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const comments = coreTable(db, d1WorkItemComments);
	const events = coreTable(db, d1WorkEvents);
	// Org and disposition lead idx_work_items_lane_executor.
	const candidates = await db
		.select({ id: items.id, orgId: items.orgId })
		.from(items)
		.where(
			and(
				eq(items.orgId, params.orgId),
				params.workItemId ? eq(items.id, params.workItemId) : undefined,
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				eq(items.reviewPolicy, "check"),
				isNotNull(items.reviewWorkItemId),
				inArray(items.riskLevel, ["low", "medium"]),
				sql`${items.reviewOfWorkItemId} IS NULL`,
				sql`EXISTS (SELECT 1 FROM work_items open_check
					WHERE open_check.org_id = ${items.orgId}
					AND open_check.id = ${items.reviewWorkItemId}
					AND open_check.disposition = 'accepted'
					AND ${jsonRead(db, sql`open_check.metadata`, ["reviewStep"])} = 'check')`,
				sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt
					WHERE active_attempt.org_id = ${items.orgId}
					AND active_attempt.work_item_id = ${items.reviewWorkItemId}
					AND active_attempt.runtime_state IN (${sql.join(
						ACTIVE_ATTEMPT_STATES.map((state) => sql`${state}`),
						sql`, `,
					)})
					AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${params.now}))`,
			),
		)
		.orderBy(asc(items.handedInAt), asc(items.id))
		.limit(params.limit ?? 50);
	if (!candidates.length) return 0;
	const checks = await getRunnerChecks(db, params.orgId);
	let completed = 0;
	for (const candidate of candidates) {
		const item = await getScopedWorkItem(db, candidate.orgId, candidate.id);
		const checkId = item.reviewWorkItemId;
		if (
			!checkId ||
			item.metadata?.destructive === true ||
			ownerOnlyCompletionProblem(item, checks)
		)
			continue;
		const project = (await projectRules(db, item.orgId, [item.projectId])).get(
			item.projectId ?? "",
		);
		if (
			checks.required &&
			workCheckRequirement(item, checks, project?.rule, project?.name)
		)
			continue;
		// A check the Work or its maker asked for stays, as at hand-in.
		const [handIn] = await db
			.select({ payload: events.payload })
			.from(events)
			.where(
				and(
					eq(events.orgId, item.orgId),
					eq(events.workItemId, item.id),
					eq(events.eventType, "work.handed_in"),
				),
			)
			.orderBy(desc(events.sequence))
			.limit(1);
		if (EXPLICIT_CHECK_REASONS.has(String(handIn?.payload?.reviewReason)))
			continue;
		const at = params.now;
		const changed = sql`version = ${item.version + 1} AND updated_at = ${at} AND disposition = 'completed'`;
		const [updated] = await db.batch([
			db
				.update(items)
				.set({
					reviewPolicy: "none",
					reviewWorkItemId: null,
					reviewDueAt: null,
					disposition: "completed",
					completedAt: at,
					updatedAt: at,
					version: item.version + 1,
				})
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
						eq(items.reviewWorkItemId, checkId),
					),
				)
				.returning({ id: items.id }),
			reviewEvent(db, {
				item,
				system: true,
				actorId: "production-verification",
				at,
				after: changed,
				event: "work.completed",
				payload: {
					priorReviewPolicy: "check",
					reviewPolicy: "none",
					reviewReason:
						"Low and medium risk Work completes on landing; the production verification pass replaces its pending check.",
					replacedCheckWorkItemId: checkId,
					verification: { method: "none", evidenceRefs: [] },
				},
			}),
			db
				.update(items)
				.set({
					disposition: "cancelled",
					cancelledAt: at,
					dispatchState: "held",
					updatedAt: at,
					version: sql`${items.version} + 1`,
					metadata: jsonWrite(
						db,
						items.metadata,
						["settleReason"],
						"replaced by the production verification pass",
					),
				})
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, checkId),
						eq(items.disposition, "accepted"),
						sql`EXISTS (SELECT 1 FROM ${items} original WHERE original.org_id = ${item.orgId} AND original.id = ${item.id} AND original.version = ${item.version + 1} AND original.disposition = 'completed')`,
					),
				),
			db
				.insert(comments)
				.values({
					id: `${checkId}:production-verification`,
					orgId: item.orgId,
					workItemId: item.id,
					authorType: "system",
					authorId: "production-verification",
					body: `Completed on landing: low and medium risk Work no longer waits for an independent check. Check ${checkId} was cancelled; the next production verification pass looks at the live result and files Fix Work if it finds a real failure.`,
					createdAt: at,
				})
				.onConflictDoNothing(),
		]);
		if (!updated.length) continue;
		completed++;
		announceCommittedWorkItemChange(item.orgId, item.id);
		announceCommittedWorkItemChange(item.orgId, checkId);
	}
	return completed;
}

/** How long a landing waits before the backlog sweep closes its Work. */
const LANDED_GRACE_MS = 12 * 3_600_000;

/**
 * Complete low and medium risk Work whose result landed on main but that
 * never reached completion: Work landed before it completed on landing, a
 * handed-in item whose Check rounds ran out, a Fix whose commits landed while
 * its Attempt failed, or Work a landed Attempt still holds (`landedResultHolds`:
 * nothing confirmed it and nobody asked for another run since).
 * A Check its original no longer waits on is cancelled. Open Checks stay with
 * `completeWorkWaitingOnUnrequiredChecks`; an open Fix stays open as its own
 * Work. High and critical risk Work, approvals, owner-only and destructive
 * Work, always-check areas and Work with a running Attempt are left alone.
 */
export async function completeLandedWork(
	db: DbQueryClient,
	params: {
		orgId: string;
		now: string;
		limit?: number;
		/** Only this item, for example the original of a Fix just closed. */
		workItemId?: string;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const comments = coreTable(db, d1WorkItemComments);
	const before = params.workItemId
		? params.now
		: new Date(Date.parse(params.now) - LANDED_GRACE_MS).toISOString();
	const landingFinishedAt = heldLandingFinishedAt(db, items.orgId, items.id);
	// Org and disposition lead idx_work_items_lane_executor; the landing
	// subqueries run only for accepted low and medium risk rows.
	const candidates = await db
		.select({
			id: items.id,
			landingAttemptId: heldLandingAttemptId(db, items.orgId, items.id).as(
				"landing_attempt_id",
			),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, params.orgId),
				params.workItemId ? eq(items.id, params.workItemId) : undefined,
				eq(items.disposition, "accepted"),
				inArray(items.riskLevel, ["low", "medium"]),
				ne(items.reviewPolicy, "approval"),
				or(
					and(isNotNull(items.landedAt), lte(items.landedAt, before)),
					sql`${landingFinishedAt} <= ${before}`,
				),
				sql`NOT ${latestLandingRefuted(db, items.orgId, items.id)}`,
				sql`(${items.reviewWorkItemId} IS NULL OR NOT EXISTS (
					SELECT 1 FROM work_items open_check
					WHERE open_check.org_id = ${items.orgId}
					AND open_check.id = ${items.reviewWorkItemId}
					AND open_check.disposition = 'accepted'
					AND ${jsonRead(db, sql`open_check.metadata`, ["reviewStep"])} = 'check'))`,
				sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt
					WHERE active_attempt.org_id = ${items.orgId}
					AND active_attempt.work_item_id = ${items.id}
					AND active_attempt.runtime_state IN (${sql.join(
						ACTIVE_ATTEMPT_STATES.map((state) => sql`${state}`),
						sql`, `,
					)})
					AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${params.now}))`,
			),
		)
		.orderBy(asc(items.updatedAt), asc(items.id))
		.limit(params.limit ?? 50);
	if (!candidates.length) return 0;
	const checks = await getRunnerChecks(db, params.orgId);
	let closed = 0;
	for (const candidate of candidates) {
		const item = await getScopedWorkItem(db, params.orgId, candidate.id);
		const step = item.metadata?.reviewStep;
		if (
			item.metadata?.destructive === true ||
			ownerOnlyCompletionProblem(item, checks)
		)
			continue;
		if (!step && checks.required) {
			const project = (
				await projectRules(db, item.orgId, [item.projectId])
			).get(item.projectId ?? "");
			if (workCheckRequirement(item, checks, project?.rule, project?.name))
				continue;
		}
		const originalId = item.reviewOfWorkItemId ?? item.parentWorkItemId;
		if (step === "check" && originalId) {
			const original = await getScopedWorkItem(
				db,
				item.orgId,
				originalId,
			).catch(() => undefined);
			// A Check its original still waits on is not a backlog item.
			if (
				original?.disposition === "accepted" &&
				original.reviewWorkItemId === item.id
			)
				continue;
		}
		const cancels = step === "check";
		const at = params.now;
		const landingAttemptId = candidate.landingAttemptId;
		const fixId =
			!step && item.reviewWorkItemId ? item.reviewWorkItemId : undefined;
		const changed = sql`version = ${item.version + 1} AND updated_at = ${at} AND disposition = ${cancels ? "cancelled" : "completed"}`;
		const reason = cancels
			? "Its original no longer waits on this Check, and its Attempt landed a result instead of a verdict."
			: "Low and medium risk Work completes when its result lands; the production verification pass checks the live result.";
		const [updated] = await db.batch([
			db
				.update(items)
				.set({
					...(cancels
						? { disposition: "cancelled" as const, cancelledAt: at }
						: {
								disposition: "completed" as const,
								completedAt: at,
								...(step ? {} : { reviewPolicy: "none" as const }),
								...(landingAttemptId && !step
									? {
											handedInAt: sql`COALESCE(${items.handedInAt}, ${at})`,
											handedInAttemptId: sql`COALESCE(${items.handedInAttemptId}, ${landingAttemptId})`,
										}
									: {}),
							}),
					reviewWorkItemId: null,
					reviewDueAt: null,
					dispatchState: "held",
					updatedAt: at,
					version: item.version + 1,
				})
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
					),
				)
				.returning({ id: items.id }),
			reviewEvent(db, {
				item,
				system: true,
				actorId: "production-verification",
				at,
				after: changed,
				event: cancels ? "work.cancelled" : "work.completed",
				payload: {
					completion: "landed_backlog",
					reviewReason: reason,
					landingAttemptId: landingAttemptId ?? null,
					landedAt: item.landedAt ?? null,
					openFixWorkItemId: fixId ?? null,
					verification: { method: "none", evidenceRefs: [] },
				},
			}),
			db
				.insert(comments)
				.select(
					db
						.select({
							id: sql<string>`${`${item.id}:landed-closeout:${item.version}`}`.as(
								"id",
							),
							orgId: items.orgId,
							workItemId: items.id,
							authorType: sql<"system">`'system'`.as("author_type"),
							authorId: sql<string>`'production-verification'`.as("author_id"),
							body: sql<string>`${
								cancels
									? `Cancelled: ${reason}`
									: `Completed: its result landed on main${landingAttemptId ? ` in Attempt ${landingAttemptId}` : ""}. ${reason}${fixId ? ` Fix ${fixId} stays open as its own Work.` : ""} If the live result fails, the pass files Fix Work that references this item.`
							}`.as("body"),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(items)
						.where(
							and(eq(items.orgId, item.orgId), eq(items.id, item.id), changed),
						),
				)
				.onConflictDoNothing(),
		]);
		if (!updated.length) continue;
		closed++;
		announceCommittedWorkItemChange(item.orgId, item.id);
	}
	return closed;
}

const PASS_EVENT = "work.verification_pass_opened";

const PASS_DONE =
	"Each bundled Work Item has a recorded live verdict, and every real failure has its own Fix Work Item that references the original.";

function passBrief(
	bundle: readonly Pick<
		WorkItem,
		| "id"
		| "title"
		| "riskLevel"
		| "workKind"
		| "completedAt"
		| "acceptanceContract"
	>[],
	since: string,
	release?: { sha?: string; surface: string; evidenceUrl?: string },
) {
	const listed = bundle
		.map(
			(item) =>
				`- ${item.id} ${item.title.slice(0, 200)} (${item.riskLevel} risk, ${item.workKind}, completed ${item.completedAt}). Done when: ${(item.acceptanceContract?.doneLooksLike ?? item.title).replace(/\s+/g, " ").slice(0, 400)}`,
		)
		.join("\n");
	return [
		`Production verification pass for ${bundle.length} Work Item${bundle.length === 1 ? "" : "s"} completed since ${since}${release ? `, after Ship reported ${release.sha ? `commit ${release.sha}` : "a deploy"} live on ${release.surface}${release.evidenceUrl ? ` (${release.evidenceUrl})` : ""}` : ""}. These items are already complete. This pass never reopens or holds them.`,
		`For each item:
1. Read its accepted outcome and what was delivered (\`tedix work context <id>\` and its events).
2. Check the live behaviour the outcome describes: call the API or tool, read routing receipts or Work events, or use the browser for screens. Look at production; do not change code or settings.
3. If the live behaviour works, note it in one line. If it fails, file one Fix Work Item in the original's project: title "Fix: <original title>", what failed and your evidence in its description, the original's accepted outcome as its done-when, and the original's risk. Then add a "references" relation from the Fix to the original. File a Fix only for a failure you observed. Something you cannot reach is a note, not a Fix. Do not file a second Fix when an open one already references the original.
4. Post one comment on this pass that lists every item with its verdict: works, Fix <id>, or could not check (why).`,
		`Items:\n${listed}`,
	].join("\n\n");
}

/**
 * Open one production verification pass for recently completed Work: after a
 * green Ship deploy or hourly, as the organization's `checks.verification`
 * (or a project's `reviewRule.verification`) says. One pass is open at a
 * time; each covers Work completed after the previous pass's last item.
 */
export async function openProductionVerificationPass(
	db: DbQueryClient,
	params: {
		orgId: string;
		now: string;
		cadence: Exclude<ProductionVerificationCadence, "off">;
		release?: { sha?: string; surface: string; evidenceUrl?: string };
	},
) {
	const { orgId, now, cadence } = params;
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	const checks = await getRunnerChecks(db, orgId);
	// Pending checks that policy no longer asks for, and landed Work that
	// never completed, join this pass.
	await completeWorkWaitingOnUnrequiredChecks(db, { orgId, now });
	await completeLandedWork(db, { orgId, now });
	// Each pass records one event; the newest of this cadence is the cursor
	// (idx_work_events_org_type_occurred).
	const [last] = await db
		.select({ workItemId: events.workItemId, payload: events.payload })
		.from(events)
		.where(
			and(
				eq(events.orgId, orgId),
				eq(events.eventType, PASS_EVENT),
				lte(events.occurredAt, now),
				// Hourly and after-release passes keep separate cursors.
				sql`${jsonRead(db, events.payload, ["cadence"])} = ${cadence}`,
			),
		)
		.orderBy(desc(events.occurredAt), desc(events.id))
		.limit(1);
	if (last) {
		const [previous] = await db
			.select({ disposition: items.disposition })
			.from(items)
			.where(and(eq(items.orgId, orgId), eq(items.id, last.workItemId)))
			.limit(1);
		// One pass is open at a time.
		if (
			previous?.disposition === "proposed" ||
			previous?.disposition === "accepted"
		)
			return undefined;
	}
	const cursor = last?.payload?.through;
	const since =
		typeof cursor === "string"
			? cursor
			: new Date(Date.parse(now) - FIRST_PASS_LOOKBACK_MS).toISOString();
	const completions = await db
		.select({ id: events.workItemId })
		.from(events)
		.where(
			and(
				eq(events.orgId, orgId),
				eq(events.eventType, "work.completed"),
				gt(events.occurredAt, since),
				lte(events.occurredAt, now),
			),
		)
		.orderBy(asc(events.occurredAt), asc(events.id))
		.limit(500);
	if (!completions.length) return undefined;
	const completedIn = (ids: string[]) =>
		db
			.select({
				id: items.id,
				title: items.title,
				projectId: items.projectId,
				riskLevel: items.riskLevel,
				workKind: items.workKind,
				completedAt: items.completedAt,
				acceptanceContract: items.acceptanceContract,
				accountableOwnerType: items.accountableOwnerType,
				accountableOwnerId: items.accountableOwnerId,
				stewardType: items.stewardType,
				stewardId: items.stewardId,
				objectiveId: items.objectiveId,
				workClass: items.workClass,
				purposeExceptionExpiresAt: items.purposeExceptionExpiresAt,
			})
			.from(items)
			.where(
				and(
					eq(items.orgId, orgId),
					inArray(items.id, ids),
					eq(items.disposition, "completed"),
					gt(items.completedAt, since),
					lte(items.completedAt, now),
					isNotNull(items.handedInAttemptId),
					eq(items.reviewPolicy, "none"),
					sql`${items.reviewOfWorkItemId} IS NULL`,
					sql`${jsonRead(db, items.metadata, ["reviewStep"])} IS NULL`,
					sql`${jsonRead(db, items.metadata, ["verificationPass"])} IS NULL`,
				),
			)
			.orderBy(asc(items.completedAt), asc(items.id))
			.limit(PASS_MAX_ITEMS);
	// Completion order across chunks of at most 50 bound ids.
	const completedRows: Awaited<ReturnType<typeof completedIn>> = [];
	for (const ids of chunkForBoundParams(
		[...new Set(completions.map((row) => row.id))],
		50,
	)) {
		completedRows.push(...(await completedIn(ids)));
		if (completedRows.length >= PASS_MAX_ITEMS) break;
	}
	completedRows.sort(
		(a, b) =>
			(a.completedAt ?? "").localeCompare(b.completedAt ?? "") ||
			a.id.localeCompare(b.id),
	);
	completedRows.splice(PASS_MAX_ITEMS);
	if (!completedRows.length) return undefined;
	const rules = await projectRules(
		db,
		orgId,
		completedRows.map((row) => row.projectId),
	);
	const bundle = completedRows.filter(
		(row) =>
			(rules.get(row.projectId ?? "")?.rule?.verification ??
				checks.verification) === cadence,
	);
	// The cursor moves past skipped rows too, so they are not read again.
	const through = completedRows.at(-1)!.completedAt!;
	if (!bundle.length) return undefined;
	const counts = new Map<string, number>();
	for (const row of bundle)
		if (row.projectId)
			counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
	const projectId =
		[...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
	const template =
		bundle.find((row) => row.projectId === projectId) ?? bundle[0]!;
	const id = crypto.randomUUID();
	const title = `Verify live: ${bundle.length} completed item${bundle.length === 1 ? "" : "s"}`;
	const metadata: Record<string, JsonValue> = {
		...workAcceptanceLabels({ title, riskLevel: "low" }, PASS_DONE),
		verificationPass: {
			cadence,
			since,
			through,
			workItemIds: bundle.map((row) => row.id),
			...(params.release
				? {
						release: {
							sha: params.release.sha ?? null,
							surface: params.release.surface,
							evidenceUrl: params.release.evidenceUrl ?? null,
						},
					}
				: {}),
		},
	};
	const inserted = await db.batch([
		db
			.insert(items)
			.values({
				id,
				orgId,
				title,
				description: passBrief(bundle, since, params.release),
				disposition: "accepted",
				workKind: "research",
				riskLevel: "low",
				reviewPolicy: "none",
				acceptanceContract: { version: 1, doneLooksLike: PASS_DONE },
				requiredCapabilities: [],
				requiredAuthorities: [],
				admissionSpecRevision: id,
				priority: "normal",
				accountableOwnerType: template.accountableOwnerType,
				accountableOwnerId: template.accountableOwnerId,
				stewardType: template.stewardType,
				stewardId: template.stewardId,
				objectiveId: template.objectiveId,
				workClass: template.workClass,
				purposeExceptionExpiresAt: template.purposeExceptionExpiresAt,
				projectId,
				executorType: "external_agent",
				executorId: "any-local",
				dispatchState: "ready",
				// One pass after each earlier pass, even when two triggers race.
				sourceIntentId: `production-verification:${cadence}:after:${last?.workItemId ?? "first"}`,
				metadata,
				createdAt: now,
				updatedAt: now,
				acceptedAt: now,
			})
			.onConflictDoNothing()
			.returning({ id: items.id }),
		db.insert(events).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					attemptId: sql<null>`NULL`.as("attempt_id"),
					eventType: sql<string>`${PASS_EVENT}`.as("event_type"),
					actorType: sql<"system">`'system'`.as("actor_type"),
					actorId: sql<string>`'production-verification'`.as("actor_id"),
					actorSessionId: sql<null>`NULL`.as("actor_session_id"),
					payload: sql<Record<string, JsonValue>>`${jsonParameter(db, {
						workItemVersion: 1,
						cadence,
						since,
						through,
						workItemIds: bundle.map((row) => row.id),
					})}`.as("payload"),
					occurredAt: sql<string>`${now}`.as("occurred_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, orgId),
						eq(items.id, id),
						eq(items.createdAt, now),
					),
				),
		),
	]);
	if (!inserted[0].length) return undefined;
	announceCommittedWorkItemChange(orgId, id);
	return { id, workItemIds: bundle.map((row) => row.id) };
}

/**
 * The hourly part of production verification: finish Work still waiting on
 * checks that policy no longer asks for, then open an hourly pass for each
 * organization that completed Work in the last hour.
 */
export async function runHourlyProductionVerification(
	db: DbQueryClient,
	now: string,
) {
	const events = coreTable(db, d1WorkEvents);
	// Organizations that completed or handed in Work in the last hour
	// (idx_work_events_occurred), plus those with a runner policy, which is
	// where Work handed in before this change still waits on checks.
	const recent = await db
		.selectDistinct({ orgId: events.orgId })
		.from(events)
		.where(
			and(
				gt(
					events.occurredAt,
					new Date(Date.parse(now) - 3_600_000).toISOString(),
				),
				lte(events.occurredAt, now),
				inArray(events.eventType, ["work.completed", "work.handed_in"]),
			),
		)
		.limit(100);
	const orgIds = new Set(recent.map((row) => row.orgId));
	if (coreStore(db) === "postgres")
		for (const orgId of await listRunnerPolicyOrgs(db)) orgIds.add(orgId);
	let passes = 0;
	for (const orgId of orgIds) {
		try {
			// Also completes Work still waiting on checks policy no longer asks for.
			if (
				await openProductionVerificationPass(db, {
					orgId,
					now,
					cadence: "hourly",
				})
			)
				passes++;
		} catch (error) {
			console.warn("[production-verification] hourly pass failed", {
				orgId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { verificationPasses: passes };
}
