import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import { getTedixCreditsOff } from "@tedix/db/queries/runner-policy";
import { walletRpc } from "../lib/wallet-rpc";
import {
	type CreditLimitFacts,
	creditLimitMessage,
	isMonthlyCreditDenial,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	creditLimitFacts,
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import type {
	AuthorizeRuntimeInferenceInput,
	AuthorizeRuntimeInferenceResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { ProviderExecutionAdmissionGuard } from "@tedix/db/queries/provider-executions";
import type { NewProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import type { DbClient } from "@tedix/db/client";
import { getInferenceAdmissionReads } from "@tedix/db/queries/billing/inference-admission";
import type { InferenceReads } from "@tedix/db/queries/billing/inference-reads";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import {
	estimateAiCredits,
	estimateProviderCostMicros,
	outputTokensWithin,
	prepareAiCreditEstimate,
} from "@tedix/db/queries/billing/ai-credit-estimates";
import { runtimeEntitlementIsActive } from "@tedix/db/queries/runtime-entitlements";
import { buildProviderExecutionInsertStatement } from "@tedix/db/queries/provider-executions";
import type {
	WalletHoldInput,
	WalletHoldResult,
	WalletMemberKeyAdmissionResult,
} from "@tedix/api-contract/schemas/billing-wallet";
import { toJsonRecord } from "@tedix/db/utils/json";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import {
	aiGatewayModelTierAllowed,
	resolveAiGatewayAdmissionPolicy,
} from "./ai-gateway-admission-policy";
import {
	markAdmission,
	settle,
	unwrap,
} from "./runtime-budget-admission-helpers";

/** Longer than an ended call needs to report its use to the wallet. */
const SET_ASIDE_RETRY_MS = 1_500;
/** A reply that needs credits for fewer output tokens than this is not worth starting. */
const MIN_OUTPUT_TOKENS = 1_024;
/** Chat replies ask for at least this much output; titles and labels ask for less. */
const REPLY_OUTPUT_TOKENS = 4_096;

/** A refusal, with what the wallet or the pool knows about the limit it met. */
type BudgetDecision =
	| Extract<RuntimeBudgetDecision, { allowed: true }>
	| (Extract<RuntimeBudgetDecision, { allowed: false }> & {
			limit?: CreditLimitFacts;
			neededCredits?: number;
	  });

/**
 * {@link decideRuntimeBudget}, with a credit or cap refusal saying which limit
 * was reached, what to do and when it starts again.
 */
export async function authorizeRuntimeBudget(
	input: Parameters<typeof decideRuntimeBudget>[0],
): Promise<RuntimeBudgetDecision> {
	const decision = await decideRuntimeBudget(input);
	if (decision.allowed) return decision;
	const { limit, neededCredits, ...refusal } = decision;
	if (!isMonthlyCreditDenial(refusal.code)) return refusal;
	// A plan assigned until a date ends the entitlement before the billing
	// period, so the wallet's period end is the renewal date.
	const facts = limit ?? {
		periodEnd: refusal.entitlement?.effectivePeriod.endsAt,
		status: refusal.entitlement?.status,
		includedCredits: refusal.entitlement?.limits.includedMonthlyCredits,
	};
	return {
		...refusal,
		message: creditLimitMessage(refusal.code, facts, neededCredits),
	};
}

async function decideRuntimeBudget(input: {
	db: DbClient;
	env:
		| CloudflareEnv
		| { TEDIX_BILLING_SETTLEMENT_MODE?: string; MCP_SERVICE?: unknown };
	request: Omit<
		AuthorizeRuntimeInferenceInput,
		"execution" | "workItemId" | "originToken"
	> & {
		provider: string;
		model: string;
	};
	execution?: NewProviderExecutionAttemptRow;
	executionGuard?: ProviderExecutionAdmissionGuard;
	/** The execution's dispatch fence already exists (a retry): write no second one. */
	executionPersisted?: boolean;
	/** Spend counts against this Work Item's credit budgets. */
	workItemId?: string | null;
	/**
	 * The organization's own credential pays upstream. A member's estimate
	 * counts against their cap, without holding or charging Tedix credits.
	 */
	tenantPaid?: boolean;
	/**
	 * The sender lowers its output limit to the decision's `maxOutputTokens`, so
	 * a person's call can run on the last credits instead of being refused.
	 */
	capsOutput?: boolean;
	nowMs?: number;
	preflightOnly?: boolean;
	/** Reads already started for this organization, tedi and settlement mode. */
	reads?: InferenceReads;
}): Promise<BudgetDecision> {
	const mode = resolveBillingSettlementMode(input.env);
	if (mode !== input.request.settlementMode) {
		throw new Error(
			`Runtime settlement mode mismatch: caller=${input.request.settlementMode} api=${mode}`,
		);
	}
	const nowMs = input.nowMs ?? Date.now();
	const admissionAt = Date.now();
	let readMs = 0;
	let reserveMs = 0;
	let estimateMs = 0;
	let holdMs = 0;
	let fenceMs = 0;
	const done = (outcome: string) =>
		markAdmission({
			runId: input.request.runId ?? null,
			organizationId: input.request.organizationId,
			mode,
			outcome,
			readMs,
			reserveMs,
			estimateMs,
			holdMs,
			fenceMs,
			totalMs: Date.now() - admissionAt,
		});
	// The reads are hoisted into one batch; the CHECKS below keep their original
	// order deliberately. Deciding the policy outcome before the entitlement
	// early-returns would turn a clean `entitlement_not_configured` denial into
	// the `policy_unresolved` throw, which the runtime maps to a
	// billing_service_error — a 500 class where a denial belongs.
	const readAt = Date.now();
	// Independent of the reads: the catalog, and the managed call's rate lookup
	// (the plan's FX rate is applied once the reads return it).
	// The organization's catalog: a model whose provider the organization has
	// not enabled is absent, so the gateway refuses it rather than running it.
	const catalogRead = settle(
		input.reads?.catalog ??
			getModelCatalogConfig(input.db, input.request.organizationId),
	);
	// An organization with Tedix credits off pays for every call itself.
	const creditsOffRead = input.tenantPaid
		? null
		: settle(
				input.reads?.runnerPolicy.then(tedixCreditsOff) ??
					getTedixCreditsOff(input.db, input.request.organizationId),
			);
	const estimateRead =
		mode === "managed" && !input.preflightOnly && !input.tenantPaid
			? settle(
					prepareAiCreditEstimate(input.db, {
						provider: input.request.provider,
						model: input.request.model,
						execution: input.execution,
						estimatedInputTokens: input.request.estimatedInputTokens,
						estimatedOutputTokens: input.request.estimatedOutputTokens,
						now: new Date(nowMs).toISOString(),
					}),
				)
			: null;
	const {
		entitlement,
		policies: policySources,
		billingPlan: plan,
	} = await (input.reads?.admission ??
		getInferenceAdmissionReads(
			input.db,
			input.request.organizationId,
			input.request.tediId,
			{ billingPlan: mode === "managed" && !input.preflightOnly },
		));
	readMs = Date.now() - readAt;
	if (creditsOffRead && unwrap(await creditsOffRead)) {
		done("tedix_credits_off");
		return { allowed: false, code: "tedix_credits_off", entitlement };
	}
	if (!entitlement) {
		done("entitlement_not_configured");
		return {
			allowed: false,
			code: "entitlement_not_configured",
			entitlement: null,
		};
	}
	if (entitlement.status !== "trial" && entitlement.status !== "active") {
		done("entitlement_inactive");
		return { allowed: false, code: "entitlement_inactive", entitlement };
	}
	if (!runtimeEntitlementIsActive(entitlement, nowMs)) {
		done("entitlement_period_inactive");
		return {
			allowed: false,
			code: "entitlement_period_inactive",
			entitlement,
		};
	}
	if (!policySources || !policySources.tediFound) {
		// A slow FAILING admission is exactly as interesting as a slow successful
		// one; emit before throwing so this path is not a hole in the timing.
		done("policy_unresolved");
		throw new Error("AI Gateway policy attribution does not resolve in D1");
	}
	const aiGatewayPolicy = resolveAiGatewayAdmissionPolicy(policySources);
	const catalog = unwrap(await catalogRead);
	if (
		// An org-key route maps whatever the org's gateway exposes; catalog
		// membership and plan model tiers apply to platform-paid models only.
		!input.tenantPaid &&
		!aiGatewayModelTierAllowed(
			input.request.provider,
			input.request.model,
			aiGatewayPolicy,
			catalog.entries,
		)
	) {
		done("model_tier_not_allowed");
		return {
			allowed: false,
			code: "model_tier_not_allowed",
			entitlement,
		};
	}
	if (mode !== "managed") {
		done("allowed_unmanaged");
		return {
			allowed: true,
			settlementMode: mode,

			reservationId: null,
			expiresAt: null,
			estimatedCredits: null,
		};
	}

	if (input.preflightOnly) {
		if (input.tenantPaid) {
			done("allowed_preflight");
			return {
				allowed: true,
				settlementMode: mode,
				reservationId: null,
				expiresAt: null,
				estimatedCredits: 0,
			};
		}
		// Dispatch readiness only: the paid call still reserves its own credits.
		const now = new Date(nowMs).toISOString();
		const snapshot = await getCreditPoolSnapshot(input.db, {
			organizationId: input.request.organizationId,
			now,
			subject: {
				tediId: input.request.tediId,
				userId: input.request.userId,
			},
		});
		if (!snapshot) {
			done("billing_not_configured");
			return { allowed: false, code: "billing_not_configured", entitlement };
		}
		const credits = await estimateAiCredits(input.db, {
			creditFx: snapshot.creditFx,
			provider: input.request.provider,
			model: input.request.model,
			execution: input.execution,
			estimatedInputTokens: input.request.estimatedInputTokens,
			estimatedOutputTokens: input.request.estimatedOutputTokens,
			now,
		});
		if (credits === null || !Number.isSafeInteger(credits) || credits < 0) {
			done("pricing_unavailable");
			return { allowed: false, code: "pricing_unavailable", entitlement };
		}
		const refusal = creditRefusalReason(snapshot, { now, credits });
		done(refusal ?? "allowed_preflight");
		if (refusal)
			return {
				allowed: false,
				code: refusal,
				entitlement,
				limit: creditLimitFacts(snapshot, snapshot.availableCredits),
				neededCredits: credits,
			};
		return {
			allowed: true,
			settlementMode: mode,
			reservationId: null,
			expiresAt: null,
			estimatedCredits: credits,
		};
	}
	const reserveAt = Date.now();
	if (!plan) {
		done("billing_not_configured");
		return { allowed: false, code: "billing_not_configured", entitlement };
	}
	if (input.tenantPaid) {
		if (input.execution && !input.executionPersisted) {
			const written = await buildProviderExecutionInsertStatement(
				input.db,
				input.execution,
				input.executionGuard,
			);
			if ((written.meta?.changes ?? 0) <= 0) {
				done("execution_refused");
				throw new Error("Execution admission refused by its dispatch guard");
			}
		}
		if (input.request.userId) {
			if (!input.execution)
				throw new Error("Member key admission requires a dispatch fence");
			const estimateAt = Date.now();
			const providerCostMicros = await estimateProviderCostMicros(input.db, {
				provider: input.execution.provider,
				modelId: input.execution.requestModel,
				deploymentScope: input.execution.deploymentScope,
				estimatedInputTokens: input.request.estimatedInputTokens,
				estimatedOutputTokens: input.request.estimatedOutputTokens,
				now: new Date(nowMs).toISOString(),
			}).catch(() => null);
			estimateMs = Date.now() - estimateAt;
			const holdAt = Date.now();
			const member = (await walletRpc(input.env).wallet(
				input.request.organizationId,
				"admit-member-key",
				{
					organizationId: input.request.organizationId,
					userId: input.request.userId,
					idempotencyKey: input.request.idempotencyKey,
					providerCostMicros,
				},
			)) as WalletMemberKeyAdmissionResult;
			holdMs = Date.now() - holdAt;
			if (!member.allowed) {
				done(member.code);
				return {
					allowed: false,
					code: member.code,
					entitlement,
					limit: member.limit,
				};
			}
		}
		reserveMs = Date.now() - reserveAt;
		done("allowed_tenant_paid");
		return {
			allowed: true,
			settlementMode: mode,
			reservationId: null,
			expiresAt: null,
			estimatedCredits: null,
			tenantPaid: true,
		};
	}
	const estimateAt = Date.now();
	const quote = unwrap(await estimateRead!)(plan.creditFx);
	const credits = quote?.credits;
	estimateMs = Date.now() - estimateAt;
	if (!quote || !Number.isSafeInteger(credits) || credits! < 0) {
		done("pricing_unavailable");
		return { allowed: false, code: "pricing_unavailable", entitlement };
	}
	const wallet = walletRpc(input.env);
	const holdId = input.execution?.billingReservationId ?? crypto.randomUUID();
	// The hold and the dispatch fence are independent writes, so they run
	// together. A retry whose fence already exists writes no second one. A
	// fence left behind by a credit refusal sends nothing; a retry reuses it.
	const holdAt = Date.now();
	const { estimatedOutputTokens } = input.request;
	const spendsLastCredits = Boolean(input.capsOutput && input.request.userId);
	const leastOutputTokens = Math.min(MIN_OUTPUT_TOKENS, estimatedOutputTokens);
	const requestHold = async (acceptSetAside: boolean) =>
		(await wallet.wallet(input.request.organizationId, "hold", {
			organizationId: input.request.organizationId,
			holdId,
			idempotencyKey: input.request.idempotencyKey,
			tediId: input.request.tediId ?? null,
			userId: input.request.userId ?? null,
			credits: quote.credits,
			...(spendsLastCredits
				? {
						minCredits: quote.creditsFor(leastOutputTokens),
						acceptSetAside,
						reply: estimatedOutputTokens >= REPLY_OUTPUT_TOKENS,
					}
				: {}),
			workItemId: input.workItemId ?? null,
			runId: input.request.runId ?? null,
			metadata:
				input.request.metadata === undefined
					? undefined
					: toJsonRecord(input.request.metadata),
			expiresAt:
				input.execution?.sendBefore ??
				new Date(nowMs + 10 * 60 * 1_000).toISOString(),
		} satisfies WalletHoldInput)) as WalletHoldResult;
	const holdRequest = requestHold(false).then(async (first) => {
		let result = first;
		// The next step of a reply can ask before the step that just ended has
		// returned its unused credits, so one refusal is worth one short wait.
		if (!first.allowed && first.code === "credits_set_aside") {
			await new Promise((resolve) => setTimeout(resolve, SET_ASIDE_RETRY_MS));
			result = await requestHold(true);
		}
		holdMs = Date.now() - holdAt;
		return result;
	});
	const fenceRequest =
		input.execution && !input.executionPersisted
			? settle(
					buildProviderExecutionInsertStatement(
						input.db,
						input.execution,
						input.executionGuard,
					).then((result) => {
						fenceMs = Date.now() - holdAt;
						return (result.meta?.changes ?? 0) > 0;
					}),
				)
			: null;
	const [hold, fence] = await Promise.all([holdRequest, fenceRequest]);
	if (!hold.allowed) {
		reserveMs = Date.now() - reserveAt;
		done(hold.code);
		const neededCredits = spendsLastCredits
			? quote.creditsFor(leastOutputTokens)
			: quote.credits;
		const leftCredits = hold.limit?.leftCredits;
		return {
			allowed: false,
			code: hold.code,
			entitlement,
			limit: hold.limit,
			neededCredits,
			...(hold.code === "monthly_credit_limit_reached" && leftCredits
				? {
						shortfall: {
							leftCredits,
							neededCredits,
							outputCredits: quote.creditsFor(
								spendsLastCredits ? leastOutputTokens : estimatedOutputTokens,
								0,
							),
						},
					}
				: {}),
		};
	}
	const maxOutputTokens =
		spendsLastCredits && hold.credits < quote.credits
			? outputTokensWithin(quote, hold.credits, estimatedOutputTokens)
			: undefined;
	if (maxOutputTokens === null) {
		// Only a replay of a call that already ended holds this little.
		reserveMs = Date.now() - reserveAt;
		done("credits_set_aside");
		return { allowed: false, code: "credits_set_aside", entitlement };
	}
	if (fence && !(fence.ok && fence.value)) {
		// Without its fence the held credits have no call to settle against.
		await wallet
			.wallet(input.request.organizationId, "release", {
				holdId: hold.holdId,
			})
			.catch((error: unknown) =>
				// The hold expires on its own; keep the admission error.
				console.error("[runtime-budget] hold release failed", {
					exception: error instanceof Error ? error.name : typeof error,
				}),
			);
		reserveMs = Date.now() - reserveAt;
		done("execution_refused");
		if (!fence.ok) throw fence.error;
		throw new Error("Execution admission refused by its dispatch guard");
	}
	reserveMs = Date.now() - reserveAt;
	done(hold.replayed ? "allowed_replay" : "allowed");
	return {
		allowed: true,
		settlementMode: mode,
		reservationId: hold.holdId,
		expiresAt: hold.expiresAt,
		estimatedCredits: hold.credits,
		...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
	};
}

export type RuntimeBudgetDecision =
	| Extract<AuthorizeRuntimeInferenceResponse, { allowed: false }>
	| Omit<
			Extract<AuthorizeRuntimeInferenceResponse, { allowed: true }>,
			"executionId" | "sendBefore" | "attributionVersion"
	  >;
