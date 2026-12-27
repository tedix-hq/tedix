/**
 * Lifecycle of an AI credit hold in one organization wallet's Durable Object
 * SQLite (`wallet-store/schema.ts`): find, move, report, settle or release it. Every
 * function is synchronous, like the rest of the wallet's queries.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { WalletStoreDb } from "../../wallet-store/store";
import { walletEventBudgets, walletEvents } from "../../wallet-store/schema";

/** Delete an unsettled hold; true when there was one. */
export function deleteUnsettledHold(
	db: WalletStoreDb,
	holdId: string,
): boolean {
	return (
		db
			.delete(walletEvents)
			.where(
				and(
					eq(walletEvents.eventId, holdId),
					eq(walletEvents.kind, "ai"),
					eq(walletEvents.settled, false),
				),
			)
			.returning({ eventId: walletEvents.eventId })
			.all().length > 0
	);
}

export function findWalletEventByIdempotencyKey(
	db: WalletStoreDb,
	idempotencyKey: string,
) {
	return db
		.select({
			eventId: walletEvents.eventId,
			credits: walletEvents.credits,
			expiresAt: walletEvents.expiresAt,
			settled: walletEvents.settled,
			flushId: walletEvents.flushId,
		})
		.from(walletEvents)
		.where(eq(walletEvents.idempotencyKey, idempotencyKey))
		.get();
}

/** Give an unsettled hold, and the budgets it counts against, a new hold id. */
export function moveWalletHold(
	db: WalletStoreDb,
	p: { fromId: string; toId: string; expiresAtMs: number },
): void {
	db.update(walletEvents)
		.set({ eventId: p.toId, expiresAt: p.expiresAtMs })
		.where(eq(walletEvents.eventId, p.fromId))
		.run();
	db.update(walletEventBudgets)
		.set({ eventId: p.toId })
		.where(eq(walletEventBudgets.eventId, p.fromId))
		.run();
}

export function findWalletHold(db: WalletStoreDb, holdId: string) {
	return db
		.select({
			credits: walletEvents.credits,
			fx: walletEvents.microUsdPerEur,
			settled: walletEvents.settled,
			periodStart: walletEvents.periodStart,
			periodEnd: walletEvents.periodEnd,
			holdContext: walletEvents.holdContext,
		})
		.from(walletEvents)
		.where(and(eq(walletEvents.eventId, holdId), eq(walletEvents.kind, "ai")))
		.get();
}

/**
 * Shrink an unsettled hold to what the ended call used. False when there is no
 * such hold or its real cost is already known.
 */
export function reportWalletHold(
	db: WalletStoreDb,
	p: { holdId: string; credits: number; nowMs: number },
): boolean {
	return (
		db
			.update(walletEvents)
			.set({ credits: p.credits, reportedAt: p.nowMs })
			.where(
				and(
					eq(walletEvents.eventId, p.holdId),
					eq(walletEvents.kind, "ai"),
					eq(walletEvents.settled, false),
					isNull(walletEvents.reportedAt),
				),
			)
			.returning({ eventId: walletEvents.eventId })
			.all().length > 0
	);
}

export function settleWalletHold(
	db: WalletStoreDb,
	p: { holdId: string; credits: number },
): void {
	db.update(walletEvents)
		.set({ credits: p.credits, settled: true })
		.where(eq(walletEvents.eventId, p.holdId))
		.run();
}
