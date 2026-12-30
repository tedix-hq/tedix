/** Wallet refusals and budget crossings, computed against the wallet's DO SQLite. */

import type {
	WalletHoldInput,
	WalletRefusalCode,
} from "@tedix/api-contract/schemas/billing-wallet";
import {
	type CreditLimitFacts,
	isMonthlyCreditDenial,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	type CreditPoolSnapshot,
	creditLimitFacts,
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
	/** The limit behind a used-up month or a monthly cap. */
	limit?: CreditLimitFacts;
};

export function walletMemberUsedCredits(
	db: WalletStoreDb,
	snapshot: CreditPoolSnapshot,
	userId: string,
	nowMs: number,
	usedOnly = false,
): number {
	const subject = {
		userId,
		periodStart: snapshot.periodStart,
		usageResetThroughMs: snapshot.usageResetThroughMs,
	};
	return (
		snapshot.memberUsedCredits +
		pendingWalletCredits(db, {
			...subject,
			nowMs,
			usedOnly,
			includeFlushedToolRuns: true,
		}) +
		memberKeyCredits(db, subject)
	);
}

/** The pool and caps minus what the wallet knows and the snapshot does not. */
function livePool(
	db: WalletStoreDb,
	snapshot: CreditPoolSnapshot,
	subject: { tediId: string | null; userId: string | null },
	nowMs: number,
	usedOnly: boolean,
): CreditPoolSnapshot {
	const pending = (filter: { tediId?: string } = {}) =>
		pendingWalletCredits(db, {
			nowMs,
			usedOnly,
			periodStart: snapshot.periodStart,
			usageResetThroughMs: snapshot.usageResetThroughMs,
			...filter,
		});
	return {
		...snapshot,
		availableCredits:
			(usedOnly ? unspentCredits(snapshot) : snapshot.availableCredits) -
			pending(),
		tediUsedCredits:
			snapshot.tediUsedCredits +
			(subject.tediId
				? pendingWalletCredits(db, {
						tediId: subject.tediId,
						periodStart: snapshot.periodStart,
						usageResetThroughMs: snapshot.usageResetThroughMs,
						nowMs,
						usedOnly,
						includeFlushedToolRuns: true,
					})
				: 0),
		memberUsedCredits:
			subject.userId && snapshot.memberCap !== null
				? walletMemberUsedCredits(db, snapshot, subject.userId, nowMs, usedOnly)
				: snapshot.memberUsedCredits,
	};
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
	/** Posted tool runs that the periodic meter has yet to charge. */
	toolMeter?: { postedDebt: number },
): WalletRefusal | null {
	const call = { now: new Date(nowMs).toISOString(), credits };
	const pool = (usedOnly: boolean) => {
		const live = livePool(db, snapshot, subject, nowMs, usedOnly);
		// Included runs still observe explicit caps and period status.
		live.availableCredits =
			toolMeter && credits === 0
				? 0
				: Math.round(
						(live.availableCredits - (toolMeter?.postedDebt ?? 0)) *
							MICROS_PER_CREDIT,
					) / MICROS_PER_CREDIT;
		return live;
	};
	const reason = (live: CreditPoolSnapshot) =>
		creditRefusalReason(live, call) ??
		(toolMeter &&
		credits === 0 &&
		live.tediCap !== null &&
		live.tediUsedCredits >= live.tediCap
			? "tedi_monthly_credit_cap_reached"
			: toolMeter &&
				  credits === 0 &&
				  live.memberCap !== null &&
				  live.memberUsedCredits >= live.memberCap
				? "member_monthly_credit_cap_reached"
				: null);
	if (reason(pool(false))) {
		const unspent = pool(true);
		const code = reason(unspent) ?? "credits_set_aside";
		return isMonthlyCreditDenial(code)
			? { code, limit: creditLimitFacts(snapshot, unspent.availableCredits) }
			: { code };
	}
	for (const budget of budgets) {
		// An alert-only budget never refuses; it is only told about.
		if (budget.mode !== "stop") continue;
		const spentMicros = walletBudgetSpent(db, { budgetId: budget.id, nowMs });
		if (
			spentMicros >= budget.limitMicros ||
			spentMicros + Math.round(credits * MICROS_PER_CREDIT) > budget.limitMicros
		)
			return { code: "work_budget_exhausted", budget, spentMicros };
	}
	return null;
}

/**
 * The credits one model call may hold: all it asked for, or, when it named the
 * fewest it can run on, what is left under every limit. While work in progress
 * may still return credits it waits for them, unless it accepts what is free.
 * Synchronous for the same reason as {@link walletRefusal}.
 */
export function walletGrant(
	db: WalletStoreDb,
	snapshot: CreditPoolSnapshot,
	call: Pick<
		WalletHoldInput,
		"tediId" | "userId" | "credits" | "minCredits" | "acceptSetAside"
	>,
	nowMs: number,
	budgets: CreditBudget[],
): { credits: number } | { refusal: WalletRefusal } {
	const least = Math.min(call.minCredits ?? call.credits, call.credits);
	const refusal = walletRefusal(db, snapshot, call, least, nowMs, budgets);
	if (refusal) return { refusal };
	if (least === call.credits) return { credits: least };
	const budgetRoom = budgets
		.filter((budget) => budget.mode === "stop")
		.map((budget) =>
			Math.floor(
				(budget.limitMicros -
					walletBudgetSpent(db, { budgetId: budget.id, nowMs })) /
					MICROS_PER_CREDIT,
			),
		);
	const room = (usedOnly: boolean) => {
		const pool = livePool(db, snapshot, call, nowMs, usedOnly);
		return Math.min(
			call.credits,
			pool.availableCredits,
			pool.tediCap === null ? Infinity : pool.tediCap - pool.tediUsedCredits,
			pool.memberCap === null
				? Infinity
				: pool.memberCap - pool.memberUsedCredits,
			...budgetRoom,
		);
	};
	const free = room(false);
	return free < room(true) && !call.acceptSetAside
		? { refusal: { code: "credits_set_aside" } }
		: { credits: free };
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
