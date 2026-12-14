import { eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { platformCronCheckpoints as d1PlatformCronCheckpoints } from "../../schema/platform-cron-executions";
import {
	type ContinuityScope,
	type ContinuityScopeSlice,
} from "./stall-recovery";
import {
	historyOwner,
	laterActivity,
	readContinuityHistory,
	readContinuityScopeSlice,
	type ContinuityHistorySeen,
} from "./continuity-history";

export interface StallRecoveryCursor {
	after: string;
	pending?: ContinuityScopeSlice[];
	atEnd?: boolean;
}

const STALL_RECOVERY_SCOPES_PER_TICK = 5;

/**
 * One cron tick reads at most 1,000 Work Items, rather than draining every
 * continuation of a 100-scope page in the same invocation. Partial counts
 * stay in the durable checkpoint; only complete scopes may trigger recovery.
 * At most five scopes reach history assessment or wake delivery in a tick.
 */
export async function readStallRecoveryPage(
	db: DbQueryClient,
	cursor: StallRecoveryCursor,
	environment: string,
): Promise<StallRecoveryCursor & { scopes: ContinuityScope[] }> {
	const workBudget = 1_000;
	let slices: ContinuityScopeSlice[];
	let after = cursor.after;
	let atEnd = cursor.atEnd ?? false;
	if (cursor.pending?.[0]?.workEnd === null) {
		slices = cursor.pending;
	} else if (cursor.pending?.length) {
		const [partial, ...rest] = cursor.pending;
		const [more] = await readContinuityScopeSlice(db, {
			after: "",
			orgId: undefined,
			environment,
			scopeLimit: 1,
			only: partial!.key,
			workAfter: partial!.workEnd,
			workLimit: workBudget,
		});
		slices = more
			? [
					...rest,
					{
						...more,
						pendingCount: partial!.pendingCount + more.pendingCount,
						failedCount: partial!.failedCount + more.failedCount,
						lastActivityAt: laterActivity(
							partial!.lastActivityAt,
							more.lastActivityAt,
						)!,
					},
				]
			: rest;
	} else {
		slices = await readContinuityScopeSlice(db, {
			after,
			orgId: undefined,
			environment,
			scopeLimit: STALL_RECOVERY_SCOPES_PER_TICK,
			workAfter: null,
			workLimit: workBudget / STALL_RECOVERY_SCOPES_PER_TICK,
			recoveryOnly: true,
		});
		after = slices.at(-1)?.key ?? "";
		atEnd = slices.length < STALL_RECOVERY_SCOPES_PER_TICK;
	}
	// Older checkpoints can contain a 100-scope page. Drain those without
	// exceeding the new assessment budget or discarding any continuation.
	const complete = slices
		.filter((scope) => scope.workEnd === null)
		.slice(0, STALL_RECOVERY_SCOPES_PER_TICK);
	const completed = new Set(complete.map((scope) => scope.key));
	const pending = slices.filter((scope) => !completed.has(scope.key));
	const workspaces: ContinuityHistorySeen = new Map();
	const sessions = new Map<string, string | null>();
	const links: Array<{ key: string; owner: string }> = [];
	if (complete.length) {
		for (const row of await readContinuityHistory(
			db,
			complete,
			environment,
			workspaces,
		)) {
			if (row.source === "session") sessions.set(row.key!, row.activity);
			else if (row.source === "link")
				links.push({ key: row.key!, owner: historyOwner(row.orgId!, row.id!) });
			else
				workspaces.set(
					historyOwner(row.orgId!, row.id!),
					laterActivity(row.activity, row.startedActivity),
				);
		}
	}
	const activity = new Map(sessions);
	for (const link of links)
		activity.set(
			link.key,
			laterActivity(
				activity.get(link.key) ?? null,
				workspaces.get(link.owner) ?? null,
			),
		);
	const scopes = complete.map(
		({ workEnd: _workEnd, objectiveId: _objectiveId, ...scope }) => ({
			...scope,
			lastActivityAt: laterActivity(
				scope.lastActivityAt,
				activity.get(scope.key) ?? null,
			)!,
		}),
	);
	return {
		after: atEnd && !pending.length ? "" : after,
		...(pending.length ? { pending, atEnd } : {}),
		scopes,
	};
}

/** Environment-specific progress survives isolate recycling and cron receipt retention. */
export async function getStallRecoveryCheckpoint(
	db: DbQueryClient,
	environment: string,
) {
	const platformCronCheckpoints = coreTable(db, d1PlatformCronCheckpoints);
	const [row] = await db
		.select()
		.from(platformCronCheckpoints)
		.where(
			eq(
				platformCronCheckpoints.scheduleId,
				stallCheckpointKey(db, environment),
			),
		)
		.limit(1);
	return row?.through ?? null;
}

/** A delayed tick cannot overwrite a checkpoint advanced by another invocation. */
export async function advanceStallRecoveryCheckpoint(
	db: DbQueryClient,
	environment: string,
	previous: string | null,
	next: string,
) {
	const platformCronCheckpoints = coreTable(db, d1PlatformCronCheckpoints);
	await db
		.insert(platformCronCheckpoints)
		.values({ scheduleId: stallCheckpointKey(db, environment), through: next })
		.onConflictDoUpdate({
			target: platformCronCheckpoints.scheduleId,
			set: { through: next },
			setWhere:
				previous === null
					? coreStore(db) === "d1"
						? sql`0`
						: sql`false`
					: eq(platformCronCheckpoints.through, previous),
		});
}

function stallCheckpointKey(db: object, environment: string) {
	// A D1 rowid continuation cannot resume a Postgres text-ID scan.
	return coreStore(db) === "d1"
		? `stall-recovery:${environment}`
		: `stall-recovery:postgres:${environment}`;
}
