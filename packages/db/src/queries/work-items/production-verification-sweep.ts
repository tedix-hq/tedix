import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	lte,
	sql,
} from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ProductionVerificationCadence } from "@tedix/api-contract/schemas/runner-policy";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter, jsonRead } from "../../core-store/dialect";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { getRunnerChecks, listRunnerPolicyOrgs } from "../runner-policy";
import { workAcceptanceLabels } from "./acceptance-labels";
import {
	completeLandedWork,
	completeWorkWaitingOnUnrequiredChecks,
} from "./production-verification-closeout";
import { getProjectReviewRules } from "./project-review-rules";

/** Work bundled into one pass; the rest waits for the next one. */
const PASS_MAX_ITEMS = 25;
/** How far back the first pass of an organization looks. */
const FIRST_PASS_LOOKBACK_MS = 24 * 3_600_000;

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
	const rules = await getProjectReviewRules(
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
