import type { DbQueryClient } from "@tedix/db/query-client";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { runtimeInferenceDenialMessage } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	WORKERS_AI_KEY_ORIGIN,
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
} from "@tedix/api-contract/schemas/provider-execution";
import { getOrganizationResidencyPolicy } from "@tedix/db/queries/data-residency";
import { getTedixCreditsOff } from "@tedix/db/queries/runner-policy";
import { DataResidencyError } from "./data-residency";

type EgressCheck = (options?: { admitted?: boolean }) => Promise<void>;
const checks = new WeakMap<object, EgressCheck>();
const organizations = new WeakMap<object, string>();

/** The organization an env was bound to with `organizationModelEnv`. */
export function modelEnvOrganization(env: object): string | undefined {
	return organizations.get(env);
}

export async function requireUnrestrictedModelEgress(
	db: DbQueryClient,
	organizationId: string,
	operation: string,
	/**
	 * `admitted`: the call goes through provider admission next, which picks
	 * the payer (the organization's own key on Providers, or Tedix credits)
	 * and refuses a Tedix-paid call while Tedix credits are off.
	 */
	options: { admitted?: boolean } = {},
): Promise<void> {
	if (!organizationId.trim())
		throw new DataResidencyError(
			"RESIDENCY_POLICY_UNAVAILABLE",
			"Organization attribution is required before model processing. No model request was sent.",
		);
	let policy;
	try {
		policy = await getOrganizationResidencyPolicy(db, organizationId);
	} catch {
		throw new DataResidencyError(
			"RESIDENCY_POLICY_UNAVAILABLE",
			"Data residency could not be checked. No model request was sent.",
		);
	}
	if (policy && policy.mode !== "unrestricted")
		throw new DataResidencyError(
			"EU_PROVIDER_ROUTE_REQUIRED",
			`This organization requires EU model processing. ${operation} has no verified regional adapter yet and is blocked. An administrator must configure a supported EU provider route before using this feature.`,
		);
	if (options.admitted) return;
	// These calls run on Tedix's own model accounts; a failed read refuses too.
	if (await getTedixCreditsOff(db, organizationId).catch(() => true))
		throw new DataResidencyError(
			"TEDIX_CREDITS_OFF",
			`${operation} runs on Tedix's own model accounts. ${runtimeInferenceDenialMessage("tedix_credits_off")}`,
		);
}

function extractAiBindingTokenUsage(outcome: unknown): {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
} | null {
	if (!outcome || typeof outcome !== "object") return null;
	const envelope = outcome as { usage?: unknown; result?: unknown };
	const raw =
		envelope.usage && typeof envelope.usage === "object"
			? (envelope.usage as Record<string, unknown>)
			: envelope.result &&
				  typeof envelope.result === "object" &&
				  (envelope.result as { usage?: unknown }).usage &&
				  typeof (envelope.result as { usage?: unknown }).usage === "object"
				? ((envelope.result as { usage: Record<string, unknown> }).usage ??
					null)
				: null;
	if (!raw) return null;
	const input = raw.input_tokens ?? raw.prompt_tokens;
	const output = raw.output_tokens ?? raw.completion_tokens;
	if (
		typeof input !== "number" ||
		!Number.isSafeInteger(input) ||
		input < 0 ||
		typeof output !== "number" ||
		!Number.isSafeInteger(output) ||
		output < 0 ||
		(input === 0 && output === 0)
	) {
		return null;
	}
	const total =
		typeof raw.total_tokens === "number" &&
		Number.isSafeInteger(raw.total_tokens) &&
		raw.total_tokens >= input + output
			? raw.total_tokens
			: input + output;
	return { inputTokens: input, outputTokens: output, totalTokens: total };
}

/** Bind legacy model helpers to their actual organization without changing shared Worker env. */
export function organizationModelEnv<
	T extends CoreStoreEnv & {
		AI?: unknown;
		AI_GATEWAY_ACCOUNT_ID?: string;
		TEDIX_BILLING_SETTLEMENT_MODE?: string;
	},
>(
	env: T,
	db: DbQueryClient,
	organizationId: string,
	options: {
		onDispatch?: () => void;
		billWorkersAiSurface?: string | readonly string[];
		/**
		 * Every model call through this env takes its own hold (a Clef or Jev
		 * judgment, a ledger Gateway completion). A Workers AI binding call
		 * would run on Tedix's binding with no hold, so it is refused.
		 */
		admittedElsewhere?: true;
	} = {},
): T {
	const check: EgressCheck = (checkOptions) =>
		requireUnrestrictedModelEgress(
			env.CORE_STORE || "DB" in env ? coreQueryDb(env) : db,
			organizationId,
			"This auxiliary model feature",
			checkOptions,
		);
	const scoped = { ...env };
	checks.set(scoped, check);
	organizations.set(scoped, organizationId);
	const configured = options.billWorkersAiSurface;
	const binding = env.AI && typeof env.AI === "object" ? env.AI : undefined;
	const account = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const ownKeyOnly = configured !== undefined && (!binding || !account);
	const target = binding ?? (ownKeyOnly ? {} : undefined);
	if (target) {
		scoped.AI = new Proxy(target, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property === "run" && (ownKeyOnly || typeof value === "function"))
					return async (
						model: string,
						body: unknown,
						optionsForRun?: AiOptions & { surface?: string },
					) => {
						const { surface, ...bindingOptions } = optionsForRun ?? {};
						let request =
							surface === undefined ? optionsForRun : bindingOptions;
						if (options.admittedElsewhere)
							throw new Error(
								"This model feature admits its own calls; a Workers AI binding call was refused",
							);
						const requested = request?.gateway?.metadata?.surface ?? surface;
						const source =
							typeof configured === "string"
								? configured
								: configured?.find((surface) => surface === requested);
						const admit =
							configured !== undefined &&
							(ownKeyOnly || env.TEDIX_BILLING_SETTLEMENT_MODE === "managed");
						await check({ admitted: admit });
						request?.signal?.throwIfAborted();
						let admittedExecutionId: string | null = null;
						let admittedReservationId: string | null = null;
						if (admit) {
							const gateway = request?.gateway;
							if (!ownKeyOnly && !gateway?.id?.trim())
								throw new Error(
									"Workers AI credit admission requires a gateway and account",
								);
							if (!source || requested !== source)
								throw new Error(
									"Workers AI credit admission requires a configured surface",
								);
							const serialized = JSON.stringify(body);
							const {
								estimateKernelTokens,
								reserveKernelBilling,
								kernelRegionalExecution,
								applyKernelProviderCredential,
							} = await import("../rpc/routers/kernel/billing-reservation");
							const { kernelGatewayMetadata } =
								await import("../rpc/routers/kernel/gateway-attribution");
							const admitted = await reserveKernelBilling(env, {
								context: { organizationId, source },
								source: "system",
								execution: {
									provider: "workers-ai",
									requestModel: model,
									gatewayAccountId: ownKeyOnly
										? WORKERS_AI_ORGANIZATION_KEY_ACCOUNT
										: account!,
									gatewayId: ownKeyOnly ? null : gateway!.id,
									transportKind: "workers-ai-binding",
									apiKind: "workers-ai-chat",
									providerResource: null,
									providerOrigin: null,
									deployment: null,
								},
								body: serialized,
							});
							// Admission may move the call onto the organization's own
							// Cloudflare account (Settings > Providers); it then runs
							// there with that key, never on Tedix's binding.
							const routed = kernelRegionalExecution(admitted);
							if (routed) {
								if (
									routed.provider !== "workers-ai" ||
									routed.transportKind !== "direct-https" ||
									routed.providerOrigin !== WORKERS_AI_KEY_ORIGIN ||
									!routed.providerResource ||
									!admitted.executionId
								)
									throw new Error(
										"This Workers AI call has no regional provider route",
									);
								const headers = new Headers({
									"content-type": "application/json",
								});
								if (!applyKernelProviderCredential(admitted, headers))
									throw new Error(
										"Workers AI route was admitted without its credential",
									);
								return runOnOwnWorkersAiKey({
									account: routed.providerResource,
									model,
									headers,
									body: serialized,
									signal: request?.signal,
									onDispatch: options.onDispatch,
									db,
									env,
									organizationId,
									executionId: admitted.executionId,
									estimatedOutputTokens:
										estimateKernelTokens(serialized).output,
								});
							}
							if (ownKeyOnly)
								throw new Error("Workers AI has no admitted organization key");
							admittedExecutionId = admitted.executionId ?? null;
							admittedReservationId = admitted.billingReservationId ?? null;
							request = {
								...request,
								gateway: {
									...gateway!,
									metadata: kernelGatewayMetadata(admitted),
								},
							};
						} else if (
							request?.gateway &&
							request.gateway.metadata?.orgId === undefined
						) {
							request = {
								...request,
								gateway: {
									...request.gateway,
									metadata: {
										...request.gateway.metadata,
										orgId: organizationId,
									},
								},
							};
						}
						request?.signal?.throwIfAborted();
						const priorLogId = (target as { aiGatewayLogId?: unknown })
							.aiGatewayLogId;
						options.onDispatch?.();
						const outcome = await value.call(target, model, body, request);
						const currentLogId = (target as { aiGatewayLogId?: unknown })
							.aiGatewayLogId;
						const gatewayId = request?.gateway?.id?.trim();
						const usage =
							gatewayId &&
							typeof currentLogId === "string" &&
							currentLogId.trim().length > 0 &&
							currentLogId !== priorLogId
								? extractAiBindingTokenUsage(outcome)
								: null;
						const hasInsertClient =
							db &&
							typeof db === "object" &&
							("prepare" in db ||
								typeof (db as { insert?: unknown }).insert === "function");
						if (gatewayId && usage && hasInsertClient) {
							const surfaceLabel =
								typeof requested === "string" && requested.trim().length > 0
									? requested.trim().slice(0, 120)
									: (source ?? null);
							try {
								const { insertCallCosts } =
									await import("@tedix/db/queries/tedi-usage");
								await insertCallCosts(db, [
									{
										id: crypto.randomUUID(),
										orgId: organizationId,
										tediId: null,
										gatewayLogId: (currentLogId as string).trim(),
										gatewayId,
										snapshotAt: new Date().toISOString(),
										model,
										provider: "workers-ai",
										executionId: admittedExecutionId,
										billingReservationId: admittedReservationId,
										sessionType: "kernel",
										source: surfaceLabel
											? `ai-gateway-log:${surfaceLabel}`
											: "ai-gateway-log",
										inputTokens: usage.inputTokens,
										outputTokens: usage.outputTokens,
										totalTokens: usage.totalTokens,
										cacheReadTokens: 0,
										cacheWriteTokens: 0,
										estimatedCostUsd: null,
										costBasis: "unknown",
										costReason: "awaiting_gateway_cost",
										success: true,
										cached: false,
										sessionCount: 1,
										dataQuality: "quarantined_no_pricing",
									},
								]);
							} catch {
								// Telemetry receipt persistence must never fail the model call.
							}
						}
						return outcome;
					};
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}
	return scoped;
}

export async function assertModelEgressAllowed(
	env: object,
	options?: { admitted?: boolean },
): Promise<void> {
	await checks.get(env)?.(options);
}

/** Meter the direct call before sending because no gateway log can recover its usage. */
async function runOnOwnWorkersAiKey(input: {
	account: string;
	model: string;
	headers: Headers;
	body: string;
	signal?: AbortSignal;
	onDispatch?: () => void;
	db: DbQueryClient;
	env: Parameters<
		typeof import("./provider-key-usage").recordProviderKeyUsage
	>[0]["env"];
	organizationId: string;
	executionId: string;
	estimatedOutputTokens: number;
}): Promise<unknown> {
	const {
		account,
		model,
		headers,
		body,
		signal,
		db,
		env,
		organizationId,
		executionId,
	} = input;
	const { recordProviderKeyUsage, clearProviderKeyUsageEstimate } =
		await import("./provider-key-usage");
	const request = { organizationId, executionId };
	signal?.throwIfAborted();
	const now = new Date();
	const estimate = await recordProviderKeyUsage({
		db,
		env,
		now,
		request: {
			...request,
			inputTokens: new TextEncoder().encode(body).byteLength,
			outputTokens: input.estimatedOutputTokens,
		},
		phase: "estimate",
	});
	if (!estimate.recorded)
		throw new Error("Workers AI usage estimate could not be recorded");
	try {
		signal?.throwIfAborted();
		input.onDispatch?.();
	} catch (error) {
		await clearProviderKeyUsageEstimate(db, request);
		throw error;
	}
	const startedAt = Date.now();
	const response = await fetch(
		`${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`,
		{
			method: "POST",
			headers,
			body,
			signal,
			// A redirect would carry the token elsewhere.
			redirect: "manual",
		},
	);
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		// Cloudflare denied access before inference. Other failures may have used tokens.
		if (response.status === 401 || response.status === 403) {
			await clearProviderKeyUsageEstimate(db, request);
		}
		throw new Error(`Workers AI account HTTP ${response.status}`);
	}
	const payload = (await response.json()) as { result?: unknown };
	const tokens =
		extractAiBindingTokenUsage(payload.result) ??
		extractAiBindingTokenUsage(payload);
	if (tokens) {
		const actual = await recordProviderKeyUsage({
			db,
			env,
			now,
			request: {
				...request,
				inputTokens: tokens.inputTokens,
				outputTokens: tokens.outputTokens,
				callDurationMs: Date.now() - startedAt,
			},
			phase: "reconcile",
		}).catch(() => ({ recorded: false }));
		if (!actual.recorded) {
			console.error(
				"[workers-ai] Could not reconcile recorded usage estimate",
				request,
			);
			throw new Error("Workers AI usage could not be reconciled");
		}
	}
	return payload.result;
}
