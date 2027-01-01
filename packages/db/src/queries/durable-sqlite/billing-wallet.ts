/**
 * Reads and writes of one organization wallet's Durable Object SQLite
 * (`wallet-store/schema.ts`). Every function is synchronous: the wallet runs
 * its checks and writes for one charge without yielding to another request.
 */
import {
	and,
	asc,
	desc,
	eq,
	gt,
	isNotNull,
	isNull,
	lt,
	notExists,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type {
	WalletCreditRuns,
	WalletCreditRunsInput,
} from "@tedix/api-contract/schemas/billing-wallet";
import type { WalletStoreDb } from "../../wallet-store/store";
import {
	walletBudgetAlerts,
	walletBudgetSpend,
	walletEventBudgets,
	walletEvents,
	walletMemberKeyUsage,
} from "../../wallet-store/schema";

export type WalletEvent = typeof walletEvents.$inferSelect;
export type WalletBudgetAlert = typeof walletBudgetAlerts.$inferSelect;

const MICROS_PER_CREDIT = 1_000_000;

/** Unflushed credits whose real amount is known: settled, or reported by the ended call. */
const used = and(
	isNull(walletEvents.flushedAt),
	or(eq(walletEvents.settled, true), isNotNull(walletEvents.reportedAt)),
);

const awaitingSettlement = and(
	isNull(walletEvents.flushedAt),
	eq(walletEvents.settled, false),
	isNotNull(walletEvents.reportedAt),
);

/** Charges and holds that still count: used, or set aside for work in progress. */
function live(nowMs: number) {
	return and(
		isNull(walletEvents.flushedAt),
		or(
			used,
			eq(walletEvents.kind, "code_run"),
			gt(walletEvents.expiresAt, nowMs),
		),
	);
}

const eventCredits =
	sql<number>`coalesce(${walletEvents.toolRunMicroCredits} / 1000000.0, ${walletEvents.credits})`.mapWith(
		Number,
	);
const creditSum =
	sql<number>`round(coalesce(sum(${eventCredits}), 0), 6)`.mapWith(Number);

export function findWalletEventCredits(
	db: WalletStoreDb,
	eventId: string,
): number | undefined {
	return db
		.select({ credits: eventCredits })
		.from(walletEvents)
		.where(eq(walletEvents.eventId, eventId))
		.get()?.credits;
}

export function insertWalletEvent(
	db: WalletStoreDb,
	event: typeof walletEvents.$inferInsert,
): void {
	db.insert(walletEvents).values(event).run();
}

/** The unposted runs, including the claim whose core write may be in flight. */
export function pendingWalletToolRuns(db: WalletStoreDb, periodStart: string) {
	return db
		.select({
			runs: sql<number>`count(*)`.mapWith(Number),
			flushId: sql<string | null>`max(${walletEvents.flushId})`,
		})
		.from(walletEvents)
		.where(
			and(
				eq(walletEvents.periodStart, periodStart),
				eq(walletEvents.kind, "code_run"),
				isNull(walletEvents.flushedAt),
			),
		)
		.get()!;
}

/**
 * Credits of live unflushed charges and holds, optionally for one tedi or
 * member. `usedOnly` leaves out what is set aside for work in progress.
 */
export function pendingWalletCredits(
	db: WalletStoreDb,
	p: {
		nowMs: number;
		tediId?: string;
		userId?: string;
		periodStart?: string;
		usageResetThroughMs?: number | null;
		kind?: WalletEvent["kind"];
		usedOnly?: boolean;
		awaitingSettlement?: boolean;
		includeFlushedToolRuns?: boolean;
	},
): number {
	return (
		db
			.select({ total: creditSum })
			.from(walletEvents)
			.where(
				and(
					p.awaitingSettlement
						? awaitingSettlement
						: or(
								p.usedOnly ? used : live(p.nowMs),
								p.includeFlushedToolRuns
									? and(
											isNotNull(walletEvents.flushedAt),
											gt(walletEvents.toolRunMicroCredits, 0),
										)
									: undefined,
							),
					p.includeFlushedToolRuns
						? eq(walletEvents.toolRunCapReset, false)
						: undefined,
					p.tediId === undefined
						? undefined
						: eq(walletEvents.tediId, p.tediId),
					p.userId === undefined
						? undefined
						: eq(walletEvents.userId, p.userId),
					p.periodStart === undefined
						? undefined
						: eq(walletEvents.periodStart, p.periodStart),
					p.usageResetThroughMs == null
						? undefined
						: gt(walletEvents.at, p.usageResetThroughMs),
					p.kind === undefined ? undefined : eq(walletEvents.kind, p.kind),
				),
			)
			.get()?.total ?? 0
	);
}

const runId = sql<
	string | null
>`json_extract(${walletEvents.holdContext}, '$.runId')`;
const callSource = sql<
	string | null
>`json_extract(${walletEvents.holdContext}, '$.metadata.source')`;

/**
 * The runs of positive model-call events that match, newest first by `newest`.
 * SQLite takes the plain columns of a max() query from the row that holds the
 * maximum, so they describe each run's newest call.
 */
function walletRuns<T extends Record<string, SQL.Aliased>>(
	db: WalletStoreDb,
	p: {
		matching: SQL | undefined;
		newest: typeof walletEvents.reportedAt | typeof walletEvents.settledAt;
		userId: string | null;
		amounts: T;
		limit: number;
	},
) {
	const newestAt = sql<number>`max(${p.newest})`.mapWith(Number);
	const rows = db
		.select({
			runId: runId.as("run_id"),
			source: callSource.as("call_source"),
			tediId: walletEvents.tediId,
			userId: walletEvents.userId,
			calls: sql<number>`count(*)`.mapWith(Number).as("calls"),
			holdId: walletEvents.eventId,
			idempotencyKey: walletEvents.idempotencyKey,
			ranAt: walletEvents.at,
			newestAt: newestAt.as("newest_at"),
			...p.amounts,
		})
		.from(walletEvents)
		.where(
			and(
				p.matching,
				eq(walletEvents.kind, "ai"),
				gt(walletEvents.credits, 0),
				p.userId === null ? undefined : eq(walletEvents.userId, p.userId),
			),
		)
		.groupBy(
			sql`coalesce(${runId}, ${callSource} || strftime(' %Y-%m-%dT%H', ${walletEvents.at} / 1000, 'unixepoch'), ${walletEvents.eventId})`,
			walletEvents.tediId,
			walletEvents.userId,
		)
		.orderBy(desc(newestAt), asc(walletEvents.eventId))
		.limit(p.limit + 1)
		.all();
	return { rows: rows.slice(0, p.limit), hasMore: rows.length > p.limit };
}

/** Runs whose estimates Overview counts as used, and runs charged lately. */
export function listWalletCreditRuns(
	db: WalletStoreDb,
	p: WalletCreditRunsInput & { chargedSinceMs: number; limit: number },
): WalletCreditRuns {
	const { userId, limit } = p;
	const pending = walletRuns(db, {
		matching: and(
			awaitingSettlement,
			eq(walletEvents.periodStart, p.periodStart),
			p.usageResetThroughMs === undefined
				? undefined
				: gt(walletEvents.at, p.usageResetThroughMs),
		),
		newest: walletEvents.reportedAt,
		userId,
		amounts: {
			estimatedCredits: sql<number>`sum(${walletEvents.credits})`
				.mapWith(Number)
				.as("run_estimated"),
		},
		limit,
	});
	const charged = walletRuns(db, {
		matching: gt(walletEvents.settledAt, p.chargedSinceMs),
		newest: walletEvents.settledAt,
		userId,
		amounts: {
			// A call without an estimate leaves the run's estimate unknown.
			estimatedCredits: sql<
				number | null
			>`case when count(${walletEvents.estimatedCredits}) = count(*) then sum(${walletEvents.estimatedCredits}) end`.as(
				"run_estimated",
			),
			chargedCredits: sql<number>`sum(${walletEvents.credits})`
				.mapWith(Number)
				.as("run_charged"),
		},
		limit,
	});
	return {
		pending: {
			items: pending.rows.map(({ newestAt, ...run }) => ({
				...run,
				reportedAt: newestAt,
			})),
			hasMore: pending.hasMore,
		},
		charged: {
			items: charged.rows.map(({ newestAt, ...run }) => ({
				...run,
				chargedAt: newestAt,
			})),
			hasMore: charged.hasMore,
			since: p.chargedSinceMs,
		},
	};
}

/** A credit usage reset clears actor spend while keeping the run and its price. */
export function resetWalletToolRunCaps(
	db: WalletStoreDb,
	p: {
		periodStart: string;
		throughMs: number;
		subject?: { kind: "tedi" | "member"; id: string };
	},
): void {
	db.update(walletEvents)
		.set({ toolRunCapReset: true })
		.where(
			and(
				eq(walletEvents.periodStart, p.periodStart),
				gt(walletEvents.toolRunMicroCredits, 0),
				sql`${walletEvents.at} <= ${p.throughMs}`,
				p.subject
					? eq(
							p.subject.kind === "tedi"
								? walletEvents.tediId
								: walletEvents.userId,
							p.subject.id,
						)
					: undefined,
			),
		)
		.run();
}

export function memberKeyCredits(
	db: WalletStoreDb,
	p: { userId: string; periodStart: string },
): number {
	return (
		db
			.select({
				total:
					sql<number>`coalesce(sum(${walletMemberKeyUsage.credits}), 0)`.mapWith(
						Number,
					),
			})
			.from(walletMemberKeyUsage)
			.where(
				and(
					eq(walletMemberKeyUsage.userId, p.userId),
					eq(walletMemberKeyUsage.periodStart, p.periodStart),
				),
			)
			.get()?.total ?? 0
	);
}

export function findMemberKeyAdmission(
	db: WalletStoreDb,
	idempotencyKey: string,
) {
	return db
		.select()
		.from(walletMemberKeyUsage)
		.where(eq(walletMemberKeyUsage.idempotencyKey, idempotencyKey))
		.get();
}

export function insertMemberKeyAdmission(
	db: WalletStoreDb,
	row: typeof walletMemberKeyUsage.$inferInsert,
) {
	db.insert(walletMemberKeyUsage).values(row).run();
	db.delete(walletMemberKeyUsage)
		.where(lt(walletMemberKeyUsage.periodStart, row.periodStart))
		.run();
}

/**
 * Millionths of a credit a budget has spent: flushed spend plus live model
 * calls. A tool run counts at its flush, once its real price is known.
 */
export function walletBudgetSpent(
	db: WalletStoreDb,
	p: { budgetId: string; nowMs: number },
): number {
	const flushed =
		db
			.select({ microCredits: walletBudgetSpend.microCredits })
			.from(walletBudgetSpend)
			.where(eq(walletBudgetSpend.budgetId, p.budgetId))
			.get()?.microCredits ?? 0;
	const pending =
		db
			.select({ total: creditSum })
			.from(walletEvents)
			.innerJoin(
				walletEventBudgets,
				eq(walletEventBudgets.eventId, walletEvents.eventId),
			)
			.where(
				and(
					eq(walletEventBudgets.budgetId, p.budgetId),
					or(
						eq(walletEvents.kind, "ai"),
						isNotNull(walletEvents.toolRunMicroCredits),
					),
					live(p.nowMs),
				),
			)
			.get()?.total ?? 0;
	return flushed + pending * MICROS_PER_CREDIT;
}

export function countWalletEventAgainst(
	db: WalletStoreDb,
	p: { eventId: string; budgetIds: string[] },
): void {
	if (p.budgetIds.length === 0) return;
	db.insert(walletEventBudgets)
		.values(p.budgetIds.map((budgetId) => ({ eventId: p.eventId, budgetId })))
		.onConflictDoNothing()
		.run();
}

export function uncountWalletEvent(db: WalletStoreDb, eventId: string): void {
	db.delete(walletEventBudgets)
		.where(eq(walletEventBudgets.eventId, eventId))
		.run();
}

/** Queue a budget crossing for the alarm; false when it was already queued. */
export function queueWalletBudgetAlert(
	db: WalletStoreDb,
	alert: Omit<typeof walletBudgetAlerts.$inferInsert, "deliveredAt">,
): boolean {
	return (
		db
			.insert(walletBudgetAlerts)
			.values(alert)
			.onConflictDoNothing()
			.returning({ budgetId: walletBudgetAlerts.budgetId })
			.all().length > 0
	);
}

export function listUndeliveredWalletBudgetAlerts(
	db: WalletStoreDb,
	limit: number,
): WalletBudgetAlert[] {
	return db
		.select()
		.from(walletBudgetAlerts)
		.where(isNull(walletBudgetAlerts.deliveredAt))
		.orderBy(asc(walletBudgetAlerts.at))
		.limit(limit)
		.all();
}

export function markWalletBudgetAlertDelivered(
	db: WalletStoreDb,
	p: {
		budgetId: string;
		limitMicros: number;
		percent: 80 | 100;
		nowMs: number;
	},
): void {
	db.update(walletBudgetAlerts)
		.set({ deliveredAt: p.nowMs })
		.where(
			and(
				eq(walletBudgetAlerts.budgetId, p.budgetId),
				eq(walletBudgetAlerts.limitMicros, p.limitMicros),
				eq(walletBudgetAlerts.percent, p.percent),
			),
		)
		.run();
}

/** Delete an unflushed Code Mode charge; true when there was one. */
export function deleteUnflushedCodeRun(
	db: WalletStoreDb,
	eventId: string,
): boolean {
	return (
		db
			.delete(walletEvents)
			.where(
				and(
					eq(walletEvents.eventId, eventId),
					eq(walletEvents.kind, "code_run"),
					isNull(walletEvents.flushId),
				),
			)
			.returning({ eventId: walletEvents.eventId })
			.all().length > 0
	);
}

/** The prices of an unflushed Code Mode run, if it exists. */
export function findUnflushedCodeRunPrice(db: WalletStoreDb, eventId: string) {
	return db
		.select({
			fx: walletEvents.microUsdPerEur,
			microCredits: walletEvents.toolRunMicroCredits,
		})
		.from(walletEvents)
		.where(
			and(
				eq(walletEvents.eventId, eventId),
				eq(walletEvents.kind, "code_run"),
				isNull(walletEvents.flushId),
			),
		)
		.get();
}

export function settleWalletCodeRun(
	db: WalletStoreDb,
	p: {
		eventId: string;
		anonymousLoads: number;
		namedLoads: number;
		credits?: number;
	},
): void {
	db.update(walletEvents)
		.set({
			anonymousLoads: p.anonymousLoads,
			namedLoads: p.namedLoads,
			settled: true,
			...(p.credits === undefined ? {} : { credits: p.credits }),
		})
		.where(eq(walletEvents.eventId, p.eventId))
		.run();
}

/**
 * Claim settled charges (and Code Mode charges never settled before
 * `unsettledBeforeMs`) for one flush, unless an earlier claim is still
 * unflushed: a failed flush retries the same claim. Returns the claimed rows.
 */
export function claimWalletFlush(
	db: WalletStoreDb,
	p: { flushId: string; unsettledBeforeMs: number },
): WalletEvent[] {
	const claimed = alias(walletEvents, "claimed");
	db.update(walletEvents)
		.set({ flushId: p.flushId })
		.where(
			and(
				isNull(walletEvents.flushId),
				isNull(walletEvents.flushedAt),
				notExists(
					db
						.select({ eventId: claimed.eventId })
						.from(claimed)
						.where(and(isNotNull(claimed.flushId), isNull(claimed.flushedAt))),
				),
				or(
					eq(walletEvents.settled, true),
					and(
						eq(walletEvents.kind, "code_run"),
						lt(walletEvents.at, p.unsettledBeforeMs),
					),
				),
			),
		)
		.run();
	return db
		.select()
		.from(walletEvents)
		.where(and(isNotNull(walletEvents.flushId), isNull(walletEvents.flushedAt)))
		.all();
}

/** The billing periods in which a claim has tool runs that count against a budget. */
export function budgetedRunPeriods(
	db: WalletStoreDb,
	flushId: string,
): { periodStart: string; periodEnd: string }[] {
	return db
		.selectDistinct({
			periodStart: walletEvents.periodStart,
			periodEnd: walletEvents.periodEnd,
		})
		.from(walletEvents)
		.innerJoin(
			walletEventBudgets,
			eq(walletEventBudgets.eventId, walletEvents.eventId),
		)
		.where(
			and(
				eq(walletEvents.flushId, flushId),
				isNull(walletEvents.flushedAt),
				eq(walletEvents.kind, "code_run"),
				isNull(walletEvents.toolRunMicroCredits),
			),
		)
		.all();
}

/**
 * Mark a claim flushed and move its budgets' spend from pending to flushed in
 * the same synchronous block, so each charge counts exactly once. Tool runs
 * cost their period's price in `runMicroCredits`: 0 inside the allowance.
 */
export function recordWalletFlush(
	db: WalletStoreDb,
	p: {
		flushId: string;
		nowMs: number;
		runMicroCredits: ReadonlyMap<string, number>;
	},
): void {
	// Only legacy runs need their billing price reconstructed from the flush.
	const legacy = sql<boolean>`${walletEvents.kind} = 'code_run' AND ${walletEvents.toolRunMicroCredits} IS NULL`;
	const spent = db
		.select({
			budgetId: walletEventBudgets.budgetId,
			legacy: legacy.mapWith(Boolean),
			periodStart: walletEvents.periodStart,
			credits: creditSum,
			events: sql<number>`count(*)`.mapWith(Number),
		})
		.from(walletEventBudgets)
		.innerJoin(
			walletEvents,
			eq(walletEvents.eventId, walletEventBudgets.eventId),
		)
		.where(
			and(eq(walletEvents.flushId, p.flushId), isNull(walletEvents.flushedAt)),
		)
		.groupBy(walletEventBudgets.budgetId, legacy, walletEvents.periodStart)
		.all();
	for (const { budgetId, legacy, periodStart, credits, events } of spent) {
		const microCredits = legacy
			? Math.round(events * (p.runMicroCredits.get(periodStart) ?? 0))
			: Math.round(credits * MICROS_PER_CREDIT);
		if (microCredits === 0) continue;
		db.insert(walletBudgetSpend)
			.values({ budgetId, microCredits })
			.onConflictDoUpdate({
				target: walletBudgetSpend.budgetId,
				set: {
					microCredits: sql`${walletBudgetSpend.microCredits} + ${microCredits}`,
				},
			})
			.run();
	}
	db.update(walletEvents)
		.set({ flushedAt: p.nowMs })
		.where(
			and(eq(walletEvents.flushId, p.flushId), isNull(walletEvents.flushedAt)),
		)
		.run();
}

/**
 * Drop events flushed before `beforeMs`, holds never settled that expired
 * before it (their usage still reaches the provider ledger for review), budget
 * links left without an event, and alerts queued or delivered before it.
 */
function walletEventPruneAt(retentionMs: number) {
	return sql<number>`max(${walletEvents.flushedAt} + ${retentionMs},
		case when ${walletEvents.toolRunMicroCredits} > 0
		then unixepoch(${walletEvents.periodEnd}) * 1000 else 0 end)`;
}

export function pruneWalletStore(
	db: WalletStoreDb,
	nowMs: number,
	retentionMs: number,
): void {
	const beforeMs = nowMs - retentionMs;
	db.delete(walletEvents)
		.where(
			and(
				isNotNull(walletEvents.flushedAt),
				sql`${walletEventPruneAt(retentionMs)} <= ${nowMs}`,
			),
		)
		.run();
	db.delete(walletEvents)
		.where(
			and(
				eq(walletEvents.kind, "ai"),
				eq(walletEvents.settled, false),
				lt(walletEvents.expiresAt, beforeMs),
			),
		)
		.run();
	db.delete(walletEventBudgets)
		.where(
			notInArray(
				walletEventBudgets.eventId,
				db.select({ eventId: walletEvents.eventId }).from(walletEvents),
			),
		)
		.run();
	db.delete(walletBudgetAlerts)
		.where(
			lt(
				sql`coalesce(${walletBudgetAlerts.deliveredAt}, ${walletBudgetAlerts.at})`,
				beforeMs,
			),
		)
		.run();
}

/**
 * The oldest unflushed event, whether a settled model call is unflushed, and
 * the oldest flushed event, for the next alarm.
 */
export function walletAlarmMarks(
	db: WalletStoreDb,
	retentionMs: number,
): {
	unflushedAt: number | null;
	settledCall: boolean;
	pruneAt: number | null;
} {
	return (
		db
			.select({
				unflushedAt: sql<
					number | null
				>`min(case when ${walletEvents.flushedAt} is null then ${walletEvents.at} end)`,
				settledCall:
					sql<boolean>`coalesce(max(${walletEvents.flushedAt} is null and ${walletEvents.kind} = 'ai' and ${walletEvents.settled} = 1), 0)`.mapWith(
						Boolean,
					),
				pruneAt: sql<number | null>`min(${walletEventPruneAt(retentionMs)})`,
			})
			.from(walletEvents)
			.get() ?? { unflushedAt: null, settledCall: false, pruneAt: null }
	);
}
