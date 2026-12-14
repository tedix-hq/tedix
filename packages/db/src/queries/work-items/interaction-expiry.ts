import { LANE_FAILURE_DECISION_SOURCE } from "./lane-attempt-grants";
import { buildExpiredRunQuestionReview } from "./run-block";
import {
	auditWriteTable,
	auditReadColumns,
	auditReadTable,
	readAuditStores,
} from "../audit-delivery";
import { coreTable } from "../../core-store/client";
import { compareTimestampId, mergeLogStoreRows } from "../../utils/log-store";
import {
	anyIds,
	coreStore,
	jsonParameter,
	jsonRead,
} from "../../core-store/dialect";
import {
	interactionAuditTime,
	interactionDay,
	interactionColumns,
	interactionJsonType,
} from "./interaction-store";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { and, asc, desc, eq, exists, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workItems as d1WorkItems,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import {
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
} from "../../schema/work-factory";
import { policyPacks as d1PolicyPacks } from "../../schema/control-plane";
import {
	COORDINATION_TTL_DEFAULT_HOURS,
	COORDINATION_TTL_MAX_HOURS,
	COORDINATION_TTL_MIN_HOURS,
	REQUEST_TTL_DEFAULT_HOURS,
	REQUEST_TTL_MIN_HOURS,
	REQUEST_TTL_MAX_HOURS,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { humanOnlyAskReasons } from "@tedix/api-contract/utils/human-only-ask";
import { cardScheduleDates } from "@tedix/api-contract/utils/card-schedule";
import {
	DEFAULT_DECK_ROUTING,
	DecisionEnvelopeSchema,
	matchesDeckClass,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { platformCronCheckpoints as d1PlatformCronCheckpoints } from "../../schema/platform-cron-executions";
import { organizations as d1Organizations } from "../../schema/organizations";
import { WorkControlError, requireWorkItem } from "./factory-validation";
import {
	getWorkInteraction,
	type InteractionActor,
	validateActor,
} from "@tedix/db/queries/work-items/interactions";

/**
 * Expire an open question now: the lifecycle's non-destructive close. It
 * neither answers nor cancels the question. Null when it is no longer open at
 * `expectedVersion`.
 */
export async function expireWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return (
		(
			await db
				.update(workInteractions)
				.set({
					status: "expired",
					expiredAt: p.now,
					resolutionFence: crypto.randomUUID(),
					version: sql`${workInteractions.version}+1`,
				})
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						eq(workInteractions.status, "open"),
					),
				)
				.returning({ id: workInteractions.id })
		)[0] ?? null
	);
}

/**
 * The organization's `governancePolicy.coordinationTtlHours` from its newest
 * active policy pack, else the published system default, else 48 h; clamped
 * like `parseKernelGovernancePolicy`. Correlated on the outer interaction row.
 */
function interactionTtlHoursSql(db: DbQueryClient, request = false) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const policyPacks = coreTable(db, d1PolicyPacks);
	const field = [
		"governancePolicy",
		request ? "requestTtlHours" : "coordinationTtlHours",
	];
	const min = request ? REQUEST_TTL_MIN_HOURS : COORDINATION_TTL_MIN_HOURS;
	const max = request ? REQUEST_TTL_MAX_HOURS : COORDINATION_TTL_MAX_HOURS;
	const fallback = request
		? REQUEST_TTL_DEFAULT_HOURS
		: COORDINATION_TTL_DEFAULT_HOURS;
	const numeric = jsonRead(db, sql`pp.definition`, field, "number");
	return sql`${coreStore(db) === "postgres" ? sql`least` : sql`min`}(${max}, ${coreStore(db) === "postgres" ? sql`greatest` : sql`max`}(${min}, round(coalesce(
		(SELECT ${numeric} FROM ${policyPacks} pp WHERE pp.organization_id = ${workInteractions.orgId} AND pp.status = 'active' ORDER BY pp.version DESC LIMIT 1),
		(SELECT ${numeric} FROM ${policyPacks} pp WHERE pp.organization_id IS NULL AND pp.scope = 'system' AND pp.slug = 'system-default' AND pp.status = 'active' AND pp.published_at IS NOT NULL ORDER BY pp.version DESC LIMIT 1),
		${fallback}))))`;
}

const OBSOLETE_REQUEST_REASONS = {
	handoff_idle:
		"The handoff had no activity within the organization's request window.",
	request_unanswered:
		"Nobody answered within the organization's request window.",
	original_request_closed: "Its original request is no longer open.",
	expiry_passed: "Its expiry date passed.",
	coordination_stale:
		"It was a status update that nobody refreshed within the organization's coordination window.",
	work_closed: "Its Work is completed or cancelled.",
	triage_unavailable:
		"Turn triage was unavailable; retained on the agent's Work.",
	proposal_unanswered: "The proposal received no response for fourteen days.",
} as const;
type ObsoleteRequestCause = keyof typeof OBSOLETE_REQUEST_REASONS;

export function staleLaneReminder(db: DbQueryClient, now: string) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return sql`(${interactionJsonType(db, workInteractions.metadata, ["laneNudge"])} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} 'object' AND NOT EXISTS (
		SELECT 1 FROM work_interactions original
		WHERE original.org_id=${workInteractions.orgId}
		AND original.id=${jsonRead(db, workInteractions.metadata, ["laneNudge", "requestId"])}
		AND original.target_type=${workInteractions.targetType} AND original.target_id=${workInteractions.targetId}
		AND original.status='open' AND (original.expires_at IS NULL OR original.expires_at>${now})
	))`;
}

/** Effects and owner-only topics remain human decisions, including malformed declarations. */
function protectedExpiryRequest(row: WorkInteraction) {
	const m = row.metadata;
	const text = `${row.subject}\n${row.prompt}`;
	const d = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	const classId = String(
		(m.decisionDeck as Record<string, JsonValue> | undefined)?.classId ?? "",
	);
	return (
		Boolean(m.protected) ||
		m.schema === "tedix.outbound.v1" ||
		m.approvalOperation !== undefined ||
		Boolean(m.localImport) ||
		["high", "critical"].includes(String(m.riskLevel)) ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0)) ||
		(m.decisionDeck !== undefined &&
			(!d.success ||
				d.data.protectedEffects.length > 0 ||
				["approval", "outbound"].includes(d.data.kind))) ||
		matchesDeckClass(classId, DEFAULT_DECK_ROUTING.criticalClasses) ||
		DEFAULT_DECK_ROUTING.criticalQuestionPatterns.some((pattern) =>
			new RegExp(pattern, "i").test(text),
		) ||
		humanReservedActionClasses(text).length > 0 ||
		humanOnlyAskReasons(row.subject).length > 0 ||
		credentialCard(text, m)
	);
}

const EXPIRY_SCAN = "interaction-expiry:v1";
const EXPIRY_RECEIPT = "interaction.expiry.run";

async function readInteractionExpiryReceipts(
	db: DbQueryClient,
	orgId: string,
	limit: number,
	receiptId?: string,
) {
	const read = async (store: DbQueryClient) => {
		const auditEvents = auditReadTable(store);
		return store
			.select(auditReadColumns(store))
			.from(auditEvents)
			.where(
				and(
					eq(auditEvents.organizationId, orgId),
					eq(auditEvents.action, EXPIRY_RECEIPT),
					receiptId ? eq(auditEvents.id, receiptId) : undefined,
				),
			)
			.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
			.limit(limit);
	};
	const pages = await readAuditStores(db, read);
	return pages
		? mergeLogStoreRows(pages, { compare: compareTimestampId("desc"), limit })
		: read(db);
}

/**
 * Round-robin organizations and keyset pages within each organization. All lifecycle
 * writes, exact-id receipts and cursor advances commit in one D1 batch. The global
 * checkpoint CAS fences overlapping fires; every statement also checks that fence.
 * `limit` budgets ALL row writes, including receipts, notes and checkpoints.
 * Each organization's first visit is dry-run; only a later fire may enforce.
 */
export async function sweepObsoleteWorkInteractions(
	db: DbQueryClient,
	p: { now: string; limit: number; dryRun?: boolean },
) {
	const workItems = coreTable(db, d1WorkItems);
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const auditEvents = auditWriteTable(db);
	const platformCronCheckpoints = coreTable(db, d1PlatformCronCheckpoints);
	const organizations = coreTable(db, d1Organizations);
	const budget = Math.min(100, Math.max(0, Math.floor(p.limit)));
	const empty = {
		observed: 0,
		expired: 0,
		candidates: 0,
		writes: 0,
		dryRun: 0,
	};
	if (!Number.isFinite(budget) || budget < 3) return empty;
	const [previous] = await db
		.select()
		.from(platformCronCheckpoints)
		.where(eq(platformCronCheckpoints.scheduleId, EXPIRY_SCAN))
		.limit(1);
	if (previous && previous.through >= p.now) return empty;
	const runId = crypto.randomUUID();
	const gate = sql`EXISTS (SELECT 1 FROM ${platformCronCheckpoints} WHERE ${platformCronCheckpoints.scheduleId}=${EXPIRY_SCAN} AND ${platformCronCheckpoints.through}=${p.now} AND ${jsonRead(db, platformCronCheckpoints.cursor, ["tediId"])}=${runId})`;
	const orgs = await db
		.select({ id: organizations.id })
		.from(organizations)
		.where(
			exists(
				db
					.select({ id: workInteractions.id })
					.from(workInteractions)
					.where(
						and(
							eq(workInteractions.orgId, organizations.id),
							eq(workInteractions.status, "open"),
						),
					),
			),
		)
		.orderBy(
			sql`CASE WHEN ${organizations.id}>${previous?.cursor?.key ?? ""} THEN 0 ELSE 1 END`,
			asc(organizations.id),
		)
		.limit(10);
	if (!orgs.length) return empty;
	const cursors = new Map(
		(
			await db
				.select()
				.from(platformCronCheckpoints)
				.where(
					// bound-params: the organization query above selects at most ten IDs.
					anyIds(
						db,
						platformCronCheckpoints.scheduleId,
						orgs.map((org) => `${EXPIRY_SCAN}:${org.id}`),
					),
				)
		).map((row) => [row.scheduleId, row]),
	);
	const statements = [];
	let writes = 1,
		observed = 0,
		candidates = 0,
		dryRuns = 0;
	let lastOrg = previous?.cursor?.key ?? "";
	const fences: string[] = [];
	const unanswered = sql`NOT EXISTS (SELECT 1 FROM ${workInteractionResponses} WHERE ${workInteractionResponses.orgId}=${workInteractions.orgId} AND ${workInteractionResponses.interactionId}=${workInteractions.id})`;
	const passedExpiry = sql`(${workInteractions.expiresAt} IS NOT NULL AND ${workInteractions.expiresAt}<=${p.now})`;
	const staleCoordination = sql`(${workInteractions.kind}='coordination' AND ${workInteractions.targetType}='user' AND ${workInteractions.expiresAt} IS NULL AND ${interactionDay(db, sql`coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "refreshedAt"])}, ${jsonRead(db, workInteractions.metadata, ["refreshedAt"])}, ${workInteractions.createdAt})`)} <= ${interactionDay(db, sql`${p.now}`)} - ${interactionTtlHoursSql(db)} / 24.0)`;
	const workHandoff = sql`(${workInteractions.kind}='handoff' AND ${workInteractions.workItemId} IS NOT NULL)`;
	const requestCutoff = sql`${interactionDay(db, sql`${p.now}`)} - ${interactionTtlHoursSql(db, true)} / 24.0`;
	const usesRequestWindow = sql`${workInteractions.expiresAt} IS NULL AND coalesce(${workInteractions.source}, '') NOT IN ('lane-dispatch-blocker', ${LANE_FAILURE_DECISION_SOURCE})`;
	const staleAsk = sql`(${usesRequestWindow} AND NOT ${workHandoff} AND ${workInteractions.kind} IN ('question','input','handoff') AND ${workInteractions.targetType}='user' AND ${interactionDay(db, workInteractions.createdAt)} <= ${requestCutoff})`;
	const lastResponse = sql`(SELECT max(${workInteractionResponses.respondedAt}) FROM ${workInteractionResponses} WHERE ${workInteractionResponses.orgId}=${workInteractions.orgId} AND ${workInteractionResponses.interactionId}=${workInteractions.id})`;
	// Compare stored ISO instants as text: metadata is caller-supplied and a
	// malformed refresh timestamp must not abort the organization's Postgres sweep.
	const lastActivity = sql`${coreStore(db) === "postgres" ? sql`greatest` : sql`max`}(${workInteractions.createdAt},
		coalesce(${lastResponse}, ''), coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "refreshedAt"])}, ''),
		coalesce(${jsonRead(db, workInteractions.metadata, ["refreshedAt"])}, ''))`;
	const handoffCutoff =
		coreStore(db) === "postgres"
			? sql`to_char((${p.now}::timestamptz - ${interactionTtlHoursSql(db, true)} * interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
			: sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${p.now}, '-' || ${interactionTtlHoursSql(db, true)} || ' hours')`;
	const staleHandoff = sql`(${workHandoff} AND ${usesRequestWindow} AND ${lastActivity} <= ${handoffCutoff})`;
	const terminalWork = sql`(${workInteractions.kind} IN ('question','input','handoff') AND EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${workInteractions.orgId} AND ${workItems.id}=${workInteractions.workItemId} AND ${workItems.disposition} IN ('completed','cancelled')))`;
	const triageUnavailable = sql`(${jsonRead(db, workInteractions.metadata, ["schema"])}='tedix.decision-capture.v1' AND ${jsonRead(db, workInteractions.metadata, ["triage", "status"])} ${coreStore(db) === "postgres" ? sql`IS DISTINCT FROM` : sql`IS NOT`} 'ok')`;
	const legacyProposal = sql`(${jsonRead(db, workInteractions.metadata, ["schema"])}='tedix.work-proposal.v1' AND ${workInteractions.expiresAt} IS NULL AND ${interactionDay(db, workInteractions.createdAt)}<=${interactionDay(db, sql`${p.now}`)}-14)`;
	const obsolete = sql`(${staleHandoff} OR (${workHandoff} AND ${passedExpiry}) OR (${unanswered} AND (${staleLaneReminder(db, p.now)} OR ${passedExpiry} OR ${staleCoordination} OR ${staleAsk} OR ${terminalWork} OR ${triageUnavailable} OR ${legacyProposal})))`;
	for (const org of orgs) {
		if (writes + 2 > budget) break;
		const checkpointId = `${EXPIRY_SCAN}:${org.id}`;
		const cursor = cursors.get(checkpointId);
		const dryRun = p.dryRun !== false && (!cursor || p.dryRun === true);
		// Do not rotate past an organization without enough budget to serve it.
		if (!dryRun && writes + 4 > budget) break;
		const rows = await db
			.select({
				...interactionColumns(db),
				cause: sql<ObsoleteRequestCause>`CASE
                    WHEN ${staleLaneReminder(db, p.now)} THEN 'original_request_closed'
                    WHEN ${passedExpiry} THEN 'expiry_passed'
                    WHEN ${triageUnavailable} THEN 'triage_unavailable'
                    WHEN ${terminalWork} THEN 'work_closed'
                    WHEN ${staleCoordination} THEN 'coordination_stale'
                    WHEN ${workHandoff} THEN 'handoff_idle'
                    WHEN ${staleAsk} THEN 'request_unanswered'
                    ELSE 'proposal_unanswered' END`.as("obsolete_cause"),
			})
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, org.id),
					eq(workInteractions.status, "open"),
					obsolete,
				),
			)
			.orderBy(
				sql`CASE WHEN (${workInteractions.createdAt},${workInteractions.id})>(${cursor?.cursor?.changedAt ?? ""},${cursor?.cursor?.key ?? ""}) THEN 0 ELSE 1 END`,
				asc(workInteractions.createdAt),
				asc(workInteractions.id),
			)
			.limit(100);
		const fence = `${runId}:${org.id}`;
		fences.push(fence);
		const ids: string[] = [];
		let last = cursor?.cursor ?? null;
		writes += 2;
		for (const row of rows) {
			const note =
				row.workItemId && row.metadata.schema !== "tedix.decision-capture.v1";
			const expiresRunQuestion =
				row.workItemId &&
				row.metadata.source === "work-run-block" &&
				row.kind === "question" &&
				row.cause === "expiry_passed";
			const cost = 1 + (note ? 1 : 0) + (expiresRunQuestion ? 1 : 0);
			if (!dryRun && writes + cost > budget) break;
			observed++;
			last = { changedAt: row.createdAt, key: row.id, tediId: "" };
			if (
				protectedExpiryRequest(row) ||
				row.dueAt !== null ||
				Object.entries(row.metadata).some(
					([key, value]) =>
						value != null &&
						["due", "dueat", "duedate", "deadline"].includes(
							key.replace(/[\s_-]/g, "").toLowerCase(),
						),
				) ||
				cardScheduleDates(row).some(
					(date) => Date.parse(date) > Date.parse(p.now),
				) ||
				(typeof (
					row.metadata.followThrough as Record<string, JsonValue> | undefined
				)?.snoozedUntil === "string" &&
					String(
						(row.metadata.followThrough as Record<string, JsonValue>)
							.snoozedUntil,
					) > p.now)
			)
				continue;
			ids.push(row.id);
			candidates++;
			if (dryRun) continue;
			writes += cost;
			statements.push(
				db
					.update(workInteractions)
					.set({
						status: "expired",
						expiredAt: p.now,
						resolutionFence: fence,
						version: sql`${workInteractions.version}+1`,
					})
					.where(
						and(
							gate,
							eq(workInteractions.orgId, row.orgId),
							eq(workInteractions.id, row.id),
							eq(workInteractions.version, row.version),
							eq(workInteractions.status, "open"),
							coreStore(db) === "postgres"
								? sql`${workInteractions.metadata}=${jsonParameter(db, row.metadata)}`
								: sql`json(${workInteractions.metadata})=json(${JSON.stringify(row.metadata)})`,
							obsolete,
						),
					),
			);
			if (expiresRunQuestion && row.workItemId) {
				const review = await buildExpiredRunQuestionReview(db, {
					orgId: org.id,
					workItemId: row.workItemId,
					interactionId: row.id,
					at: p.now,
					fence: sql`EXISTS (SELECT 1 FROM ${workInteractions} expired
						WHERE expired.org_id = ${org.id} AND expired.id = ${row.id}
							AND expired.status = 'expired' AND expired.resolution_fence = ${fence})`,
				});
				if (review) statements.push(review.statement);
			}
			if (note)
				statements.push(
					db.insert(workItemComments).select(
						db
							.select({
								id: sql<string>`${crypto.randomUUID()}`.as("id"),
								workItemId: sql<string>`${row.workItemId}`.as("workItemId"),
								orgId: sql<string>`${org.id}`.as("orgId"),
								authorType: sql<string>`'system'`.as("authorType"),
								authorId: sql<string>`'tedix'`.as("authorId"),
								body: sql<string>`${`Closed obsolete request: ${row.subject}. ${OBSOLETE_REQUEST_REASONS[row.cause]}`}`.as(
									"body",
								),
								metadata:
									sql<string>`${jsonParameter(db, { source: "interaction-expiry", requestId: row.id, cause: row.cause, runId })}`.as(
										"metadata",
									),
								createdAt: sql<string>`${p.now}`.as("createdAt"),
							})
							.from(workInteractions)
							.where(
								and(
									gate,
									eq(workInteractions.orgId, org.id),
									eq(workInteractions.id, row.id),
									eq(workInteractions.resolutionFence, fence),
								),
							),
					),
				);
		}
		if (dryRun) dryRuns++;
		const metadata = {
			runId,
			mode: dryRun ? "dry_run" : "enforce",
			candidateIds: ids,
			fence,
			at: p.now,
		};
		statements.push(
			db.insert(auditEvents).select(
				db
					.select({
						id: sql<string>`${fence}`.as("id"),
						organizationId: sql<string>`${org.id}`.as("organizationId"),
						actorId: sql<string>`'interaction-expiry'`.as("actorId"),
						actorType: sql<string>`'service'`.as("actorType"),
						action: sql<string>`${EXPIRY_RECEIPT}`.as("action"),
						resourceType: sql<string>`'work_interaction'`.as("resourceType"),
						resourceId: sql<string>`${runId}`.as("resourceId"),
						metadata:
							// Drive exact-ID probes from this bounded page, rather than
							// scanning all of the organization's expired request history.
							sql`${coreStore(db) === "postgres" ? sql`jsonb_set(${jsonParameter(db, metadata)}, '{expiredIds}', (SELECT coalesce(jsonb_agg(expired.id), '[]'::jsonb) FROM work_interactions expired WHERE ${anyIds(db, sql`expired.id`, ids)} AND expired.org_id=${org.id} AND expired.resolution_fence=${fence} AND expired.status='expired'))` : sql`json_set(${JSON.stringify(metadata)},'$.expiredIds',json((SELECT json_group_array(expired.id) FROM json_each(${JSON.stringify(ids)}) candidates CROSS JOIN work_interactions expired ON expired.id=candidates.value WHERE expired.org_id=${org.id} AND expired.resolution_fence=${fence} AND expired.status='expired')))`}`.as(
								"metadata",
							),
						timestamp: sql<number>`${interactionAuditTime(db, p.now)}`.as(
							"timestamp",
						),
					})
					.from(platformCronCheckpoints)
					.where(
						and(eq(platformCronCheckpoints.scheduleId, EXPIRY_SCAN), gate),
					),
			),
		);
		statements.push(
			db
				.insert(platformCronCheckpoints)
				.select(
					db
						.select({
							scheduleId: sql<string>`${checkpointId}`.as("scheduleId"),
							through: sql<string>`${p.now}`.as("through"),
							cursor: sql<
								string | null
							>`${dryRun ? null : JSON.stringify(last)}`.as("cursor"),
						})
						.from(platformCronCheckpoints)
						.where(
							and(eq(platformCronCheckpoints.scheduleId, EXPIRY_SCAN), gate),
						),
				)
				.onConflictDoUpdate({
					target: platformCronCheckpoints.scheduleId,
					set: { through: p.now, cursor: dryRun ? null : last },
					setWhere: gate,
				}),
		);
		lastOrg = org.id;
	}
	const claim = db
		.insert(platformCronCheckpoints)
		.values({
			scheduleId: EXPIRY_SCAN,
			through: p.now,
			cursor: { changedAt: p.now, key: lastOrg, tediId: runId },
		})
		.onConflictDoUpdate({
			target: platformCronCheckpoints.scheduleId,
			set: {
				through: p.now,
				cursor: { changedAt: p.now, key: lastOrg, tediId: runId },
			},
			setWhere: previous
				? eq(platformCronCheckpoints.through, previous.through)
				: sql`FALSE`,
		})
		.returning({ id: platformCronCheckpoints.scheduleId });
	const [claimed] = await db.batch([claim, ...statements]);
	if (!claimed.length) return empty;
	const readReceipts = async (store: DbQueryClient) => {
		const table = auditReadTable(store);
		return store
			.select({ id: table.id, metadata: table.metadata })
			.from(table)
			.where(anyIds(store, table.id, fences));
	};
	const pages = await readAuditStores(db, readReceipts);
	const receipts = pages ? mergeLogStoreRows(pages) : await readReceipts(db);
	return {
		observed,
		candidates,
		expired: receipts.reduce(
			(n, r) =>
				n +
				(Array.isArray(r.metadata?.expiredIds)
					? r.metadata.expiredIds.length
					: 0),
			0,
		),
		writes,
		dryRun: dryRuns,
	};
}

/** Restore one receipted expiry as a new request; terminal history is immutable. */
export async function restoreExpiredWorkInteraction(
	db: DbQueryClient,
	p: {
		id?: string;
		orgId: string;
		interactionId: string;
		receiptId: string;
		expectedVersion: number;
		actor: InteractionActor;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	await validateActor(db, p.orgId, p.actor);
	if (p.actor.type !== "user")
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Only the addressed person can restore an expired request",
		);
	const [receipt] = await readInteractionExpiryReceipts(
		db,
		p.orgId,
		1,
		p.receiptId,
	);
	const ids = receipt?.metadata?.expiredIds;
	if (
		!receipt ||
		!Array.isArray(ids) ||
		!ids.includes(p.interactionId) ||
		Date.parse(p.now) - receipt.timestamp.getTime() > 7 * 86400000 ||
		Date.parse(p.now) < receipt.timestamp.getTime()
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Restore requires a matching expiry receipt no older than seven days",
		);
	const row = await getWorkInteraction(db, {
		orgId: p.orgId,
		interactionId: p.interactionId,
	});
	if (
		!row ||
		row.targetType !== "user" ||
		row.targetId !== p.actor.id ||
		row.status !== "expired" ||
		row.version !== p.expectedVersion ||
		row.resolutionFence !== receipt.metadata?.fence
	)
		throw new WorkControlError(
			"CONFLICT",
			"Expired request changed or belongs to another recipient",
		);
	const work = row.workItemId
		? await requireWorkItem(db, p.orgId, row.workItemId)
		: null;
	if (work && ["completed", "cancelled"].includes(work.disposition))
		throw new WorkControlError("NOT_ELIGIBLE", "Restore requires active Work");
	const metadata: Record<string, JsonValue> = {
		...row.metadata,
		restoredFrom: { id: row.id, receiptId: p.receiptId },
		refreshedAt: p.now,
	};
	// A restored FYI gets a fresh window rather than inheriting its old refresh clock.
	if (
		metadata.notification &&
		typeof metadata.notification === "object" &&
		!Array.isArray(metadata.notification)
	)
		metadata.notification = { ...metadata.notification, refreshedAt: p.now };
	const id = p.id ?? crypto.randomUUID();
	const [restored] = await db
		.insert(workInteractions)
		.select(
			db
				.select({
					orgId: workInteractions.orgId,
					workItemId: workInteractions.workItemId,
					caseId: workInteractions.caseId,
					projectId: workInteractions.projectId,
					kind: workInteractions.kind,
					subject: workInteractions.subject,
					prompt: workInteractions.prompt,
					creatorType: sql<string>`'user'`.as("creatorType"),
					creatorId: sql<string>`${p.actor.id}`.as("creatorId"),
					targetType: workInteractions.targetType,
					targetId: workInteractions.targetId,
					dueAt: workInteractions.dueAt,
					createdAt: sql<string>`${p.now}`.as("createdAt"),
					metadata: sql<string>`${jsonParameter(db, metadata)}`.as("metadata"),
					id: sql<string>`${id}`.as("id"),
					status: sql<string>`'open'`.as("status"),
					version: sql<number>`1`.as("version"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						eq(workInteractions.status, "expired"),
						eq(workInteractions.resolutionFence, row.resolutionFence!),
						sql`NOT EXISTS (SELECT 1 FROM work_interaction_responses WHERE org_id=${p.orgId} AND interaction_id=${p.interactionId})`,
						sql`NOT EXISTS (SELECT 1 FROM work_interactions successor WHERE successor.org_id=${p.orgId} AND ${jsonRead(db, sql`successor.metadata`, ["restoredFrom", "id"])}=${p.interactionId} AND ${jsonRead(db, sql`successor.metadata`, ["restoredFrom", "receiptId"])}=${p.receiptId})`,
						sql`NOT EXISTS (SELECT 1 FROM work_items source WHERE source.org_id=${p.orgId} AND source.id=${row.workItemId} AND source.disposition IN ('completed','cancelled'))`,
					),
				),
		)
		.onConflictDoNothing()
		.returning({ id: workInteractions.id });
	return restored ?? null;
}
