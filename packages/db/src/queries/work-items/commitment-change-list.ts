import {
	and,
	eq,
	exists,
	gt,
	isNull,
	lte,
	notExists,
	notInArray,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { type SQLiteTable } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import { memoryFacts } from "../../schema/memory-facts";
import { organizationMembers } from "../../schema/organization-members";
import { tedis } from "../../schema/tedis";
import { workInteractions } from "../../schema/work-interactions";
import type { CommitmentWakeSource } from "../../schema/commitment-wake-outbox";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import {
	type CommitmentChange,
	binary,
	indexedBy,
	twoDaysAfter,
} from "./commitment-changes";
import {
	type CommitmentWakeCursor,
	type CommitmentWakeDueRow,
	isCommitmentSessionWake,
} from "./commitment-wakes";

/** Queue reads seek one canonical source; catch-up reads indexed time windows. */
export async function listCommitmentChanges(
	db: DbClient,
	after: string,
	through: string,
	environment: string,
	page?: {
		limit: number;
		cursor: CommitmentWakeCursor | null;
		source?: Pick<
			CommitmentWakeDueRow,
			"orgId" | "sourceKind" | "sourceId" | "changeKey"
		> & { id?: string };
		/** Stops before the next query once the caller has given up on the read. */
		signal?: AbortSignal;
	},
): Promise<CommitmentChange[]> {
	const limit = page ? Math.max(1, Math.min(100, Math.floor(page.limit))) : 100;
	const cursor = page?.cursor;
	const source = page?.source;
	// A session wake covers every change for one tedi in its window.
	const sessionTedi =
		source?.id && isCommitmentSessionWake({ id: source.id })
			? source.sourceId
			: null;
	const sourceFilter = (kind: CommitmentWakeSource, orgColumn: string) =>
		!source
			? sql`TRUE`
			: sessionTedi
				? sql`${sql.identifier(orgColumn)} = ${source.orgId}`
				: source.sourceKind !== kind
					? sql`FALSE`
					: sql`${sql.identifier(orgColumn)} = ${source.orgId} AND id = ${source.sourceId}`;
	const columns = {
		key: sql.identifier("key"),
		changedAt: sql.identifier("changedAt"),
		tediId: sql.identifier("tediId"),
	};
	const pageFilter = sql`WHERE ${source?.changeKey ? sql`${columns.key} = ${source.changeKey}` : sql`TRUE`}
		AND ${sessionTedi ? sql`${columns.tediId} = ${sessionTedi}` : sql`TRUE`}
		AND ${cursor ? sql`(${binary(db, columns.changedAt)}, ${binary(db, columns.key)}, ${binary(db, columns.tediId)}) > (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId})` : sql`TRUE`}`;
	const outcome = jsonRead(db, sql`e.payload`, ["outcome"]);
	// SQLite needs CROSS JOIN to fix the loop order; Postgres rejects CROSS JOIN ... ON.
	const orderedJoin =
		coreStore(db) === "postgres" ? sql`JOIN` : sql`CROSS JOIN`;
	const attemptNumberIndex = indexedBy(db, "uniq_work_attempt_number");
	const resolved = sql`r.resolves_request = ${booleanValue(db, true)}`;
	// D1 rejects the eight-term compound scan; keep each statement to four terms.
	// Raw: these compound scans need AS MATERIALIZED windows and a fixed join order, which Drizzle cannot emit.
	const statements = [
		sql`
		WITH recent_work_events AS MATERIALIZED (
			SELECT * FROM work_events
			WHERE occurred_at > ${after} AND occurred_at <= ${through} AND ${sourceFilter("work_event", "org_id")}
		), resolved_work_approvals AS MATERIALIZED (
			SELECT * FROM work_approval_proposals WHERE resolved_at > ${after} AND resolved_at <= ${through} AND ${sourceFilter("work_approval", "org_id")}
		), resolved_tedi_approvals AS MATERIALIZED (
			SELECT * FROM tedi_approval_requests WHERE resolved_at > ${after} AND resolved_at <= ${through} AND ${sourceFilter("tedi_approval", "org_id")}
		), changes AS (
			SELECT 'work:' || e.id AS key, w.org_id AS "orgId", t.id AS "tediId", t.slug,
				'work' AS kind, w.id AS "objectId",
				CASE WHEN e.event_type = 'attempt.settled' THEN ${outcome} ELSE e.event_type END AS state,
				e.occurred_at AS "changedAt"
			-- CROSS JOIN fixes the loop order: the two-minute event window drives
			-- the Work Item seek, then the tenant's tedis. A plain JOIN let SQLite
			-- start from every tedi of every tenant and walk each tenant's whole
			-- work_items index per tedi (273k rows read per window on 23 Oct 2026).
			FROM recent_work_events e ${orderedJoin} work_items w ON w.id = e.work_item_id AND w.org_id = e.org_id
			${orderedJoin} tedis t ON t.organization_id = w.org_id AND t.status = 'active'
				AND ((w.accountable_owner_type = 'tedi' AND w.accountable_owner_id = t.id)
				OR (w.steward_type = 'tedi' AND w.steward_id = t.id)
				OR EXISTS (SELECT 1 FROM projects p WHERE p.org_id = w.org_id AND p.id = w.project_id AND p.lead_tedi_id = t.id)
				OR EXISTS (SELECT 1 FROM work_attempts a${attemptNumberIndex} WHERE a.org_id = w.org_id AND a.work_item_id = w.id AND a.executor_type = 'tedi' AND a.executor_id = t.id))
			WHERE w.disposition NOT IN ('completed', 'cancelled')
				AND NOT (e.actor_type = 'tedi' AND e.actor_id = t.id)
				AND (e.event_type NOT IN ('lane.stale', 'attempt.expired') OR NOT EXISTS (
					SELECT 1 FROM work_attempts a${attemptNumberIndex}
					WHERE a.org_id = w.org_id AND a.work_item_id = w.id
						AND a.runtime_state = 'running' AND a.expires_at > ${through}
						AND a.heartbeat_at > e.occurred_at))
				AND (e.event_type IN ('work.accepted', 'work.specification_updated', 'attempt.expired', 'lane.stale')
					OR (e.event_type = 'attempt.settled' AND (
						${outcome} = 'failed'
						OR (e.actor_type = 'external_agent' AND ${outcome} = 'succeeded'))))
			UNION ALL
			SELECT 'approval:' || p.id || ':' || p.version, p.org_id, t.id, t.slug,
				'approval', p.id, p.status, p.resolved_at
			FROM resolved_work_approvals p JOIN work_approval_decisions d ON d.proposal_id = p.id
			JOIN tedis t ON t.organization_id = p.org_id AND t.status = 'active' AND p.requester_type = 'tedi' AND p.requester_id = t.id
			JOIN work_items w${indexedBy(db, "uniq_work_items_org_id")} ON w.id = p.work_item_id AND w.org_id = p.org_id
			WHERE p.resolved_at > ${after} AND p.resolved_at <= ${through} AND p.status IN ('approved', 'rejected')
				AND w.disposition NOT IN ('completed', 'cancelled') AND NOT (d.decider_type = 'tedi' AND d.decider_id = t.id)
			UNION ALL
			SELECT 'tedi-approval:' || p.id || ':' || p.status, p.org_id, t.id, t.slug,
				'approval', p.id, p.status, p.resolved_at
			FROM resolved_tedi_approvals p JOIN tedis t ON t.id = p.tedi_id AND t.organization_id = p.org_id AND t.status = 'active'
			-- A policy decision is recorded already resolved; nothing waited on it.
			-- Waking for those sent builder about 580 empty turns a day (22 Nov 2026).
			WHERE p.resolved_at > ${after} AND p.resolved_at <= ${through} AND p.resolved_by NOT IN (t.id, 'policy') AND p.status IN ('approved', 'rejected') AND p.workflow_id IS NULL
		)
		SELECT DISTINCT key, "orgId", "tediId", slug, kind, "objectId", state, "changedAt" FROM changes
	`,
		sql`
		WITH recent_responses AS MATERIALIZED (
			SELECT * FROM work_interaction_responses WHERE responded_at > ${after} AND responded_at <= ${through} AND ${sourceFilter("interaction_response", "org_id")}
		), overdue_interactions AS MATERIALIZED (
			SELECT * FROM work_interactions WHERE due_at > ${after} AND due_at <= ${through} AND ${sourceFilter("interaction", "org_id")}
		), completed_gadgets AS MATERIALIZED (
			SELECT * FROM os_gadget_executions WHERE completed_at > ${after} AND completed_at <= ${through} AND ${sourceFilter("gadget", "organization_id")}
		), completed_skills AS MATERIALIZED (
			SELECT * FROM skill_runs WHERE completed_at > ${after} AND completed_at <= ${through} AND ${sourceFilter("skill", "organization_id")}
		), changes AS (
			SELECT 'interaction:' || r.id AS key, i.org_id AS "orgId", t.id AS "tediId", t.slug,
				'interaction' AS kind, i.id AS "objectId", 'answered' AS state, r.responded_at AS "changedAt"
			FROM recent_responses r JOIN work_interactions i ON i.id = r.interaction_id AND i.org_id = r.org_id
			JOIN tedis t ON t.organization_id = i.org_id AND t.status = 'active' AND i.creator_type = 'tedi' AND i.creator_id = t.id
			WHERE r.responded_at > ${after} AND r.responded_at <= ${through} AND ${resolved}
				AND NOT (r.responder_type = 'tedi' AND r.responder_id = t.id)
				AND (i.work_item_id IS NULL OR EXISTS (SELECT 1 FROM work_items w WHERE w.id = i.work_item_id AND w.org_id = i.org_id AND w.disposition NOT IN ('completed', 'cancelled')))
			UNION ALL
			SELECT 'interaction-overdue:' || i.id || ':' || i.due_at, i.org_id, t.id, t.slug,
				'interaction', i.id, 'overdue', i.due_at
			FROM overdue_interactions i JOIN tedis t ON t.organization_id = i.org_id AND t.status = 'active'
				AND ((i.creator_type = 'tedi' AND i.creator_id = t.id) OR
					(t.scope = 'personal' AND i.target_type = 'user' AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=i.org_id AND m.user_id=i.target_id AND m.status='active' AND m.user_id=t.owner_user_id)))
			WHERE i.status = 'open' AND i.due_at > ${after} AND i.due_at <= ${through}
				AND (i.expires_at IS NULL OR i.expires_at > ${through})
				AND (i.work_item_id IS NULL OR EXISTS (SELECT 1 FROM work_items w WHERE w.id = i.work_item_id AND w.org_id = i.org_id AND w.disposition NOT IN ('completed', 'cancelled')))
			UNION ALL
			SELECT 'factory:' || g.id || ':' || g.status, g.organization_id, t.id, t.slug,
				'factory_run', g.id, g.status, g.completed_at
			FROM completed_gadgets g JOIN tedis t ON t.id = g.tedi_id AND t.organization_id = g.organization_id AND t.status = 'active'
			WHERE g.completed_at > ${after} AND g.completed_at <= ${through} AND g.status IN ('failed', 'completed')
				AND g.runtime_environment = ${environment}
				AND (g.work_item_id IS NULL OR EXISTS (SELECT 1 FROM work_items w WHERE w.id = g.work_item_id AND w.org_id = g.organization_id AND w.disposition NOT IN ('completed', 'cancelled')))
			UNION ALL
			SELECT 'skill:' || s.id || ':' || s.execution_epoch || ':' || s.status, s.organization_id, t.id, t.slug,
				'factory_run', s.id, s.status, s.completed_at
			FROM completed_skills s JOIN tedis t ON t.id = s.tedi_id AND t.organization_id = s.organization_id AND t.status = 'active'
			WHERE s.completed_at > ${after} AND s.completed_at <= ${through} AND s.status IN ('failed', 'completed') AND s.runtime_environment = ${environment}
				AND (s.work_item_id IS NOT NULL OR s.origin_tedi_run_id IS NOT NULL)
				AND NOT EXISTS (SELECT 1 FROM os_gadget_executions g WHERE g.run_id = s.id AND g.organization_id = s.organization_id AND g.runtime_environment = s.runtime_environment)
				AND (s.work_item_id IS NULL OR EXISTS (SELECT 1 FROM work_items w WHERE w.id = s.work_item_id AND w.org_id = s.organization_id AND w.disposition NOT IN ('completed', 'cancelled')))
		)
		SELECT DISTINCT key, "orgId", "tediId", slug, kind, "objectId", state, "changedAt" FROM changes
	`,
		sql`
		WITH overdue_work AS MATERIALIZED (
			SELECT * FROM work_items WHERE deadline > ${after} AND deadline <= ${through} AND ${sourceFilter("work_item", "org_id")}
			UNION ALL
			-- A plain OR lets SQLite scan every NULL deadline instead of seeking due_date.
			SELECT * FROM work_items${indexedBy(db, "idx_work_items_due_date")}
			WHERE due_date > ${after} AND due_date <= ${through} AND deadline IS NULL AND ${sourceFilter("work_item", "org_id")}
		), changes AS (
			SELECT 'overdue:' || w.id || ':' || coalesce(w.deadline, w.due_date) AS key, w.org_id AS "orgId", t.id AS "tediId", t.slug,
				'work' AS kind, w.id AS "objectId", 'overdue' AS state, coalesce(w.deadline, w.due_date) AS "changedAt"
			FROM overdue_work w JOIN tedis t ON t.organization_id = w.org_id AND t.status = 'active'
				AND w.accountable_owner_type = 'tedi' AND w.accountable_owner_id = t.id
			WHERE w.disposition NOT IN ('completed', 'cancelled')
		)
		SELECT DISTINCT key, "orgId", "tediId", slug, kind, "objectId", state, "changedAt" FROM changes
		`,
	];
	const t = coreTable(db, tedis);
	const m = coreTable(db, organizationMembers);
	const w = coreTable(db, workItems);
	const a = coreTable(db, workAttempts);
	const wi = coreTable(db, workInteractions);
	const mf = coreTable(db, memoryFacts);
	const hinted = <T extends SQLiteTable>(table: T, index: string): T | SQL =>
		source || coreStore(db) === "postgres"
			? table
			: sql`${table}${indexedBy(db, index)}`;
	const personalMembers = and(
		eq(m.organizationId, t.organizationId),
		eq(m.userId, t.ownerUserId),
		eq(m.status, "active"),
	);
	const memberWork = hinted(w, "idx_work_items_accountable_owner");
	const memberOwnsWork = and(
		eq(w.orgId, m.organizationId),
		eq(w.accountableOwnerType, "user"),
		eq(w.accountableOwnerId, m.userId),
	);
	const workDue = sql`coalesce(${w.deadline}, ${w.dueDate})`;
	const workTouched = sql`coalesce(${w.updatedAt}, ${w.acceptedAt}, ${w.createdAt})`;
	const idleAfter = new Date(Date.parse(after) - 172_800_000).toISOString();
	const idleThrough = new Date(Date.parse(through) - 172_800_000).toISOString();
	const change = (
		key: SQL,
		orgId: SQLWrapper,
		kind: CommitmentChange["kind"],
		objectId: SQLWrapper,
		state: SQL,
		changedAt: SQL,
	) => ({
		key: sql<string>`${key}`.as("key"),
		orgId: sql<string>`${orgId}`.as("orgId"),
		tediId: sql<string>`${t.id}`.as("tediId"),
		slug: sql<string>`${t.slug}`.as("slug"),
		kind: sql<CommitmentChange["kind"]>`${kind}`.as("kind"),
		objectId: sql<string>`${objectId}`.as("objectId"),
		state: sql<string>`${state}`.as("state"),
		changedAt: sql<string>`${changedAt}`.as("changedAt"),
	});
	const builderSource = (
		kind: CommitmentWakeSource,
		orgColumn: SQLWrapper,
		idColumn: SQLWrapper,
	): SQL | undefined =>
		!source
			? undefined
			: sessionTedi
				? sql`${orgColumn} = ${source.orgId}`
				: source.sourceKind === kind
					? sql`${orgColumn} = ${source.orgId} AND ${idColumn} = ${source.sourceId}`
					: sql`FALSE`;
	const builders = [
		db
			.select(
				change(
					sql`'member-overdue:' || ${w.id}`,
					w.orgId,
					"work",
					w.id,
					sql`'overdue'`,
					workDue,
				),
			)
			.from(t)
			.innerJoin(m, personalMembers)
			.innerJoin(memberWork, memberOwnsWork)
			.where(
				and(
					eq(t.scope, "personal"),
					eq(t.status, "active"),
					notInArray(w.disposition, ["completed", "cancelled"]),
					builderSource("work_item", w.orgId, w.id),
					sql`${workDue} > ${after}`,
					sql`${workDue} <= ${through}`,
				),
			),
		db
			.select(
				change(
					sql`'idle:' || ${w.id}`,
					w.orgId,
					"work",
					w.id,
					sql`'idle'`,
					twoDaysAfter(db, workTouched),
				),
			)
			.from(t)
			.innerJoin(m, personalMembers)
			.innerJoin(memberWork, memberOwnsWork)
			.where(
				and(
					eq(t.scope, "personal"),
					eq(t.status, "active"),
					eq(w.disposition, "accepted"),
					builderSource("work_item", w.orgId, w.id),
					sql`${workTouched} > ${idleAfter}`,
					sql`${workTouched} <= ${idleThrough}`,
					notExists(
						db
							.select({ one: sql`1` })
							.from(hinted(a, "uniq_work_attempt_number"))
							.where(
								and(
									eq(a.orgId, w.orgId),
									eq(a.workItemId, w.id),
									eq(a.runtimeState, "running"),
									gt(a.expiresAt, through),
								),
							),
					),
				),
			),
		db
			.select(
				change(
					sql`'interaction-idle:' || ${wi.id}`,
					wi.orgId,
					"interaction",
					wi.id,
					sql`'idle'`,
					twoDaysAfter(db, wi.createdAt),
				),
			)
			.from(t)
			.innerJoin(m, personalMembers)
			.innerJoin(
				hinted(wi, "idx_work_interactions_target_status"),
				and(
					eq(wi.orgId, m.organizationId),
					eq(wi.targetType, "user"),
					eq(wi.targetId, m.userId),
					eq(wi.status, "open"),
				),
			)
			.where(
				and(
					eq(t.scope, "personal"),
					eq(t.status, "active"),
					builderSource("interaction", wi.orgId, wi.id),
					isNull(wi.dueAt),
					gt(wi.createdAt, idleAfter),
					lte(wi.createdAt, idleThrough),
					or(isNull(wi.expiresAt), gt(wi.expiresAt, through)),
					or(
						isNull(wi.workItemId),
						exists(
							db
								.select({ one: sql`1` })
								.from(w)
								.where(
									and(
										eq(w.orgId, wi.orgId),
										eq(w.id, wi.workItemId),
										notInArray(w.disposition, ["completed", "cancelled"]),
									),
								),
						),
					),
				),
			),
		db
			.select(
				change(
					sql`'memory:' || ${mf.id}`,
					mf.organizationId,
					"memory",
					mf.id,
					sql`'overdue'`,
					jsonRead(db, mf.metadata, ["dueAt"]),
				),
			)
			.from(hinted(mf, "idx_memory_facts_type"))
			.innerJoin(
				t,
				and(
					eq(t.id, mf.tediId),
					eq(t.organizationId, mf.organizationId),
					eq(t.status, "active"),
				),
			)
			.where(
				and(
					// Not in the typed fact-type enum, but stored by commitment capture.
					builderSource("memory", mf.organizationId, mf.id),
					sql`${mf.factType} = 'commitment'`,
					isNull(mf.archivedAt),
					isNull(mf.validTo),
					notInArray(mf.reviewStatus, ["rejected", "superseded", "disputed"]),
					sql`${jsonRead(db, mf.metadata, ["dueAt"])} > ${after}`,
					sql`${jsonRead(db, mf.metadata, ["dueAt"])} <= ${through}`,
				),
			),
	];
	const groups: CommitmentChange[][] = [];
	for (const [index, statement] of statements.entries()) {
		if (
			source &&
			!sessionTedi &&
			![
				["work_event", "work_approval", "tedi_approval"],
				["interaction_response", "interaction", "gadget", "skill"],
				["work_item"],
			][index]!.includes(source.sourceKind)
		)
			continue;
		page?.signal?.throwIfAborted();
		groups.push(
			await db.all<CommitmentChange>(
				sql`SELECT * FROM (${statement}) AS page ${pageFilter} ORDER BY ${binary(db, columns.changedAt)}, ${binary(db, columns.key)}, ${binary(db, columns.tediId)} LIMIT ${limit}`,
			),
		);
	}
	for (const [index, builder] of builders.entries()) {
		if (
			source &&
			!sessionTedi &&
			["work_item", "work_item", "interaction", "memory"][index] !==
				source.sourceKind
		)
			continue;
		page?.signal?.throwIfAborted();
		const changes = builder.as("changes");
		groups.push(
			await db
				.select()
				.from(changes)
				.where(
					and(
						source?.changeKey ? eq(changes.key, source.changeKey) : undefined,
						sessionTedi ? eq(changes.tediId, sessionTedi) : undefined,
						cursor
							? sql`(${changes.changedAt}, ${changes.key}, ${changes.tediId}) > (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId})`
							: undefined,
					),
				)
				.orderBy(
					binary(db, changes.changedAt),
					binary(db, changes.key),
					binary(db, changes.tediId),
				)
				.limit(limit),
		);
	}
	return groups
		.flat()
		.sort((a, b) => {
			for (const field of ["changedAt", "key", "tediId"] as const) {
				if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
			}
			return 0;
		})
		.slice(0, limit);
}
