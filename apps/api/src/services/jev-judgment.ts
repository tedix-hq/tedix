import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import type { DbClient } from "@tedix/db/client";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import {
	callJev,
	JEV_MODEL,
	JevOffMenuError,
	JevRequestError,
	JevResponseError,
} from "@tedix/workers-ai/jev";
import { buildModelRef } from "@tedix/api-contract/schemas/model-catalog";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	recordProviderTransitions,
	type ProviderTransition,
} from "./provider-key-admission";
import { recordProviderKeyUsage } from "./provider-key-usage";
import { resolveProviderModelRate } from "./provider-model-pricing";
import {
	computeCostMicros,
	type ProviderTokenRates,
} from "@tedix/db/utils/model-pricing";
import {
	applyKernelProviderCredential,
	billingPolicyDenialCode,
	kernelRegionalExecution,
	reserveKernelBilling,
} from "../rpc/routers/kernel/billing-reservation";
import {
	kernelGatewayMetadata,
	type KernelGatewayContext,
	type KernelExecutionAttempt,
} from "../rpc/routers/kernel/gateway-attribution";
import type { JevEnv } from "@tedix/workers-ai/jev";
import type { DecisionModel } from "@tedix/api-contract/schemas/jev";
import type { KernelWorkersAiEnv } from "../rpc/routers/kernel/workers-ai-client";

import type { JevQuestion, JevRequest, JevResult } from "@tedix/workers-ai/jev";
/** Paid usage could not reach D1. The caller must retain its execution evidence. */
export class JevUsagePersistenceError extends Error {
	constructor(readonly executionId: string) {
		super(`Jev usage persistence failed for execution ${executionId}`);
		this.name = "JevUsagePersistenceError";
	}
}

export class JevMissingRateError extends Error {
	constructor() {
		super("Jev judgment requires a published provider rate");
		this.name = "JevMissingRateError";
	}
}

/**
 * After a provider timeout, the same purpose skips dispatch for this long and
 * reports `skipped_recent_timeout`. A slow provider then costs one wait per
 * isolate and window, not one per call, and no in-flight call is aborted.
 */
const TIMEOUT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_ENTRIES = 64;
const timeoutCooldowns = new Map<string, number>();

function cooldownKey(
	organizationId: string,
	source: string,
	model: string | undefined,
	transport: string,
) {
	return `${organizationId}|${source}|${model ?? "default"}|${transport}`;
}

function inCooldown(key: string, now: number) {
	const until = timeoutCooldowns.get(key);
	if (until === undefined) return false;
	if (until > now) return true;
	timeoutCooldowns.delete(key);
	return false;
}

function startCooldown(key: string, now: number) {
	if (timeoutCooldowns.size >= MAX_COOLDOWN_ENTRIES)
		for (const [entry, until] of timeoutCooldowns)
			if (until <= now) timeoutCooldowns.delete(entry);
	if (timeoutCooldowns.size >= MAX_COOLDOWN_ENTRIES)
		timeoutCooldowns.delete(timeoutCooldowns.keys().next().value!);
	timeoutCooldowns.set(key, now + TIMEOUT_COOLDOWN_MS);
}

/** Test seam: forget recorded timeouts. */
export function resetJevTimeoutCooldowns() {
	timeoutCooldowns.clear();
}

/** One Settings > Providers source a decision may run on, in the order tried. */
export interface DecisionSource {
	id: string;
	kind: "tedix_included" | "api_key";
	/** An own key comes earlier in source order. */
	afterTenant: boolean;
}

/**
 * The Providers sources that can serve a decision model, in source order.
 * Clef runs on Workers AI: an enabled own Workers AI key pays, or Tedix's
 * Cloudflare account while Tedix credits are on (after an own key, only with
 * fallback to Tedix included). TypeSafe Jev runs only on Tedix's Cloudflare
 * account. A source that hides the model is skipped. Admission checks each
 * source again, with residency on the final route and the key's spend limit.
 */
export function planDecisionSources(
	policy: OrganizationRunnerPolicy | null | undefined,
	model: string,
): DecisionSource[] {
	const ownKeys = model !== JEV_MODEL;
	const sources: DecisionSource[] = [];
	let afterTenant = false;
	for (const [id, source] of orderedProviders(
		effectiveProviders(policy),
		policy?.sourceOrder,
	)) {
		if (
			!source.enabled ||
			source.models[model]?.hidden ||
			!source.chatProviders?.includes("workers-ai")
		)
			continue;
		if (source.kind === "api_key") {
			if (!ownKeys || source.apiKey?.vendor !== "workers-ai") continue;
			sources.push({ id, kind: "api_key", afterTenant });
			afterTenant = true;
		} else if (
			source.kind === "tedix_included" &&
			!tedixCreditsOff(policy) &&
			(!afterTenant || tedixFallbackAllowed(policy)) &&
			!sources.some((planned) => planned.kind === "tedix_included")
		)
			sources.push({ id, kind: "tedix_included", afterTenant });
	}
	return sources;
}

/** Refusals that belong to one source, so the next source may still serve. */
const SOURCE_DENIALS = new Set([
	"provider_spend_limit_reached",
	"provider_key_unavailable",
	"model_route_unavailable",
	"eu_provider_route_required",
	"eu_provider_credential_required",
]);

export interface JevJudgmentInput<
	Q extends Record<string, JevQuestion>,
> extends JevRequest<Q> {
	db: DbClient;
	env: KernelWorkersAiEnv & JevEnv;
	context: KernelGatewayContext;
	source: string;
	billingSource: "kernel" | "system";
	sessionType: NonNullable<NewTediCallCost["sessionType"]>;
	/** Explicit per-purpose promotion target; omitted keeps the adopted Jev default. */
	model?: DecisionModel;
	transport?: "cloudflare" | "direct";
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
	reportMissingRate?: boolean;
	reportOffMenu?: boolean;
	/** Report the classified failure without exposing provider or billing details. */
	onUnavailable?: (reason: string) => void;
	/** A real Worker/DO lifetime holder; admission remains awaited. */
	holdUsagePersistence?: (work: Promise<void>) => void;
}

/**
 * One decision on the organization's Providers: each planned source is
 * admitted in turn, and a source whose own refusal (key, spend limit,
 * residency, route) stops it moves the decision to the next one, written as
 * a provider.transition with the payer before and after. Each admitted
 * dispatch is sent once; receipt retries never replay inference.
 * Null, with `onUnavailable`, when no source serves the decision: callers
 * then keep their non-model behavior.
 *
 * A caller may stop waiting (a read cut at its deadline) while the paid call
 * still runs. The judgment is tracked on the request's core-store scope, so
 * its Postgres client stays open until the receipt write and its retries end.
 */
export function executeJevJudgment<Q extends Record<string, JevQuestion>>(
	input: JevJudgmentInput<Q>,
): Promise<JevResult<Q> | null> {
	const judgment = judge(input);
	trackCoreStoreWork(judgment.catch(() => undefined));
	return judgment;
}

async function judge<Q extends Record<string, JevQuestion>>(
	input: JevJudgmentInput<Q>,
): Promise<JevResult<Q> | null> {
	const { db, env, context, source, model, signal } = input;
	const transport = input.transport ?? env.JEV_TRANSPORT ?? "cloudflare";
	if (!context.organizationId || signal?.aborted) {
		input.onUnavailable?.(
			signal?.aborted ? "aborted_or_timeout" : "missing_organization",
		);
		return null;
	}
	const organizationId = context.organizationId;
	const cooldown = cooldownKey(organizationId, source, model, transport);
	if (inCooldown(cooldown, Date.now())) {
		console.info(
			`[jev-judgment] judgment skipped reason=skipped_recent_timeout source=${source}`,
		);
		input.onUnavailable?.("skipped_recent_timeout");
		return null;
	}
	const decisionModel = model ?? JEV_MODEL;
	let policy: OrganizationRunnerPolicy | null;
	try {
		policy = (await getOrganizationRunnerPolicy(db, organizationId)) ?? null;
	} catch {
		// Without the organization's Providers nothing may decide who pays.
		console.warn(
			`[jev-judgment] judgment unavailable reason=providers_unavailable source=${source}`,
		);
		input.onUnavailable?.("providers_unavailable");
		return null;
	}
	const sources = planDecisionSources(
		policy,
		transport === "direct" ? JEV_MODEL : decisionModel,
	);
	if (sources.length === 0) {
		const reason = tedixCreditsOff(policy)
			? "billing_tedix_credits_off"
			: "billing_model_route_unavailable";
		console.info(
			`[jev-judgment] judgment unavailable reason=${reason} source=${source}`,
		);
		input.onUnavailable?.(reason);
		return null;
	}
	const decisionId = crypto.randomUUID();
	const transitions: ProviderTransition[] = [];
	const payer = (planned: DecisionSource) =>
		planned.kind === "api_key" ? ("tenant" as const) : ("tedix" as const);
	try {
		for (const [index, planned] of sources.entries()) {
			const next = sources[index + 1];
			const outcome = await judgeOnSource(input, planned, {
				transport,
				cooldown,
				moveOnDenial: next !== undefined,
			});
			if (outcome.kind === "done") return outcome.result;
			transitions.push({
				fromProvider: planned.id,
				toProvider: next!.id,
				fromPayer: payer(planned),
				toPayer: payer(next!),
				reason: outcome.code as ProviderTransition["reason"],
			});
		}
		return null;
	} finally {
		if (transitions.length)
			await recordProviderTransitions(db, {
				organizationId,
				idempotencyKey: `decision:${decisionId}`,
				model: decisionModel,
				transitions,
			}).catch(() =>
				console.warn("[jev-judgment] provider transition not recorded", {
					source,
				}),
			);
	}
}

/** One admission and one dispatch on one planned source. */
async function judgeOnSource<Q extends Record<string, JevQuestion>>(
	input: JevJudgmentInput<Q>,
	planned: DecisionSource,
	options: {
		transport: "cloudflare" | "direct" | string;
		cooldown: string;
		/** A later source exists, so a refusal of this one moves on. */
		moveOnDenial: boolean;
	},
): Promise<
	{ kind: "done"; result: JevResult<Q> | null } | { kind: "next"; code: string }
> {
	const {
		db,
		env,
		context,
		state,
		questions,
		source,
		billingSource,
		sessionType,
		model,
		timeoutMs = 2000,
		signal,
		onExecutionAttempts,
	} = input;
	const { transport } = options;
	let admitted: KernelGatewayContext | undefined;
	let ownKeyPaid = false;
	let admittedRate: (ProviderTokenRates & { id: string }) | undefined;
	let failureReason = "transport_configuration_or_request";
	const attempts: KernelExecutionAttempt[] = [];
	const decisionModel = model ?? JEV_MODEL;
	const billingContext: KernelGatewayContext = {
		...context,
		source,
		executionAttempts: attempts,
		// Clef is a Workers AI model, so admission checks this exact source:
		// enabled, model not hidden, credits and fallback, then its key.
		...(decisionModel !== JEV_MODEL && transport !== "direct"
			? {
					providerSource: {
						id: planned.id,
						modelRef: buildModelRef("workers-ai", decisionModel),
						kind: planned.kind,
						afterTenant: planned.afterTenant,
					},
				}
			: {}),
	};
	const client = {
		env: { ...env, JEV_TRANSPORT: transport },
		ownKeyFromProviders: planned.kind === "api_key",
		authorize: async ({
			execution,
			body,
		}: Parameters<Parameters<typeof callJev>[0]["authorize"]>[0]) => {
			failureReason = "rate_lookup_failed";
			const rate = await resolveProviderModelRate(env, {
				provider: execution.provider,
				modelId: execution.requestModel,
				deploymentScope: providerDeploymentScope(execution),
				occurredAt: new Date().toISOString(),
			});
			if (rate.status !== "resolved") {
				failureReason = `rate_${rate.reason}`;
				throw new Error("Jev judgment requires a governed provider rate");
			}
			admittedRate = rate.rate;
			failureReason = "billing_admission_failed";
			admitted = await reserveKernelBilling(env, {
				context: billingContext,
				source: billingSource,
				execution,
				body,
				tokenEstimates: {
					// A byte is a conservative token bound; /3 undercounts multilingual state.
					input:
						typeof body === "string"
							? Math.max(1, new TextEncoder().encode(body).byteLength)
							: 30000,
					// Bound copied legends plus answer probabilities and envelope for any primitive.
					output: Object.values(questions).reduce(
						(sum, question) =>
							sum +
							new TextEncoder().encode(JSON.stringify(question)).byteLength +
							1024,
						128,
					),
				},
			});
			context.executionAttempts?.push(...attempts);
			onExecutionAttempts?.(attempts);
			failureReason = "dispatch_failed";
			const own = kernelRegionalExecution(admitted);
			const reserved = admitted;
			ownKeyPaid =
				own?.provider === "workers-ai" &&
				own.transportKind === "direct-https" &&
				Boolean(reserved.executionId);
			return {
				attribution: kernelGatewayMetadata(reserved),
				...(ownKeyPaid
					? {
							ownKey: {
								execution: own!,
								executionId: reserved.executionId!,
								organizationId: context.organizationId!,
								applyCredential: (headers: Headers) => {
									applyKernelProviderCredential(reserved, headers);
								},
							},
						}
					: {}),
			};
		},
	};
	async function recordUsage(
		usage: {
			input_tokens: number;
			output_tokens: number;
		},
		resolvedModel?: string,
		callDurationMs?: number,
	) {
		const attempt = attempts.at(-1);
		if (!attempt || !admitted?.executionId)
			throw new Error("Missing Jev execution admission");
		const tokens = {
			inputTokens: usage.input_tokens,
			outputTokens: usage.output_tokens,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		attempt.usage = tokens;
		if (ownKeyPaid) {
			// The organization's key paid: a tenant-paid receipt that counts
			// toward the key's monthly spend limit, and no credits move.
			const { recorded } = await recordProviderKeyUsage({
				db,
				env,
				request: {
					organizationId: context.organizationId!,
					executionId: admitted.executionId,
					inputTokens: usage.input_tokens,
					outputTokens: usage.output_tokens,
					callDurationMs,
				},
			}).catch(() => ({ recorded: false }));
			if (!recorded) {
				console.error(
					"[jev-judgment] own-key usage not persisted; reconciliation required",
					{
						executionId: admitted.executionId,
						organizationId: context.organizationId,
						inputTokens: usage.input_tokens,
						outputTokens: usage.output_tokens,
					},
				);
				throw new JevUsagePersistenceError(admitted.executionId);
			}
			return;
		}
		if (!admittedRate) throw new Error("Missing admitted Jev rate");
		const micros = computeCostMicros(admittedRate, tokens);
		const priced = {
			costUsd: micros === null ? null : Number(micros) / 1_000_000,
			rateVersionId: admittedRate.id,
			reason: micros === null ? "invalid_usage" : null,
		};
		// Durable provider evidence lets the existing billing-metering job retry settlement.
		// Jev Gateway logs contain metadata only; ingestion excludes them because
		// this provider-response receipt is the canonical usage/cost row.
		const row: NewTediCallCost = {
			id: crypto.randomUUID(),
			orgId: context.organizationId!,
			tediId: context.tediId ?? null,
			gatewayLogId: `jev-execution:${admitted.executionId}`,
			gatewayId: attempt.identity.gatewayId ?? "direct:typesafe",
			snapshotAt: attempt.occurredAt,
			model: resolvedModel ?? attempt.identity.requestModel,
			provider: attempt.identity.provider,
			providerResource: null,
			providerBaseUrl: attempt.identity.providerOrigin,
			deployment: null,
			runId: context.runId ?? null,
			workItemId: context.workItemId ?? null,
			billingReservationId: admitted.billingReservationId ?? null,
			sessionType: sessionType,
			source: `provider-response:${source}`,
			inputTokens: usage.input_tokens,
			outputTokens: usage.output_tokens,
			totalTokens: usage.input_tokens + usage.output_tokens,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			estimatedCostUsd: priced.costUsd,
			executionId: admitted.executionId,
			callDurationMs: callDurationMs ?? null,
			rateVersionId: priced.rateVersionId,
			costBasis: priced.costUsd === null ? "unknown" : "governed_estimate",
			costReason: priced.reason,
			// Provider produced paid usage, even when its answer fails semantic validation.
			success: true,
			cached: false,
			sessionCount: 1,
			dataQuality: priced.costUsd === null ? "quarantined_no_pricing" : "ok",
		};
		// Retry the same immutable receipt, never the paid inference. The unique
		// execution-derived key makes a committed-but-response-lost insert safe.
		for (let retry = 0; retry < 3; retry++) {
			try {
				const inserted = await insertCallCosts(db, [row]);
				emitCallCostDataPoints(
					env.D1_REQUESTS,
					inserted.map(callCostAnalyticsEvent),
				);
				return;
			} catch {
				if (retry < 2)
					await new Promise((resolve) =>
						setTimeout(resolve, retry === 0 ? 100 : 250),
					);
			}
		}
		// A total D1 outage has no durable recovery guarantee here. Keep usage on
		// the published attempt and emit only reconciliation fields, never content.
		console.error(
			"[jev-judgment] paid usage not persisted; reconciliation required",
			{
				executionId: admitted.executionId,
				organizationId: context.organizationId,
				reservationId: admitted.billingReservationId ?? null,
				provider: attempt.identity.provider,
				requestModel: attempt.identity.requestModel,
				resolvedModel: resolvedModel ?? null,
				occurredAt: attempt.occurredAt,
				inputTokens: usage.input_tokens,
				outputTokens: usage.output_tokens,
				rateVersionId: admittedRate.id,
				costMicros: micros === null ? null : Number(micros),
			},
		);
		throw new JevUsagePersistenceError(admitted.executionId);
	}

	const callStartedAt = performance.now();
	let callDurationMs: number | undefined;
	try {
		const result = await callJev(client, {
			model,
			state,
			questions,
			signal,
			timeoutMs,
		});
		callDurationMs = Math.max(0, performance.now() - callStartedAt);
		const persistence = recordUsage(result.usage, result.model, callDurationMs);
		if (input.holdUsagePersistence)
			input.holdUsagePersistence(persistence.catch(() => undefined));
		else await persistence;
		return { kind: "done", result };
	} catch (error) {
		if (error instanceof JevUsagePersistenceError) throw error;
		if (error instanceof JevResponseError && error.usage) {
			callDurationMs ??= Math.max(0, performance.now() - callStartedAt);
			const persistence = recordUsage(error.usage, undefined, callDurationMs);
			if (input.holdUsagePersistence)
				input.holdUsagePersistence(persistence.catch(() => undefined));
			else await persistence;
		}
		const denial = billingPolicyDenialCode(error);
		// Nothing was sent on this source; the next one may still serve.
		if (denial && options.moveOnDenial && SOURCE_DENIALS.has(denial))
			return { kind: "next", code: denial };
		let reason = failureReason;
		if (error instanceof JevResponseError)
			reason = error.status
				? `provider_http_${error.status}`
				: "invalid_provider_response";
		else if (error instanceof JevRequestError) reason = `request_${error.code}`;
		else if (denial) reason = `billing_${denial}`;
		else if (
			error instanceof Error &&
			(error.message === "Jev request timed out" ||
				["AbortError", "TimeoutError"].includes(error.name))
		)
			reason = "aborted_or_timeout";
		const elapsedMs = Math.round(performance.now() - callStartedAt);
		if (error instanceof Error && error.message === "Jev request timed out")
			startCooldown(options.cooldown, Date.now());
		// The class name is safe to log; a message may carry provider or request text.
		const errorClass = error instanceof Error ? error.name : typeof error;
		console.warn(
			`[jev-judgment] judgment unavailable reason=${reason} source=${source} elapsedMs=${elapsedMs} timeoutMs=${timeoutMs} errorClass=${errorClass}`,
			{
				executionId: admitted?.executionId ?? null,
				payer: planned.kind === "api_key" ? "tenant" : "tedix",
				failure:
					error instanceof JevResponseError
						? "provider_response"
						: error instanceof JevRequestError
							? "pre_dispatch"
							: "dispatch_or_admission",
				status:
					error instanceof JevResponseError ? (error.status ?? null) : null,
			},
		);
		if (reason === "rate_missing_rate" && input.reportMissingRate)
			throw new JevMissingRateError();
		if (input.reportOffMenu && error instanceof JevOffMenuError) throw error;
		input.onUnavailable?.(
			error instanceof JevOffMenuError ? "off_menu" : reason,
		);
		return { kind: "done", result: null };
	}
}
