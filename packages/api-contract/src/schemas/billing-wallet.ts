/**
 * Messages to an organization's wallet Durable Object, which holds and charges
 * credits before D1 sees them. Served by the MCP worker; the API reaches it
 * over the `MCP_SERVICE` binding's `wallet` RPC.
 */

import type { CreditLimitFacts } from "./runtime-entitlements";

export type WalletRefusalCode =
	| "billing_not_configured"
	| "subscription_inactive"
	| "billing_period_inactive"
	| "monthly_credit_limit_reached"
	/** Enough credits are left, but replies in progress hold them for now. */
	| "credits_set_aside"
	| "tedi_monthly_credit_cap_reached"
	| "member_monthly_credit_cap_reached"
	/** A credit budget of the Work Item, a parent, its project, case or objective is spent. */
	| "work_budget_exhausted";

/** The budget that refused spend. */
export interface WalletBudgetScope {
	scopeType: "organization" | "project" | "case" | "work_item" | "objective";
	scopeId: string;
}

/** Hold estimated credits for one model call before it is sent. */
export interface WalletHoldInput {
	organizationId: string;
	holdId: string;
	/** A retried admission with the same key gets the same hold. */
	idempotencyKey: string;
	tediId: string | null;
	userId: string | null;
	credits: number;
	/**
	 * The fewest credits the call can run on. With it, a call that `credits`
	 * would refuse holds what is left instead, and must cap its output to that.
	 */
	minCredits?: number;
	/** Take what is free now, although work in progress may still return more. */
	acceptSetAside?: boolean;
	/** A person's chat reply: Billing compares the balance with what it needed. */
	reply?: boolean;
	expiresAt: string;
	/** Spend counts against this Work Item's credit budgets. */
	workItemId?: string | null;
	/** Returned on settlement and kept on the call's charge (e.g. workspace chat). */
	runId?: string | null;
	metadata?: Record<string, unknown>;
}

export type WalletHoldResult =
	| {
			allowed: true;
			holdId: string;
			credits: number;
			expiresAt: string;
			/** An earlier admission with the same key already holds these credits. */
			replayed: boolean;
	  }
	| {
			allowed: false;
			code: WalletRefusalCode;
			budget?: WalletBudgetScope;
			/** The limit behind a used-up month or a monthly cap. */
			limit?: CreditLimitFacts;
	  };

/** Ask whether a turn no person started can still pay for its model calls. */
export interface WalletTurnCreditsInput {
	organizationId: string;
	tediId: string;
}

export type WalletTurnCreditsResult =
	| { allowed: true }
	| ({
			allowed: false;
			code: WalletRefusalCode;
	  } & CreditLimitFacts);

/**
 * What an ended call used, by its own usage report. The hold shrinks to this
 * at once; the provider's log still settles it, so a call is charged once.
 */
export interface WalletReportHoldInput {
	holdId: string;
	providerCostMicros: number;
	usage?: WalletReportedUsage;
}

/** Input includes cache reads and writes. */
export interface WalletReportedUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

export interface WalletReportHoldResult {
	reported: boolean;
}

export interface WalletPendingCreditsInput {
	organizationId: string;
	periodStart: string;
	usageResetThroughMs?: number;
}

export interface WalletCreditRunsInput {
	periodStart: string;
	usageResetThroughMs?: number;
	/** One member's own runs; null reads the whole organization. */
	userId: string | null;
}

/** Model calls of one run; calls outside a run share a line per source and hour. */
export interface WalletCreditRun {
	runId: string | null;
	source: string | null;
	tediId: string | null;
	userId: string | null;
	calls: number;
	/** The newest call's hold, which its admission record names. */
	holdId: string;
	idempotencyKey: string | null;
	/** When that call started. */
	ranAt: number;
}

/** Both lists are newest first. */
export interface WalletCreditRuns {
	pending: {
		items: (WalletCreditRun & {
			estimatedCredits: number;
			reportedAt: number;
		})[];
		hasMore: boolean;
	};
	charged: {
		items: (WalletCreditRun & {
			/** Null when a call was charged before it reported an estimate. */
			estimatedCredits: number | null;
			chargedCredits: number;
			chargedAt: number;
		})[];
		hasMore: boolean;
		/** The wallet keeps a charge at least since this time. */
		since: number;
	};
}

/** Credits the wallet knows about that the billing records do not show yet. */
export interface WalletPendingCredits {
	/** Used by ended model calls, not posted yet. */
	aiCredits: number;
	/** Included in aiCredits, awaiting the provider's final cost. */
	estimatedAiCredits?: number;
	/** Used by ended tool runs, not posted yet. */
	toolRunCredits: number;
	/** Set aside for replies and tool runs in progress. */
	setAsideCredits: number;
	/** The fewest credits the latest chat reply needed to start, if known. */
	replyCredits: number | null;
}

/** Turn a hold into a charge for the call's actual provider cost. */
export interface WalletSettleHoldInput {
	holdId: string;
	providerCostMicros: number;
}

export type WalletSettleHoldResult =
	| {
			found: true;
			credits: number;
			periodStart: string;
			periodEnd: string;
			runId: string | null;
			metadata: Record<string, unknown>;
	  }
	/** No such hold: a pre-wallet D1 reservation, or one pruned after expiry. */
	| { found: false };

/** Estimate for a call paid by the organization's own key. */
export interface WalletMemberKeyAdmissionInput {
	organizationId: string;
	userId: string;
	idempotencyKey: string;
	providerCostMicros: number | null;
}

export type WalletMemberKeyAdmissionResult =
	| { allowed: true }
	| {
			allowed: false;
			code: WalletRefusalCode | "pricing_unavailable";
			limit?: CreditLimitFacts;
	  };

export interface WalletRefreshInput {
	capReset?: {
		periodStart: string;
		throughMs: number;
		subject?: { kind: "tedi" | "member"; id: string };
	};
}

/** The MCP worker's internal RPC, reached only through a service binding. */
export interface WalletRpc {
	wallet(
		organizationId: string,
		route:
			| "hold"
			| "release"
			| "report-hold"
			| "reported-usage"
			| "credit-runs"
			| "settle-hold"
			| "pending-credits"
			| "budget-spend"
			| "refresh"
			| "turn-credits"
			| "admit-member-key",
		body:
			| WalletHoldInput
			| WalletTurnCreditsInput
			| WalletMemberKeyAdmissionInput
			| { holdId: string }
			| WalletReportHoldInput
			| { holdIds: string[] }
			| WalletCreditRunsInput
			| WalletPendingCreditsInput
			| WalletSettleHoldInput
			| { budgetIds: string[] }
			| WalletRefreshInput,
	): Promise<unknown>;
}
