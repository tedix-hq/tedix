import type { DbQueryClient } from "@tedix/db/query-client";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { runtimeInferenceDenialMessage } from "@tedix/api-contract/schemas/runtime-entitlements";
import { getOrganizationResidencyPolicy } from "@tedix/db/queries/data-residency";
import { getTedixCreditsOff } from "@tedix/db/queries/runner-policy";
import { DataResidencyError } from "./data-residency";

const checks = new WeakMap<object, () => Promise<void>>();

export async function requireUnrestrictedModelEgress(
	db: DbQueryClient,
	organizationId: string,
	operation: string,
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
	} = {},
): T {
	const check = () =>
		requireUnrestrictedModelEgress(
			env.CORE_STORE || "DB" in env ? coreQueryDb(env) : db,
			organizationId,
			"This auxiliary model feature",
		);
	const scoped = { ...env };
	checks.set(scoped, check);
	if (env.AI && typeof env.AI === "object") {
		scoped.AI = new Proxy(env.AI, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property === "run" && typeof value === "function")
					return async (model: string, body: unknown, request?: AiOptions) => {
						await check();
						request?.signal?.throwIfAborted();
						const configured = options.billWorkersAiSurface;
						const requested = request?.gateway?.metadata?.surface;
						const source =
							typeof configured === "string"
								? configured
								: configured?.find((surface) => surface === requested);
						let admittedExecutionId: string | null = null;
						let admittedReservationId: string | null = null;
						if (
							source &&
							env.TEDIX_BILLING_SETTLEMENT_MODE === "managed" &&
							(!request?.gateway ||
								request.gateway.metadata?.surface === source)
						) {
							const gateway = request?.gateway;
							const gatewayAccountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
							if (!gateway?.id || !gatewayAccountId)
								throw new Error(
									"Workers AI credit admission requires a gateway and account",
								);
							const { reserveKernelBilling, kernelRegionalExecution } =
								await import("../rpc/routers/kernel/billing-reservation");
							const { kernelGatewayMetadata } =
								await import("../rpc/routers/kernel/gateway-attribution");
							const admitted = await reserveKernelBilling(env, {
								context: { organizationId, source },
								source: "system",
								execution: {
									provider: "workers-ai",
									requestModel: model,
									gatewayAccountId,
									gatewayId: gateway.id,
									transportKind: "workers-ai-binding",
									apiKind: "workers-ai-chat",
									providerResource: null,
									providerOrigin: null,
									deployment: null,
								},
								body: JSON.stringify(body),
							});
							if (kernelRegionalExecution(admitted))
								throw new Error(
									"This Workers AI call has no regional provider route",
								);
							admittedExecutionId = admitted.executionId ?? null;
							admittedReservationId = admitted.billingReservationId ?? null;
							request = {
								...request,
								gateway: {
									...gateway,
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

export async function assertModelEgressAllowed(env: object): Promise<void> {
	await checks.get(env)?.();
}
