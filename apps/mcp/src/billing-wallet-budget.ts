/** Wallet refusals and budget crossings, computed against the wallet's DO SQLite. */

import type { WalletRefusalCode } from "@tedix/api-contract/schemas/billing-wallet";
import {
	type CreditPoolSnapshot,
	creditRefusalReason,
	unspentCredits,
} from "@tedix/db/queries/billing/credit-pool";
import {
	memberKeyCredits,
	pendingWalletCredits,
	queueWalletBudgetAlert,
	walletBudgetSpent,
} from "@tedix/db/queries/durable-sqlite/billing-wallet";
import type { CreditBudget } from "@tedix/db/queries/work-items/budgets";
import type { WalletStoreDb } from "@tedix/db/wallet-store/store";

const MICROS_PER_CREDIT = 1_000_000;

export type WalletRefusal = {
	code: WalletRefusalCode;
	budget?: CreditBudget;
	spentMicros?: number;
};

export function walletMemberUsedCredits(
	db: WalletStoreDb,
	snapshot: CreditPoolSnapshot,
	userId: string,
	nowMs: number,
	usedOnly = false,
): number {
	const subject = { userId, periodStart: snapshot.periodStart };
	return (
		snapshot.memberUsedCredits +
		pendingWalletCredits(db, { ...subject, nowMs, usedOnly }) +
		memberKeyCredits(db, subject)
	);
}

/**
 * Refusal for `credits` more against the pool minus unflushed charges and
 * live holds. Synchronous, so after the snapshot await no other request can
 * interleave before the caller's insert: two admissions cannot both spend
 * the same last credit. When only credits set aside for work in progress are
 * in the way, the refusal says so: those come back, used ones do not.
 */
export function walletRefusal(
	db: WalletStoreDb,
	snapshot: CreditPoolSnapshot,
	subject: { tediId: string | null; userId: string | null },
	credits: number,
	nowMs: number,
	budgets: CreditBudget[],
): WalletRefusal | null {
	const poolRefusal = (usedOnly: boolean) => {
		const pending = (filter: { tediId?: string } = {}) =>
			pendingWalletCredits(db, { nowMs, usedOnly, ...filter });
		return creditRefusalReason(
			{
				...snapshot,
				availableCredits:
					(usedOnly ? unspentCredits(snapshot) : snapshot.availableCredits) -
					pending(),
				tediUsedCredits:
					snapshot.tediUsedCredits +
					(subject.tediId ? pending({ tediId: subject.tediId }) : 0),
				memberUsedCredits:
					subject.userId && snapshot.memberCap !== null
						? walletMemberUsedCredits(
								db,
								snapshot,
								subject.userId,
								nowMs,
								usedOnly,
							)
						: snapshot.memberUsedCredits,
			},
			{ now: new Date(nowMs).toISOString(), credits },
		);
	};
	if (poolRefusal(false))
		return { code: poolRefusal(true) ?? "credits_set_aside" };
	for (const budget of budgets) {
		// An alert-only budget never refuses; it is only told about.
		if (budget.mode !== "stop") continue;
		const spentMicros = walletBudgetSpent(db, { budgetId: budget.id, nowMs });
		if (spentMicros + credits * MICROS_PER_CREDIT > budget.limitMicros)
			return { code: "work_budget_exhausted", budget, spentMicros };
	}
	return null;
}

/** Queue the highest new 80% or 100% crossing of each budget; true if any. */
export function noteBudgetCrossings(
	db: WalletStoreDb,
	budgets: CreditBudget[],
	workItemId: string | null,
	nowMs: number,
): boolean {
	let queued = false;
	for (const budget of budgets) {
		if (budget.limitMicros <= 0 || budget.alertedPercent >= 100) continue;
		const spentMicros = walletBudgetSpent(db, { budgetId: budget.id, nowMs });
		const percent =
			spentMicros >= budget.limitMicros
				? 100
				: spentMicros >= budget.limitMicros * 0.8
					? 80
					: 0;
		if (percent !== 0 && percent > budget.alertedPercent)
			queued =
				queueBudgetAlert(db, budget, percent, spentMicros, workItemId, nowMs) ||
				queued;
	}
	return queued;
}

export function queueBudgetAlert(
	db: WalletStoreDb,
	budget: CreditBudget,
	percent: 80 | 100,
	spentMicros: number,
	workItemId: string | null,
	nowMs: number,
): boolean {
	return queueWalletBudgetAlert(db, {
		budgetId: budget.id,
		limitMicros: budget.limitMicros,
		percent,
		spentMicros: Math.round(spentMicros),
		workItemId,
		at: nowMs,
	});
}
