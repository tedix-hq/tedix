/**
 * Per-organization wallet for Code Mode Dynamic Worker loads and model calls.
 *
 * Spend is admitted inside one Durable Object (`wallet:v1:<org>`) instead of
 * D1 reservations. The wallet checks the D1 credit pool snapshot (cached for a
 * minute) minus its own unflushed charges and live holds, records the charge
 * or hold in DO SQLite, and settles it afterwards: a Code Mode run with its
 * actual load count, a model call with its actual provider cost. An alarm
 * flushes settled charges to D1 (model calls within seconds of settling, Code
 * Mode runs every few minutes) as one credit consumption per subject and
 * period, through the same statements every other meter uses, so the funding
 * split, notices, Stripe export and the pool figure other spenders read are
 * unchanged. Unflushed spend is invisible to other spenders for at most one
 * flush window; that bounded overdraft is accepted.
 */

import {
	DYNAMIC_WORKER_COST_USD_MICROS,
	aiCreditsForProviderCost,
} from "@tedix/api-contract/utils/credit-pricing";
import type { CreditLimitFacts } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	creditLimitFacts,
	creditPeriodIsOpen,
} from "@tedix/db/queries/billing/credit-pool";
import { postWalletFlush } from "@tedix/db/queries/billing/wallet-flush";
import {
	budgetedRunPeriods,
	claimWalletFlush,
	countWalletEventAgainst,
	deleteUnflushedCodeRun,
	findMemberKeyAdmission,
	findUnflushedCodeRunPrice,
	findWalletEventCredits,
	insertMemberKeyAdmission,
	insertWalletEvent,
	listWalletCreditRuns,
	pendingWalletCredits,
	pendingWalletToolRuns,
	listUndeliveredWalletBudgetAlerts,
	markWalletBudgetAlertDelivered,
	pruneWalletStore,
	recordWalletFlush,
	resetWalletToolRunCaps,
	settleWalletCodeRun,
	type WalletEvent,
	uncountWalletEvent,
	walletAlarmMarks,
	walletBudgetSpent,
} from "@tedix/db/queries/durable-sqlite/billing-wallet";
import {
	deleteUnsettledHold,
	findWalletEventByIdempotencyKey,
	findWalletHold,
	listReportedUsage,
	moveWalletHold,
	reportWalletHold,
	settleWalletHold,
} from "@tedix/db/queries/durable-sqlite/billing-wallet-holds";
import type { CreditBudget } from "@tedix/db/queries/work-items/budgets";
import {
	type WalletStoreDb,
	openWalletStore,
} from "@tedix/db/wallet-store/store";
import type {
	WalletBudgetScope,
	WalletRefusalCode,
	WalletCreditRuns,
	WalletCreditRunsInput,
	WalletHoldInput,
	WalletHoldResult,
	WalletMemberKeyAdmissionInput,
	WalletMemberKeyAdmissionResult,
	WalletPendingCredits,
	WalletPendingCreditsInput,
	WalletRefreshInput,
	WalletReportHoldInput,
	WalletReportHoldResult,
	WalletSettleHoldInput,
	WalletSettleHoldResult,
	WalletTurnCreditsInput,
	WalletTurnCreditsResult,
} from "@tedix/api-contract/schemas/billing-wallet";
import { walletObjectName } from "@tedix/api-contract/utils/wallet-object";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	type WalletRefusal,
	noteBudgetCrossings,
	queueBudgetAlert,
	walletGrant,
	walletMemberUsedCredits,
	walletRefusal,
} from "./billing-wallet-budget";
import { flushGroups } from "./billing-wallet-flush";
import { WalletReads } from "./billing-wallet-reads";
import { walletAdmissionTiming } from "./billing-wallet-timing";

const ORG_KEY = "wallet:organization";
/** The last model call no member started that the credit limit refused. */
const REFUSED_BACKGROUND_KEY = "wallet:refused-background-call";
/** What the latest chat reply needed to start. */
const REPLY_NEED_KEY = "wallet:reply-need";
const FLUSH_DELAY_MS = 5 * 60_000;
/**
 * A settled model call reaches the pool this soon, so the billing overview
 * agrees with a conversation's own charge within a minute. The billing tick
 * settles many calls in a row; the delay lets them share a flush.
 */
const SETTLED_FLUSH_DELAY_MS = 20_000;
const RETRY_DELAY_MS = 60_000;
/** A charge never settled (lost caller) is flushed as one anonymous load after this. */
const UNSETTLED_GRACE_MS = 15 * 60_000;
/** Event ids stay for replay detection this long after their flush. */
const EVENT_RETENTION_MS = 48 * 60 * 60_000;

export type WalletChargeResult =
	| { allowed: true; replayed: boolean; credits: number }
	| { allowed: false; code: WalletRefusalCode; budget?: WalletBudgetScope };

export interface WalletChargeInput {
	organizationId: string;
	eventId: string;
	tediId: string | null;
	userId: string | null;
	/** Spend counts against this Work Item's credit budgets. */
	workItemId?: string | null;
	/** Without a Work Item: the agent session whose one active Attempt names it. */
	agentSessionId?: string | null;
}

interface RefusedBackgroundCall {
	credits: number;
	periodStart: string;
}

interface ReplyNeed {
	runId: string | null;
	credits: number;
}

/** An 80% or 100% crossing is told within seconds, not at the next flush. */
const ALERT_DELAY_MS = 5_000;

export interface WalletSettleInput {
	eventId: string;
	anonymousLoads: number;
	namedLoads: number;
}

export function walletStub(
	env: { MCP_SUBSCRIPTIONS?: DurableObjectNamespace },
	organizationId: string,
) {
	return durableObjectStubByName(
		env.MCP_SUBSCRIPTIONS!,
		env,
		walletObjectName(organizationId),
	);
}

/** Runs inside the Durable Object; one instance per organization. */
export class BillingWallet {
	readonly #storage: DurableObjectStorage;
	readonly #env: CoreStoreEnv;
	readonly #db: WalletStoreDb;
	readonly #reads: WalletReads;

	constructor(storage: DurableObjectStorage, env: CoreStoreEnv) {
		this.#storage = storage;
		this.#env = env;
		this.#db = openWalletStore(storage);
		this.#reads = new WalletReads(env);
	}

	static isWallet(storage: DurableObjectStorage): boolean {
		return storage.kv.get<string>(ORG_KEY) !== undefined;
	}

	async handle(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname;
		const body = (await request.json()) as Record<string, unknown>;
		if (path === "/wallet/charge")
			return Response.json(await this.charge(body as never));
		if (path === "/wallet/settle")
			return Response.json(this.settle(body as never));
		if (path === "/wallet/hold")
			return Response.json(await this.hold(body as never));
		if (path === "/wallet/admit-member-key")
			return Response.json(await this.admitMemberKey(body as never));
		if (path === "/wallet/release")
			return Response.json(this.release(body as never));
		if (path === "/wallet/report-hold")
			return Response.json(this.reportHold(body as never));
		if (path === "/wallet/reported-usage")
			return Response.json(
				listReportedUsage(this.#db, (body as { holdIds: string[] }).holdIds),
			);
		if (path === "/wallet/credit-runs")
			return Response.json(this.creditRuns(body as never));
		if (path === "/wallet/pending-credits")
			return Response.json(this.pendingCredits(body as never));
		if (path === "/wallet/settle-hold")
			return Response.json(await this.settleHold(body as never));
		if (path === "/wallet/budget-spend")
			return Response.json(this.budgetSpend(body as never));
		if (path === "/wallet/turn-credits")
			return Response.json(await this.turnCredits(body as never));
		if (path === "/wallet/refresh")
			return Response.json(this.refresh(body as WalletRefreshInput));
		return Response.json({ error: "Unknown wallet route" }, { status: 404 });
	}

	async charge(input: WalletChargeInput): Promise<WalletChargeResult> {
		const known = findWalletEventCredits(this.#db, input.eventId);
		if (known !== undefined)
			return { allowed: true, replayed: true, credits: known };
		const nowMs = Date.now();
		const timing = walletAdmissionTiming("charge", nowMs);
		const { workItemId, budgets } = await this.#reads.budgets(input, nowMs);
		timing.budgets();
		const version = this.#reads.snapshotVersion;
		const snapshot = await this.#reads.snapshot(input, nowMs);
		timing.snapshot();
		if (!snapshot)
			return timing.done({ allowed: false, code: "billing_not_configured" });
		if (snapshot.status !== "active" && snapshot.status !== "trial")
			return timing.done({ allowed: false, code: "subscription_inactive" });
		if (!creditPeriodIsOpen(snapshot, new Date().toISOString()))
			return timing.done({ allowed: false, code: "billing_period_inactive" });
		const { periodStart, periodEnd } = snapshot;
		const claim = pendingWalletToolRuns(this.#db, periodStart).flushId;
		const meter = await this.#reads.toolRunAllowance(
			{
				organizationId: input.organizationId,
				periodStart,
				periodEnd,
				pendingFlushId: claim ?? undefined,
				usageResetThroughMs: snapshot.usageResetThroughMs,
			},
			nowMs,
		);
		// No await from this point through the write. Revalidate readers if a
		// flush claimed or posted these rows while the meter read was in flight.
		const pending = pendingWalletToolRuns(this.#db, periodStart);
		if (claim !== pending.flushId || version !== this.#reads.snapshotVersion)
			return this.charge(input);
		const replay = findWalletEventCredits(this.#db, input.eventId);
		if (replay !== undefined)
			return timing.done({ allowed: true, replayed: true, credits: replay });
		const credits =
			meter.used + pending.runs < meter.included ? 0 : meter.creditsPerRun;
		const postedToolDebt = Math.max(
			0,
			Math.max(0, meter.used - Math.max(meter.included, meter.resetRuns ?? 0)) *
				meter.creditsPerRun -
				meter.chargedCredits,
		);
		const refusal = walletRefusal(
			this.#db,
			snapshot,
			input,
			credits,
			Date.now(),
			budgets,
			{ postedDebt: postedToolDebt },
		);
		if (refusal)
			return timing.done(await this.#refuse(input, refusal, workItemId, nowMs));
		this.#storage.kv.put(ORG_KEY, input.organizationId);
		if (credits > 0) this.#countAgainst(input.eventId, budgets);
		insertWalletEvent(this.#db, {
			eventId: input.eventId,
			tediId: input.tediId,
			userId: input.userId,
			credits: 0,
			toolRunMicroCredits: Math.round(credits * 1_000_000),
			microUsdPerEur: 0,
			periodStart: snapshot.periodStart,
			periodEnd: snapshot.periodEnd,
			at: Date.now(),
		});
		await this.#scheduleFlush(
			noteBudgetCrossings(this.#db, budgets, workItemId, nowMs)
				? nowMs + ALERT_DELAY_MS
				: nowMs + FLUSH_DELAY_MS,
		);
		return timing.done({ allowed: true, replayed: false, credits });
	}

	/**
	 * Hold a model call's estimated credits until its actual cost settles it.
	 * The result names the credits held: fewer than asked when the call can run
	 * on what is left.
	 */
	async hold(input: WalletHoldInput): Promise<WalletHoldResult> {
		const known = this.#heldFor(input);
		if (known) return known;
		const nowMs = Date.now();
		const expiresAtMs = Date.parse(input.expiresAt);
		const timing = walletAdmissionTiming("hold", nowMs);
		const { workItemId, budgets } = await this.#reads.budgets(input, nowMs);
		timing.budgets();
		const version = this.#reads.snapshotVersion;
		const snapshot = await this.#reads.snapshot(input, nowMs);
		// Even a cache hit yields to a concurrent cap refresh before admission.
		if (version !== this.#reads.snapshotVersion) return this.hold(input);
		timing.snapshot();
		if (!snapshot?.creditFx)
			return timing.done({
				allowed: false,
				code: "billing_not_configured" as const,
			});
		// A concurrent retry may have held while the reads ran.
		const raced = this.#heldFor(input);
		if (raced) return raced;
		const grant = walletGrant(this.#db, snapshot, input, nowMs, budgets);
		this.#noteReplyNeed(input, "refusal" in grant ? grant.refusal.code : null);
		if ("refusal" in grant) {
			const { refusal } = grant;
			if (
				refusal.code === "monthly_credit_limit_reached" &&
				input.tediId &&
				!input.userId
			)
				this.#storage.kv.put(REFUSED_BACKGROUND_KEY, {
					credits: input.credits,
					periodStart: snapshot.periodStart,
				} satisfies RefusedBackgroundCall);
			return timing.done(await this.#refuse(input, refusal, workItemId, nowMs));
		}
		this.#storage.kv.put(ORG_KEY, input.organizationId);
		this.#countAgainst(input.holdId, budgets);
		insertWalletEvent(this.#db, {
			eventId: input.holdId,
			kind: "ai",
			idempotencyKey: input.idempotencyKey,
			tediId: input.tediId,
			userId: input.userId,
			credits: grant.credits,
			microUsdPerEur: snapshot.creditFx.microUsdPerEur,
			periodStart: snapshot.periodStart,
			periodEnd: snapshot.periodEnd,
			at: Date.now(),
			expiresAt: expiresAtMs,
			holdContext: {
				runId: input.runId ?? null,
				metadata: input.metadata ?? {},
			},
		});
		await this.#scheduleFlush(
			noteBudgetCrossings(this.#db, budgets, workItemId, nowMs)
				? nowMs + ALERT_DELAY_MS
				: nowMs + FLUSH_DELAY_MS,
		);
		return timing.done({
			allowed: true,
			holdId: input.holdId,
			credits: grant.credits,
			expiresAt: input.expiresAt,
			replayed: false,
		});
	}

	/**
	 * A reply's first call shows what a reply needs to start; its later calls
	 * carry more. A refused call always counts: it is why the reply stopped.
	 */
	#noteReplyNeed(input: WalletHoldInput, refused: WalletRefusalCode | null) {
		if (!input.reply) return;
		const runId = input.runId ?? null;
		const known = this.#storage.kv.get<ReplyNeed>(REPLY_NEED_KEY);
		if (
			known &&
			known.runId === runId &&
			refused !== "monthly_credit_limit_reached"
		)
			return;
		const credits = input.minCredits ?? input.credits;
		if (known?.runId !== runId || known.credits !== credits)
			this.#storage.kv.put(REPLY_NEED_KEY, {
				runId,
				credits,
			} satisfies ReplyNeed);
	}

	/**
	 * Whether a turn no person started can still pay for its model calls. A few
	 * credits left admit small calls but not the turn's main one, so the pool
	 * must cover the last such call this period's credits refused, whichever
	 * tedi made it. Holds nothing: each call is still admitted on its own, and
	 * credits only set aside for now do not stop the turn.
	 */
	async turnCredits(
		input: WalletTurnCreditsInput,
	): Promise<WalletTurnCreditsResult> {
		const nowMs = Date.now();
		const subject = { ...input, userId: null };
		const snapshot = await this.#reads.snapshot(subject, nowMs);
		if (!snapshot) return { allowed: true };
		const refused = this.#storage.kv.get<RefusedBackgroundCall>(
			REFUSED_BACKGROUND_KEY,
		);
		const refusal = (credits: number) =>
			walletRefusal(this.#db, snapshot, subject, credits, nowMs, []);
		// The refused call belongs to the shared pool, not to this tedi's own cap.
		const pool =
			refused?.periodStart === snapshot.periodStart
				? refusal(refused.credits)
				: null;
		const now = refusal(1);
		const denied =
			now && now.code !== "credits_set_aside"
				? now
				: pool?.code === "monthly_credit_limit_reached"
					? pool
					: null;
		return denied
			? {
					allowed: false,
					code: denied.code,
					...creditLimitFacts(snapshot),
				}
			: { allowed: true };
	}

	/**
	 * Count the governed estimate for the period, including while the call is
	 * in flight. Keep these debits out of the Tedix pool, settlement and flush.
	 */
	async admitMemberKey(
		input: WalletMemberKeyAdmissionInput,
	): Promise<WalletMemberKeyAdmissionResult> {
		const nowMs = Date.now();
		const now = new Date(nowMs).toISOString();
		const version = this.#reads.snapshotVersion;
		const snapshot = await this.#reads.snapshot(
			{ ...input, tediId: null },
			nowMs,
		);
		if (version !== this.#reads.snapshotVersion)
			return this.admitMemberKey(input);
		if (!snapshot) return { allowed: false, code: "billing_not_configured" };
		const { periodStart, memberCap, creditFx } = snapshot;
		if (!creditPeriodIsOpen(snapshot, now))
			return { allowed: false, code: "billing_period_inactive" };

		// No await between the replay check, remaining-cap check and debit.
		const known = findMemberKeyAdmission(this.#db, input.idempotencyKey);
		if (known) {
			if (known.userId !== input.userId || known.periodStart !== periodStart)
				throw new Error("Member key admission idempotency conflict");
			return { allowed: true };
		}
		const cost = input.providerCostMicros;
		const credits =
			creditFx && cost !== null && Number.isSafeInteger(cost) && cost >= 0
				? Math.max(1, aiCreditsForProviderCost(cost, creditFx.microUsdPerEur))
				: null;
		if (memberCap !== null) {
			const overCap = (usedOnly: boolean) =>
				walletMemberUsedCredits(
					this.#db,
					snapshot,
					input.userId,
					nowMs,
					usedOnly,
				) +
					(credits ?? 1) >
				memberCap;
			if (overCap(false))
				return overCap(true)
					? {
							allowed: false,
							code: "member_monthly_credit_cap_reached",
							limit: creditLimitFacts(snapshot),
						}
					: { allowed: false, code: "credits_set_aside" };
			if (credits === null)
				return { allowed: false, code: "pricing_unavailable" };
		}
		if (credits !== null)
			insertMemberKeyAdmission(this.#db, {
				idempotencyKey: input.idempotencyKey,
				userId: input.userId,
				periodStart,
				credits,
			});
		return { allowed: true };
	}

	/** Drop cached pool snapshots after a D1 change such as a usage reset. */
	refresh(input: WalletRefreshInput = {}): { refreshed: true } {
		if (input.capReset) resetWalletToolRunCaps(this.#db, input.capReset);
		this.#reads.dropSnapshots();
		return { refreshed: true };
	}

	/** Return a hold whose call was never sent. */
	release(input: { holdId: string }): { released: boolean } {
		const released = deleteUnsettledHold(this.#db, input.holdId);
		if (released) uncountWalletEvent(this.#db, input.holdId);
		return { released };
	}

	/**
	 * The existing hold for this admission key, if any. The same hold id is a
	 * retry of the same admission: replay it while unexpired or settled, as the
	 * D1 reservation did. A different id under the same key means the earlier
	 * admission never wrote its dispatch fence (the fence keeps the hold id, and
	 * a retry reuses it), so an unsettled hold moves to the new id and the
	 * caller writes the fence.
	 */
	#heldFor(input: WalletHoldInput): WalletHoldResult | null {
		const row = findWalletEventByIdempotencyKey(this.#db, input.idempotencyKey);
		if (!row) return null;
		const nowMs = Date.now();
		if (row.eventId !== input.holdId && !row.settled && !row.flushId) {
			moveWalletHold(this.#db, {
				fromId: row.eventId,
				toId: input.holdId,
				expiresAtMs: Date.parse(input.expiresAt),
			});
			return {
				allowed: true,
				holdId: input.holdId,
				credits: row.credits,
				expiresAt: input.expiresAt,
				replayed: false,
			};
		}
		// A hold always has an expiry; a missing one is treated as expired.
		const expiresAt = row.expiresAt ?? 0;
		// Its credits are free again, not used up; a new call gets its own hold.
		if (!row.settled && expiresAt <= nowMs)
			return { allowed: false, code: "credits_set_aside" };
		return {
			allowed: true,
			holdId: row.eventId,
			credits: row.credits,
			expiresAt: new Date(expiresAt).toISOString(),
			replayed: true,
		};
	}

	/**
	 * An ended call's own usage report shrinks its hold to the real cost, so the
	 * unused rest is free for the next reply. It charges nothing: the provider's
	 * log settles the same row later, whatever was reported.
	 */
	reportHold(input: WalletReportHoldInput): WalletReportHoldResult {
		const row = findWalletHold(this.#db, input.holdId);
		if (!row || row.settled) return { reported: false };
		return {
			reported: reportWalletHold(this.#db, {
				holdId: input.holdId,
				credits: aiCreditsForProviderCost(input.providerCostMicros, row.fx),
				usage: input.usage,
				nowMs: Date.now(),
			}),
		};
	}

	/** This period's credits that the billing records do not show yet. */
	pendingCredits(input: WalletPendingCreditsInput): WalletPendingCredits {
		const subject = {
			nowMs: Date.now(),
			periodStart: input.periodStart,
			usageResetThroughMs: input.usageResetThroughMs,
		};
		const used = (kind: "ai" | "code_run") =>
			pendingWalletCredits(this.#db, { ...subject, kind, usedOnly: true });
		const aiCredits = used("ai");
		const toolRunCredits = used("code_run");
		return {
			aiCredits,
			estimatedAiCredits: aiCredits
				? pendingWalletCredits(this.#db, {
						...subject,
						kind: "ai",
						awaitingSettlement: true,
					})
				: 0,
			// Billing displays whole credits, as the cumulative meter bills them.
			toolRunCredits: Math.ceil(toolRunCredits),
			setAsideCredits: Math.ceil(
				Math.max(
					0,
					Math.round(
						(pendingWalletCredits(this.#db, subject) -
							aiCredits -
							toolRunCredits) *
							1_000_000,
					) / 1_000_000,
				),
			),
			replyCredits:
				this.#storage.kv.get<ReplyNeed>(REPLY_NEED_KEY)?.credits ?? null,
		};
	}

	/** Runs with pending estimates, and runs charged while their events are kept. */
	creditRuns(input: WalletCreditRunsInput): WalletCreditRuns {
		return listWalletCreditRuns(this.#db, {
			...input,
			chargedSinceMs: Date.now() - EVENT_RETENTION_MS,
			limit: 20,
		});
	}

	/** Charge a model call's actual provider cost, rounded per call; replays return the first result. */
	async settleHold(
		input: WalletSettleHoldInput,
	): Promise<WalletSettleHoldResult> {
		const row = findWalletHold(this.#db, input.holdId);
		if (!row) return { found: false };
		const period = {
			periodStart: row.periodStart,
			periodEnd: row.periodEnd,
			runId: row.holdContext?.runId ?? null,
			metadata: row.holdContext?.metadata ?? {},
		};
		if (row.settled) return { found: true, credits: row.credits, ...period };
		const credits = aiCreditsForProviderCost(input.providerCostMicros, row.fx);
		settleWalletHold(this.#db, {
			holdId: input.holdId,
			credits,
			nowMs: Date.now(),
		});
		await this.#scheduleFlush(Date.now() + SETTLED_FLUSH_DELAY_MS);
		return { found: true, credits, ...period };
	}

	/** A budget refusal is also its 100% crossing: its owners are asked to raise the limit. */
	async #refuse(
		input: { organizationId: string },
		refusal: WalletRefusal,
		workItemId: string | null,
		nowMs: number,
	): Promise<{
		allowed: false;
		code: WalletRefusalCode;
		budget?: WalletBudgetScope;
		limit?: CreditLimitFacts;
	}> {
		const { budget, spentMicros, limit } = refusal;
		if (!budget)
			return {
				allowed: false,
				code: refusal.code,
				...(limit ? { limit } : {}),
			};
		if (
			budget.limitMicros > 0 &&
			budget.alertedPercent < 100 &&
			queueBudgetAlert(
				this.#db,
				budget,
				100,
				spentMicros ?? 0,
				workItemId,
				nowMs,
			)
		) {
			this.#storage.kv.put(ORG_KEY, input.organizationId);
			await this.#scheduleFlush(nowMs + ALERT_DELAY_MS);
		}
		return {
			allowed: false,
			code: refusal.code,
			budget: { scopeType: budget.scopeType, scopeId: budget.scopeId },
		};
	}

	/** Millionths of a credit each budget has spent: flushed plus unflushed live charges. */
	budgetSpend(input: { budgetIds: string[] }): Record<string, number> {
		const nowMs = Date.now();
		return Object.fromEntries(
			input.budgetIds
				.slice(0, 100)
				.map((id) => [
					id,
					walletBudgetSpent(this.#db, { budgetId: id, nowMs }),
				]),
		);
	}

	#countAgainst(eventId: string, budgets: CreditBudget[]) {
		countWalletEventAgainst(this.#db, {
			eventId,
			budgetIds: budgets.map((budget) => budget.id),
		});
	}

	/** Record provider loads. Only runs admitted under the old FX price are repriced. */
	settle(input: WalletSettleInput): { ok: boolean } {
		const loads = input.anonymousLoads + input.namedLoads;
		const price = findUnflushedCodeRunPrice(this.#db, input.eventId);
		if (loads === 0 && price?.microCredits == null) {
			if (deleteUnflushedCodeRun(this.#db, input.eventId))
				uncountWalletEvent(this.#db, input.eventId);
			return { ok: true };
		}
		if (!price) return { ok: false };
		settleWalletCodeRun(this.#db, {
			eventId: input.eventId,
			anonymousLoads: input.anonymousLoads,
			namedLoads: input.namedLoads,
			credits:
				price.microCredits === null
					? aiCreditsForProviderCost(
							loads * DYNAMIC_WORKER_COST_USD_MICROS,
							price.fx,
						)
					: undefined,
		});
		return { ok: true };
	}

	async alarm(): Promise<void> {
		const organizationId = this.#storage.kv.get<string>(ORG_KEY);
		if (!organizationId || !this.#reads.storeReady()) return;
		const nowMs = Date.now();
		const alertsLeft = await this.#deliverAlerts(organizationId, nowMs);
		// Claim a batch once; a failed flush retries the same flush id, so the
		// consumption source refs dedupe in D1.
		const rows = claimWalletFlush(this.#db, {
			flushId: `${organizationId}:${nowMs}`,
			unsettledBeforeMs: nowMs - UNSETTLED_GRACE_MS,
		});
		if (rows.length > 0) {
			let runMicroCredits: Map<string, number>;
			try {
				await postWalletFlush(coreDb(this.#env), {
					organizationId,
					flushId: rows[0]!.flushId!,
					groups: flushGroups(rows),
					now: new Date(nowMs).toISOString(),
				});
				runMicroCredits = await this.#runMicroCredits(organizationId, rows);
			} catch (error) {
				console.error("[billing-wallet] flush failed", {
					exception: error instanceof Error ? error.name : typeof error,
					events: rows.length,
				});
				await this.#storage.setAlarm(nowMs + RETRY_DELAY_MS);
				return;
			}
			recordWalletFlush(this.#db, {
				flushId: rows[0]!.flushId!,
				nowMs,
				runMicroCredits,
			});
			// The D1 pool now includes these credits; a cached snapshot would
			// count them twice.
			this.#reads.dropSnapshots();
		}
		// A model call never settled within the retention window is not charged,
		// and an alert that fails for two days is dropped.
		pruneWalletStore(this.#db, nowMs, EVENT_RETENTION_MS);
		if (alertsLeft) {
			await this.#storage.setAlarm(nowMs + RETRY_DELAY_MS);
			return;
		}
		const next = walletAlarmMarks(this.#db, EVENT_RETENTION_MS);
		if (next.unflushedAt !== null)
			// Unsettled events can outlive their first flush deadline. Their
			// age must not shorten the next window into a busy alarm loop. A
			// model call settled while this flush was posting keeps the short delay.
			await this.#storage.setAlarm(
				Date.now() +
					(next.settledCall ? SETTLED_FLUSH_DELAY_MS : FLUSH_DELAY_MS),
			);
		else if (next.pruneAt !== null) await this.#storage.setAlarm(next.pruneAt);
	}

	/**
	 * What each legacy flushed tool run costs a Work budget, by billing period: 0
	 * inside the plan's allowance. When a flush crosses it, its runs share the
	 * price of the ones above. Read only when a flushed run has a budget.
	 */
	async #runMicroCredits(
		organizationId: string,
		rows: WalletEvent[],
	): Promise<Map<string, number>> {
		const prices = new Map<string, number>();
		for (const period of budgetedRunPeriods(this.#db, rows[0]!.flushId!)) {
			const { getToolRunOverage } =
				await import("@tedix/db/queries/billing/meters");
			const { runs, creditsPerRun } = await getToolRunOverage(
				coreDb(this.#env),
				{ organizationId, ...period },
			);
			const flushed = rows.filter(
				(row) =>
					row.kind === "code_run" && row.periodStart === period.periodStart,
			).length;
			prices.set(
				period.periodStart,
				(Math.min(runs, flushed) / flushed) * creditsPerRun * 1_000_000,
			);
		}
		return prices;
	}

	/** Tell owners about queued crossings; true when some must be retried. */
	async #deliverAlerts(organizationId: string, nowMs: number) {
		const alerts = listUndeliveredWalletBudgetAlerts(this.#db, 20);
		if (alerts.length === 0) return false;
		// Alerts are rare; their queries would slow every new gateway instance.
		const { deliverCreditBudgetAlert } =
			await import("@tedix/db/queries/work-items/credit-budget-alerts");
		const db = coreDb(this.#env);
		let left = false;
		for (const alert of alerts) {
			try {
				await deliverCreditBudgetAlert(db, {
					orgId: organizationId,
					envelopeId: alert.budgetId,
					limitMicros: alert.limitMicros,
					percent: alert.percent,
					spentMicros: alert.spentMicros,
					workItemId: alert.workItemId,
					now: new Date(nowMs).toISOString(),
				});
				markWalletBudgetAlertDelivered(this.#db, {
					budgetId: alert.budgetId,
					limitMicros: alert.limitMicros,
					percent: alert.percent,
					nowMs,
				});
			} catch (error) {
				left = true;
				console.error("[billing-wallet] budget alert failed", {
					exception: error instanceof Error ? error.name : typeof error,
					percent: alert.percent,
				});
			}
		}
		// The envelope now records the alert; reread it on the next charge.
		this.#reads.dropBudgets();
		return left;
	}

	async #scheduleFlush(at: number) {
		const current = await this.#storage.getAlarm();
		if (current === null || current > at) await this.#storage.setAlarm(at);
	}
}
