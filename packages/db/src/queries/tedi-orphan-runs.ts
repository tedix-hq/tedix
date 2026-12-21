import {
	and,
	asc,
	eq,
	exists,
	isNotNull,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { type AnySQLiteColumn, alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, jsonRead } from "../core-store/dialect";
import { chatDispatchIdempotency as schemaChatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import {
	insertTediRuntimeEvent,
	type TediRuntimeEventInsert,
	type TediRuntimeEventRow,
} from "./tedi-runtime-event-writes";

export type OrphanRunCandidate = {
	tediId: string;
	organizationId: string;
	runId: string;
	conversationId: string | null;
	runtimeBackend: TediRuntimeEventRow["runtimeBackend"];
	runtimeExternalId: string | null;
	startedEventId: string;
	startedAt: string;
	/** A durable success signal exists but the terminal event was lost. */
	succeededLost: boolean;
};

// A workstation wake, clone, install, and full test can legitimately run for
// 8-12 minutes without a progress event. Keep the orphan age and activity
// window above that gap so the sweep does not seal live coding work.
const ORPHAN_DEFAULT_AGE_MINUTES = 12;
const ORPHAN_DEFAULT_ACTIVITY_WINDOW_MINUTES = 12;
const ORPHAN_DEFAULT_LIMIT = 100;
// The lower bound prevents every two-minute sweep from rescanning the complete
// runtime-event ledger. A swept run receives a terminal row and cannot become a
// candidate again, so seven days is safely wider than the recovery cadence.
const ORPHAN_DEFAULT_LOOKBACK_DAYS = 7;

type RuntimeEventAlias = Record<
	"tediId" | "runId" | "kind" | "payload" | "createdAt",
	AnySQLiteColumn
>;

export async function findOrphanRuns(
	db: DbClient,
	options: {
		now?: Date;
		organizationId?: string;
		dueIds?: string[];
		orphanAgeMinutes?: number;
		activityWindowMinutes?: number;
		lookbackDays?: number;
		limit?: number;
	} = {},
): Promise<OrphanRunCandidate[]> {
	const chatDispatchIdempotency = coreTable(db, schemaChatDispatchIdempotency);
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	const now = options.now ?? new Date();
	const orphanAgeMinutes =
		options.orphanAgeMinutes ?? ORPHAN_DEFAULT_AGE_MINUTES;
	const activityWindowMinutes =
		options.activityWindowMinutes ?? ORPHAN_DEFAULT_ACTIVITY_WINDOW_MINUTES;
	const limit = options.limit ?? ORPHAN_DEFAULT_LIMIT;
	const lookbackDays = options.lookbackDays ?? ORPHAN_DEFAULT_LOOKBACK_DAYS;
	const organizationId = options.organizationId ?? null;
	// The fleet sweep intentionally stays unscoped. Org-scoped health reads add
	// an indexable outer predicate and fence every correlated alias to the same
	// organization so malformed cross-org rows cannot suppress a candidate.
	// Kind filters stay SQL literals so the planner sees the same statement shape.
	const run = tediRuntimeEvents;
	const ok = alias(tediRuntimeEvents, "ok");
	const term = alias(tediRuntimeEvents, "term");
	const act = alias(tediRuntimeEvents, "act");
	const own = alias(tediRuntimeEvents, "own");
	const ar = alias(tediRuntimeEvents, "ar");
	const res = alias(tediRuntimeEvents, "res");
	const map = alias(chatDispatchIdempotency, "map");
	const mappedTerm = alias(tediRuntimeEvents, "mapped_term");
	const mappedAct = alias(tediRuntimeEvents, "mapped_act");
	const sameOrganization = (correlated: AnySQLiteColumn) =>
		organizationId ? eq(correlated, run.organizationId) : undefined;
	const sameRun = (correlated: RuntimeEventAlias) =>
		and(eq(correlated.tediId, run.tediId), eq(correlated.runId, run.runId));
	const successfulCompletion = (event: RuntimeEventAlias) =>
		and(
			sql`${event.kind} = 'message.completed'`,
			sql`COALESCE(LOWER(${jsonRead(db, event.payload, ["status"])}), '')
				NOT IN ('failed', 'error', 'canceled', 'cancelled')`,
			sql`${jsonRead(db, event.payload, ["error"])} IS NULL`,
		);
	const recentActivity = (event: RuntimeEventAlias) =>
		and(
			sql`${event.kind} IN ('message.delta', 'tool.started', 'tool.completed', 'tool.failed', 'message.progress', 'step.completed', 'step.retry')`,
			sql`${event.createdAt} >= ${activityCutoff}`,
		);
	const orphanCutoff = new Date(
		now.getTime() - orphanAgeMinutes * 60_000,
	).toISOString();
	const activityCutoff = new Date(
		now.getTime() - activityWindowMinutes * 60_000,
	).toISOString();
	const lookbackFloor = new Date(
		now.getTime() - lookbackDays * 24 * 60 * 60_000,
	).toISOString();
	const nowIso = now.toISOString();
	const one = { one: sql`1` };

	const rows = await db
		.select({
			id: sql<string>`${run.id}`.as("id"),
			tedi_id: sql<string>`${run.tediId}`.as("tedi_id"),
			organization_id: sql<string>`${run.organizationId}`.as("organization_id"),
			run_id: sql<string>`${run.runId}`.as("run_id"),
			conversation_id: sql<string | null>`${run.conversationId}`.as(
				"conversation_id",
			),
			runtime_backend: sql<
				TediRuntimeEventRow["runtimeBackend"]
			>`${run.runtimeBackend}`.as("runtime_backend"),
			runtime_external_id: sql<string | null>`${run.runtimeExternalId}`.as(
				"runtime_external_id",
			),
			created_at: sql<string>`${run.createdAt}`.as("created_at"),
			succeeded_lost: sql<number>`${exists(
				db
					.select(one)
					.from(ok)
					.where(
						and(
							sameRun(ok),
							sameOrganization(ok.organizationId),
							successfulCompletion(ok),
						),
					),
			)}`
				.mapWith(Number)
				.as("succeeded_lost"),
		})
		.from(
			coreStore(db) === "postgres" || options.dueIds
				? run
				: organizationId
					? sql`${run} INDEXED BY idx_tedi_runtime_events_org_unfinished`
					: sql`${run} INDEXED BY idx_tedi_runtime_events_unfinished`,
		)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				options.dueIds ? anyIds(db, run.id, options.dueIds) : undefined,
				sql`${run.kind} = 'run.started'`,
				eq(run.terminalSeen, 0),
				isNotNull(run.runId),
				organizationId ? eq(run.organizationId, organizationId) : undefined,
				sql`${run.createdAt} < ${orphanCutoff}`,
				sql`${run.createdAt} > ${lookbackFloor}`,
				notExists(
					db
						.select(one)
						.from(term)
						.where(
							and(
								sameRun(term),
								sameOrganization(term.organizationId),
								sql`${term.kind} IN ('run.completed', 'run.failed', 'run.canceled')`,
							),
						),
				),
				notExists(
					db
						.select(one)
						.from(act)
						.where(
							and(
								sameRun(act),
								sameOrganization(act.organizationId),
								recentActivity(act),
							),
						),
				),
				// A runtime that is re-driving this run after a transient loss
				// (isolate memory reset, platform Workflows error) owns it until the
				// lease it recorded expires; sealing it now would fail a child the
				// pending retry is about to rerun.
				notExists(
					db
						.select(one)
						.from(own)
						.where(
							and(
								sameRun(own),
								sameOrganization(own.organizationId),
								sql`${own.kind} = 'step.retry'`,
								sql`${jsonRead(db, own.payload, ["retryOwnedUntil"])} > ${nowIso}`,
							),
						),
				),
				notExists(
					db
						.select(one)
						.from(ar)
						.where(
							and(
								sameRun(ar),
								sameOrganization(ar.organizationId),
								sql`${ar.kind} = 'approval.requested'`,
								notExists(
									db
										.select(one)
										.from(res)
										.where(
											and(
												eq(res.tediId, ar.tediId),
												eq(res.runId, ar.runId),
												sameOrganization(res.organizationId),
												sql`${res.kind} = 'approval.resolved'`,
											),
										),
								),
							),
						),
				),
				notExists(
					db
						.select(one)
						.from(map)
						.where(
							and(
								eq(map.tediId, run.tediId),
								eq(map.conversationId, run.conversationId),
								eq(map.idempotencyKey, run.runId),
								sameOrganization(map.organizationId),
								isNotNull(map.runId),
								sql`${map.runId} != ${run.runId}`,
								or(
									exists(
										db
											.select(one)
											.from(mappedTerm)
											.where(
												and(
													eq(mappedTerm.tediId, run.tediId),
													eq(mappedTerm.runId, map.runId),
													sameOrganization(mappedTerm.organizationId),
													or(
														sql`${mappedTerm.kind} IN ('run.completed', 'run.failed', 'run.canceled')`,
														successfulCompletion(mappedTerm),
													),
												),
											),
									),
									exists(
										db
											.select(one)
											.from(mappedAct)
											.where(
												and(
													eq(mappedAct.tediId, run.tediId),
													eq(mappedAct.runId, map.runId),
													sameOrganization(mappedAct.organizationId),
													recentActivity(mappedAct),
												),
											),
									),
								),
							),
						),
				),
			),
		)
		.orderBy(asc(run.createdAt))
		.limit(limit);

	return rows.map((row) => ({
		tediId: row.tedi_id,
		organizationId: row.organization_id,
		runId: row.run_id,
		conversationId: row.conversation_id,
		runtimeBackend:
			(row.runtime_backend as TediRuntimeEventRow["runtimeBackend"]) ??
			"cloudflare-agents",
		runtimeExternalId: row.runtime_external_id,
		startedEventId: row.id,
		startedAt: row.created_at,
		succeededLost: row.succeeded_lost === 1,
	}));
}

export async function insertOrphanTerminalEvent(
	db: DbClient,
	input: TediRuntimeEventInsert & TenantScope,
): Promise<boolean> {
	input = { ...input, ...normalizeTenantScope(input) };
	return (await insertTediRuntimeEvent(db, input)) !== null;
}
