/** Credit admission for stored code tools and metered gateway Worker loads. */

import { runtimeInferenceDenialReason } from "@tedix/api-contract/schemas/runtime-entitlements";
import { BillingSettlementModeSchema } from "@tedix/api-contract/schemas/billing-settlement-mode";
import { CODE_RUN_CREDITS } from "@tedix/api-contract/utils/credit-pricing";
import { isRecord } from "@tedix/api-contract/utils/is-record";

import { coreDb } from "@tedix/db/core-store/scope";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreStoreReady } from "../lib/core-store";
import { admitCodeRun } from "@tedix/db/queries/billing/code-run-admission";
import type { ModelAuthoredLoaderCall } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import {
	type WalletChargeInput,
	type WalletSettleInput,
	walletStub,
} from "../billing-wallet";
import type { CallerIdentity } from "./caller-identity";

export type CodeRunAdmission =
	| { allowed: true }
	| { allowed: false; code: string; message: string };

const WALLET_TIMEOUT_MS = 3_000;
/**
 * From 18 to 20 Dec 2026 every billing_wallet_unavailable refusal was a charge
 * that reached the wallet 1 to 3 s after the 3 s timeout and was then allowed
 * in under 70 ms. A charge is idempotent by event, so a retry with the same
 * event replays a charge the first request already recorded.
 */
const WALLET_CHARGE_RETRY_TIMEOUT_MS = 6_000;
const WALLET_CHARGE_RETRY_DELAY_MS = 200;
/**
 * Settling after a run took 1 to 3 s on 18 Dec 2026 with 1 to 5 ms of wallet
 * CPU, so the wait is outside the wallet's synchronous settle; in the
 * background it no longer holds the result and gets more time.
 */
const WALLET_SETTLE_BACKGROUND_TIMEOUT_MS = 10_000;

const REFUSAL_MESSAGES: Record<string, string> = {
	billing_settlement_mode_missing:
		"Tool runs are unavailable: this installation has no billing settlement mode configured.",
	billing_not_configured:
		"Tool runs are unavailable: billing is not configured for this organization.",
	billing_wallet_unavailable:
		"Tool runs are temporarily unavailable because the billing wallet could not confirm the charge.",
	subscription_inactive:
		"Tool runs are paused: the organization's subscription needs attention.",
	billing_period_inactive:
		"Tool runs are paused: the organization's billing period needs to be renewed.",
	monthly_credit_limit_reached:
		"This month's Tedix credits are used up. These still run, each as one direct call such as `async () => billing.get_billing_overview({})` (tedix.* on Connect): billing.get_billing_overview, billing.list_usage_resets, billing.use_usage_reset, billing.create_top_up_checkout to buy a top-up, billing.set_pay_as_you_go to turn on pay-as-you-go or raise its limit, discover.search, discover.describe and codemode.__runtime.",
	credits_set_aside: runtimeInferenceDenialReason("credits_set_aside"),
	tedi_monthly_credit_cap_reached: runtimeInferenceDenialReason(
		"tedi_monthly_credit_cap_reached",
	),
	member_monthly_credit_cap_reached: runtimeInferenceDenialReason(
		"member_monthly_credit_cap_reached",
	),
	work_budget_exhausted:
		"This Work's credit budget is used up. An owner can raise the budget on the Work Item, its project, case or objective.",
};

export function codeRunRefusalMessage(code: string): string {
	return `${REFUSAL_MESSAGES[code] ?? "This tool run was not admitted."} (${code})`;
}

/** Admit and charge one tool run before its dynamic Worker starts. */
export async function admitCodeModeRun(input: {
	env: CoreStoreEnv & { TEDIX_BILLING_SETTLEMENT_MODE?: string };
	organizationId: string | null | undefined;
	executionId: string;
	caller: CallerIdentity | undefined;
	nowMs?: number;
}): Promise<CodeRunAdmission> {
	const organizationId =
		input.organizationId ?? input.caller?.organizationId ?? null;
	const refuse = (code: string): CodeRunAdmission => ({
		allowed: false,
		code,
		message: codeRunRefusalMessage(code),
	});
	const settlementMode = BillingSettlementModeSchema.safeParse(
		input.env.TEDIX_BILLING_SETTLEMENT_MODE,
	);
	if (!settlementMode.success) return refuse("billing_settlement_mode_missing");
	if (settlementMode.data !== "managed") return { allowed: true };
	if (!organizationId || !coreStoreReady(input.env))
		return refuse("billing_not_configured");
	const caller = input.caller;
	const tediId = caller?.authType === "tedi" ? (caller.tediId ?? null) : null;
	const userId =
		caller && caller.authType !== "tedi" ? (caller.userId ?? null) : null;
	const decision = await admitCodeRun(coreDb(input.env), {
		organizationId,
		executionId: input.executionId,
		tediId,
		userId,
		credits: CODE_RUN_CREDITS,
		now: new Date(input.nowMs ?? Date.now()).toISOString(),
	});
	return decision.allowed ? { allowed: true } : refuse(decision.code);
}

/** Charge the organization wallet before the SDK runs; settle returned loader calls even if user code fails. */
export async function executeMeteredCodeMode<T>(input: {
	env: CoreStoreEnv & {
		MCP_SUBSCRIPTIONS?: DurableObjectNamespace;
		TEDIX_BILLING_SETTLEMENT_MODE?: string;
	};
	organizationId: string | null | undefined;
	executionId: string;
	caller: CallerIdentity | undefined;
	/** The verified agent session this run acts in, when the caller named one. */
	agentSessionId?: string | null;
	/** Settles after the response instead of holding the run's result. */
	waitUntil?: (promise: Promise<unknown>) => void;
	execute: (onLoad: (call: ModelAuthoredLoaderCall) => void) => Promise<T>;
}): Promise<T> {
	const mode = BillingSettlementModeSchema.safeParse(
		input.env.TEDIX_BILLING_SETTLEMENT_MODE,
	);
	if (!mode.success)
		throw new Error(codeRunRefusalMessage("billing_settlement_mode_missing"));
	if (mode.data !== "managed") return input.execute(() => {});
	const organizationId = input.organizationId ?? input.caller?.organizationId;
	if (!organizationId || !input.env.MCP_SUBSCRIPTIONS)
		throw new Error(codeRunRefusalMessage("billing_not_configured"));
	const wallet = walletStub(input.env, organizationId);
	const eventId = `dynamic-worker:${input.executionId}`;
	const call = async (
		route: "charge" | "settle",
		body: unknown,
		timeoutMs = WALLET_TIMEOUT_MS,
	): Promise<unknown> => {
		const signal = AbortSignal.timeout(timeoutMs);
		const { promise: deadline, reject } = Promise.withResolvers<never>();
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		const request = async () => {
			const response = await wallet.fetch(
				`https://wallet.internal/wallet/${route}`,
				{
					method: "POST",
					body: JSON.stringify(body),
					signal,
				},
			);
			signal.throwIfAborted();
			if (!response.ok) throw new Error(`Wallet status ${response.status}`);
			return response.json();
		};
		// Stop waiting even if the stub or its response body ignores the signal.
		try {
			return await Promise.race([request(), deadline]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	};
	const charge: WalletChargeInput = {
		organizationId,
		eventId,
		tediId:
			input.caller?.authType === "tedi" ? (input.caller.tediId ?? null) : null,
		userId:
			input.caller?.authType !== "tedi" ? (input.caller?.userId ?? null) : null,
		workItemId: input.caller?.requestWorkItemId ?? null,
		agentSessionId:
			input.agentSessionId ?? input.caller?.externalAgentSessionId ?? null,
	};
	const unavailable = codeRunRefusalMessage("billing_wallet_unavailable");
	const decision = await call("charge", charge).catch(
		async (first: unknown) => {
			console.warn("[code-run-admission] wallet charge retried", {
				exception: first instanceof Error ? first.name : typeof first,
			});
			await new Promise((resolve) =>
				setTimeout(resolve, WALLET_CHARGE_RETRY_DELAY_MS),
			);
			return call("charge", charge, WALLET_CHARGE_RETRY_TIMEOUT_MS).catch(
				(cause: unknown) => {
					throw new Error(unavailable, { cause });
				},
			);
		},
	);
	if (!isRecord(decision) || typeof decision.allowed !== "boolean")
		throw new Error(unavailable);
	if (!decision.allowed)
		throw new Error(
			typeof decision.code === "string"
				? codeRunRefusalMessage(decision.code)
				: unavailable,
		);
	const calls: ModelAuthoredLoaderCall[] = [];
	try {
		return await input.execute((loaded) => calls.push(loaded));
	} finally {
		const settle: WalletSettleInput = {
			eventId,
			anonymousLoads: calls.filter((c) => c.identity === "anonymous").length,
			namedLoads: calls.filter((c) => c.identity === "named").length,
		};
		// A finished run keeps its result when settlement fails: the wallet
		// flushes an unsettled charge as one load after its grace period.
		const startedAt = Date.now();
		const settled = call(
			"settle",
			settle,
			input.waitUntil ? WALLET_SETTLE_BACKGROUND_TIMEOUT_MS : WALLET_TIMEOUT_MS,
		).then(
			() => undefined,
			(error: unknown) => {
				console.warn("[code-run-admission] wallet settlement deferred", {
					exception: error instanceof Error ? error.name : typeof error,
					loads: calls.length,
					elapsedMs: Date.now() - startedAt,
				});
			},
		);
		if (input.waitUntil) input.waitUntil(settled);
		else await settled;
	}
}
