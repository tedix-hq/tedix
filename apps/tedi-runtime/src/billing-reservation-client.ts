import { modelInputModality } from "@tedix/api-contract/schemas/data-residency";
import {
	signRuntimeInferenceOrigin,
	type NativeInferenceRequestProjection,
} from "@tedix/auth/runtime-inference-origin";
import {
	applyProviderApiKey,
	assertProviderDispatchReady,
	type ProviderBeforeDispatch,
} from "@tedix/workers-ai/gateway-transport";
import {
	readPrivateInferenceOrigin,
	requestInferenceOriginGuard,
	admittedInferenceDispatchGuard,
} from "./runtime-inference-origin";
import {
	freezeProviderExecutionIdentity,
	gatewayProviderOfRef,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	AuthorizeRuntimeInferenceResponseSchema,
	CheckTurnCreditsResponseSchema,
	type RecordGatewayUsageInput,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	decodeAiGatewayAttribution,
	encodeAiGatewayAttribution,
} from "@tedix/api-contract/schemas/ai-gateway-attribution";
import type { AuthorizeRuntimeInferenceResponse } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	RuntimeEntitlementDenialCodeSchema,
	billingPolicyDenialDetail,
	runtimeInferenceDenialMessage,
	BillingSettlementModeSchema,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { AigMetadata } from "./llm";
import { markInferenceAuthorize } from "./runtime-latency-markers";

export interface BillingReservationEnv {
	SECRETS_MASTER_KEY?: string;
	API_SERVICE?: Fetcher;
	TEDIX_BILLING_SETTLEMENT_MODE?: string;
}

export class BillingAdmissionError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "BillingAdmissionError";
		this.code = code;
	}
}

export const BILLING_POLICY_DENIED_STOP_REASON = "billing_policy_denied";

type BillingPolicyDenialCode = Extract<
	AuthorizeRuntimeInferenceResponse,
	{ allowed: false }
>["code"];

export interface BillingPolicyDeniedWorkflowResult {
	text: string;
	stopReason: typeof BILLING_POLICY_DENIED_STOP_REASON;
	error: string;
	billingCode: BillingPolicyDenialCode;
}

const BILLING_POLICY_DENIAL_CODES = new Set<BillingPolicyDenialCode>(
	RuntimeEntitlementDenialCodeSchema.options,
);

const BILLING_POLICY_DENIED_MESSAGE = "Inference blocked by billing policy: ";

function errorMessage(error: unknown): string {
	try {
		if (error instanceof Error) return error.message;
		if (
			error &&
			typeof error === "object" &&
			typeof (error as { message?: unknown }).message === "string"
		) {
			return (error as { message: string }).message;
		}
		return String(error);
	} catch {
		return "Inference blocked by billing policy";
	}
}

/** The billing-policy denial code of a refused inference, or null. */
export function billingPolicyDenialCode(
	error: unknown,
): BillingPolicyDenialCode | null {
	if (
		error instanceof BillingAdmissionError &&
		BILLING_POLICY_DENIAL_CODES.has(error.code as BillingPolicyDenialCode)
	) {
		return error.code as BillingPolicyDenialCode;
	}
	const message = errorMessage(error);
	const marker = message.indexOf(BILLING_POLICY_DENIED_MESSAGE);
	if (marker === -1) return null;
	const candidate = message
		.slice(marker + BILLING_POLICY_DENIED_MESSAGE.length)
		.match(/^[a-z_]+/)?.[0];
	return candidate &&
		BILLING_POLICY_DENIAL_CODES.has(candidate as BillingPolicyDenialCode)
		? (candidate as BillingPolicyDenialCode)
		: null;
}

/**
 * Convert a policy denial into a successful native Workflow step result.
 *
 * Durable Object RPC does not promise to preserve custom Error prototypes, so
 * the classifier accepts both the local BillingAdmissionError and its stable
 * serialized message. Service/binding/response failures stay retryable.
 */
export function billingPolicyDeniedWorkflowResult(
	error: unknown,
): BillingPolicyDeniedWorkflowResult | null {
	const billingCode = billingPolicyDenialCode(error);
	if (!billingCode) return null;
	return {
		text:
			billingCode.startsWith("eu_") ||
			billingCode === "residency_policy_unavailable"
				? errorMessage(error)
						.replace(
							/^.*?Inference blocked by billing policy: [a-z_]+(?: — )?/,
							"",
						)
						.replace(
							/^(?:EU_PROVIDER_[A-Z_]+|RESIDENCY_POLICY_UNAVAILABLE): /,
							"",
						)
						.trim() || runtimeInferenceDenialMessage(billingCode)
				: `I couldn't complete that turn. ${[runtimeInferenceDenialMessage(billingCode), billingPolicyDenialDetail(errorMessage(error))].filter(Boolean).join(" ")} An organization owner can review Billing at /admin/billing.`,
		stopReason: BILLING_POLICY_DENIED_STOP_REASON,
		error: errorMessage(error),
		billingCode,
	};
}

export function isBillingPolicyDeniedWorkflowResult(
	result: unknown,
): result is BillingPolicyDeniedWorkflowResult {
	if (!result || typeof result !== "object") return false;
	const value = result as Record<string, unknown>;
	return (
		value.stopReason === BILLING_POLICY_DENIED_STOP_REASON &&
		typeof value.text === "string" &&
		value.text.trim().length > 0 &&
		typeof value.error === "string" &&
		typeof value.billingCode === "string" &&
		BILLING_POLICY_DENIAL_CODES.has(
			value.billingCode as BillingPolicyDenialCode,
		)
	);
}

function sourceFromMetadata(
	source: string | undefined,
): NativeInferenceRequestProjection["source"] {
	if (!source) return "system";
	if (source.startsWith("observer:")) return "observer";
	if (source.includes("compaction")) return "compaction";
	if (
		source.startsWith("cron:") ||
		source.includes("schedule") ||
		source.includes("automation")
	) {
		return "automation";
	}
	if (source.includes("evaluation")) return "evaluation";
	return "operator";
}

function parseBody(body: BodyInit | null | undefined): {
	inputTokens: number;
	outputTokens: number;
} {
	if (typeof body !== "string") {
		return { inputTokens: 1, outputTokens: 4_096 };
	}
	let outputTokens = 4_096;
	try {
		const parsed = JSON.parse(body) as Record<string, unknown> & {
			inferenceConfig?: { maxTokens?: unknown };
		};
		const requested =
			parsed.max_completion_tokens ??
			parsed.max_tokens ??
			parsed.max_output_tokens ??
			parsed.inferenceConfig?.maxTokens;
		if (
			typeof requested === "number" &&
			Number.isSafeInteger(requested) &&
			requested > 0
		) {
			outputTokens = Math.min(requested, 2_000_000);
		}
	} catch {
		// The byte estimate below is still a safe upper-bound input estimate.
	}
	return {
		inputTokens: Math.max(1, Math.ceil(body.length / 3)),
		outputTokens,
	};
}

function unwrapResponse(
	value: unknown,
): AuthorizeRuntimeInferenceResponse | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	const candidate =
		record.json && typeof record.json === "object" ? record.json : record;
	const parsed = AuthorizeRuntimeInferenceResponseSchema.safeParse(candidate);
	return parsed.success ? parsed.data : null;
}

export function applyAuthorizedInferenceAttribution(
	metadata: AigMetadata | undefined,
	decision: Extract<AuthorizeRuntimeInferenceResponse, { allowed: true }>,
): AigMetadata {
	const attribution = decodeAiGatewayAttribution(metadata?.attribution);
	return {
		...metadata,
		attribution: encodeAiGatewayAttribution({
			runId:
				attribution?.runId ??
				`system:${metadata?.tediId ?? "unknown"}:${metadata?.source ?? "inference"}`,
			workItemId:
				attribution?.workItemId ?? `system:${metadata?.source ?? "inference"}`,
			executionId: decision.executionId,
			...(decision.reservationId
				? { billingReservationId: decision.reservationId }
				: {}),
		}),
	};
}

/**
 * The run a reservation counts against for a per-run budget. An accepted
 * root's run is authoritative. Otherwise the turn's own run id is used, so a
 * monetary plan with a per-run budget, which refuses calls that have no run,
 * can still admit ordinary turns. The `system:` fallback is not a run: it
 * would add up every runless call of a tedi under one id, and the request
 * schema caps a run id at 300 characters.
 */
function billingRunId(
	origin: NonNullable<ReturnType<typeof readPrivateInferenceOrigin>>,
	correlationRunId: string | undefined,
): string | null {
	if (origin.kind === "accepted_native") return origin.root.accepted.runId;
	if (
		!correlationRunId ||
		correlationRunId.startsWith("system:") ||
		correlationRunId.length > 300
	)
		return null;
	return correlationRunId;
}

export interface AuthorizedInferenceRequest {
	readonly attribution: Readonly<AigMetadata>;
	readonly execution: Readonly<ProviderExecutionIdentity>;
	readonly receipt: Readonly<
		Omit<
			Extract<AuthorizeRuntimeInferenceResponse, { allowed: true }>,
			"providerApiKey" | "providerAwsCredentials" | "providerHeaders"
		>
	>;
	readonly beforeDispatch: ProviderBeforeDispatch;
	readonly applyProviderCredential: (headers: Headers) => void;
	/** The organization's own gateway key for this call; never recorded. */
	readonly gatewayApiKey: string | null;
	/** Extra request headers of that gateway; never recorded. */
	readonly gatewayHeaders: Readonly<Record<string, string>> | null;
	/** The organization's own AWS key for this Bedrock call; never recorded. */
	readonly awsCredentials: Readonly<{
		accessKeyId: string;
		secretAccessKey: string;
	}> | null;
	readonly restricted: boolean;
}

/**
 * Report the tokens of a call an organization's own Workers AI key paid, so
 * its cost row and monthly spend limit see them. The call already ran: a
 * failure surfaces to the caller, which logs it and keeps the reply.
 */
export async function recordProviderKeyUsage(
	env: BillingReservationEnv,
	input: {
		organizationId: string;
		executionId: string;
		inputTokens: number;
		outputTokens: number;
		cachedInputTokens?: number;
		callDurationMs?: number;
	},
): Promise<void> {
	if (!env.API_SERVICE)
		throw new BillingAdmissionError(
			"billing_service_unavailable",
			"Recording provider key usage requires the API_SERVICE billing binding",
		);
	await callRpc<{ recorded: boolean }>(
		"runtimeEntitlements/recordProviderKeyUsage",
		input,
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			// The report is idempotent per execution.
			retry: 1,
			retryStatusCodes: [500, 503],
			headers: { "X-Service-Binding": "true", "X-Tedix-Org-Id": "system" },
		},
	);
}

/**
 * Reserve the organization entitlement before a provider request and thread the
 * reservation id into the existing packed Gateway attribution field.
 */
export async function authorizeInferenceEntitlement(
	env: BillingReservationEnv,
	input: {
		metadata: AigMetadata | undefined;
		execution: ProviderExecutionIdentity;
		body: BodyInit | null | undefined;
		beforeDispatch: ProviderBeforeDispatch;
		signal?: AbortSignal | null;
	},
): Promise<AuthorizedInferenceRequest> {
	const requestGuard = requestInferenceOriginGuard(input.beforeDispatch);
	input.signal?.throwIfAborted();
	const origin = readPrivateInferenceOrigin(requestGuard)!;
	if (!env.SECRETS_MASTER_KEY)
		throw new Error("Inference origin signing secret unavailable");
	input = {
		...input,
		metadata: structuredClone(input.metadata),
		execution: freezeProviderExecutionIdentity(input.execution),
	};
	const organizationId = input.metadata?.orgId;
	if (!organizationId) {
		throw new BillingAdmissionError(
			"missing_billing_attribution",
			"Paid inference requires organization billing attribution",
		);
	}
	if (!env.API_SERVICE) {
		throw new BillingAdmissionError(
			"billing_service_unavailable",
			"Paid inference requires the API_SERVICE billing binding",
		);
	}
	const settlementMode = BillingSettlementModeSchema.safeParse(
		env.TEDIX_BILLING_SETTLEMENT_MODE,
	);
	if (!settlementMode.success) {
		throw new BillingAdmissionError(
			"billing_settlement_mode_missing",
			"Inference requires an explicit TEDIX_BILLING_SETTLEMENT_MODE",
		);
	}
	// This whole function sits on the critical path of every provider request,
	// awaited inside the fetch wrapper, and nothing else measures it: AI Gateway
	// starts its clock on arrival and the facet markers stop before it. Time the
	// body estimate and the RPC separately — they would need different fixes.
	const authorizeAt = Date.now();
	const attribution = decodeAiGatewayAttribution(input.metadata?.attribution);
	const estimate = parseBody(input.body);
	const parseMs = Date.now() - authorizeAt;
	const idempotencyKey = `inference:${crypto.randomUUID()}`;
	const request: NativeInferenceRequestProjection = {
		organizationId,
		settlementMode: settlementMode.data,
		tediId: input.metadata?.tediId ?? null,
		// Member caps apply only when a person started this turn.
		...(input.metadata?.actingUserId
			? { userId: input.metadata.actingUserId }
			: {}),
		source: sourceFromMetadata(input.metadata?.source),
		execution: input.execution,
		workItemId: attribution?.workItemId ?? null,
		estimatedInputTokens: estimate.inputTokens,
		estimatedOutputTokens: estimate.outputTokens,
		runId: billingRunId(origin, attribution?.runId),
		traceId: input.metadata?.sessionKeyHash ?? null,
		idempotencyKey,
		metadata: {
			source: input.metadata?.source ?? "system",
			residencyModality: modelInputModality(input.body),
			...(input.execution.provider === "aws-bedrock"
				? { resolveBedrockRoute: true }
				: {}),
			...(input.metadata?.embeddedAttribution
				? { embeddedAttribution: input.metadata.embeddedAttribution }
				: {}),
		},
	};
	const mark = (outcome: "authorized" | "denied" | "error", rpcMs: number) =>
		markInferenceAuthorize({
			runId: attribution?.runId ?? null,
			provider: input.execution.provider,
			model: input.execution.requestModel,
			source: input.metadata?.source ?? null,
			parseMs,
			rpcMs,
			totalMs: Date.now() - authorizeAt,
			estimatedInputTokens: estimate.inputTokens ?? null,
			outcome,
		});
	const originToken = await signRuntimeInferenceOrigin({
		secret: env.SECRETS_MASTER_KEY,
		request,
		origin,
	});
	assertProviderDispatchReady(requestGuard);
	input.signal?.throwIfAborted();
	const signedRequest = { ...request, originToken };
	const rpcAt = Date.now();
	let decision: AuthorizeRuntimeInferenceResponse;
	try {
		decision = await callRpc<AuthorizeRuntimeInferenceResponse>(
			"runtimeEntitlements/authorizeInference",
			signedRequest,
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				// Reuse the signed idempotency key if an admission reply is lost.
				retry: 1,
				retryStatusCodes: [500, 503],
				signal: input.signal ?? undefined,
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": "system",
				},
			},
		);
	} catch (error) {
		mark("error", Date.now() - rpcAt);
		// Pi retries a model error only when its text reads as transient, and it
		// never retries text containing "billing" (quota exhaustion). This RPC
		// failure is transient: a D1 blip once ended a delegated turn here.
		const detail = (error instanceof Error ? error.message : String(error))
			.replace(/billing/gi, "admission")
			.slice(0, 300);
		throw new BillingAdmissionError(
			"billing_service_error",
			`Inference admission service temporarily unavailable: ${detail}`,
		);
	}
	const rpcMs = Date.now() - rpcAt;
	const parsedDecision = unwrapResponse(decision);
	if (!parsedDecision) {
		mark("error", rpcMs);
		throw new BillingAdmissionError(
			"billing_response_invalid",
			"Billing admission returned an invalid response",
		);
	}
	decision = parsedDecision;
	if (!decision.allowed) {
		mark("denied", rpcMs);
		throw new BillingAdmissionError(
			decision.code,
			`Inference blocked by billing policy: ${decision.code}${decision.message ? ` — ${decision.message}` : ""}`,
		);
	}
	if (decision.settlementMode !== settlementMode.data)
		throw new BillingAdmissionError(
			"billing_response_invalid",
			"Billing admission changed the settlement mode",
		);
	if (Date.parse(decision.sendBefore) <= Date.now())
		throw new BillingAdmissionError(
			"execution_expired",
			"Execution admission expired before send",
		);
	mark("authorized", rpcMs);
	const beforeDispatch = admittedInferenceDispatchGuard(
		requestGuard,
		decision.sendBefore,
		input.signal,
	);
	assertProviderDispatchReady(beforeDispatch);
	const {
		providerApiKey,
		providerAwsCredentials,
		providerHeaders,
		...receipt
	} = decision;
	const execution = freezeProviderExecutionIdentity(
		decision.providerExecution ?? input.execution,
	);
	return Object.freeze({
		restricted: Boolean(providerApiKey),
		gatewayApiKey:
			providerApiKey &&
			decision.providerKeyId &&
			execution.provider === "tenant" &&
			gatewayProviderOfRef(execution.requestModel)
				? providerApiKey
				: null,
		gatewayHeaders: providerHeaders
			? Object.freeze({ ...providerHeaders })
			: null,
		awsCredentials: providerAwsCredentials
			? Object.freeze({ ...providerAwsCredentials })
			: null,
		applyProviderCredential: (headers: Headers) => {
			if (providerApiKey)
				applyProviderApiKey(headers, {
					provider: execution.provider,
					apiKey: providerApiKey,
					ownKey: Boolean(decision.providerKeyId),
				});
		},
		attribution: Object.freeze(
			applyAuthorizedInferenceAttribution(input.metadata, decision),
		),
		execution,
		receipt: Object.freeze(structuredClone(receipt)),
		beforeDispatch,
	});
}

/**
 * Record the usage of one call to the organization's own gateway, which
 * Tedix's AI Gateway never sees, so it counts against the gateway's spend
 * limit. A failed write is logged; it never fails the answered call.
 */
export async function recordGatewayUsage(
	env: BillingReservationEnv,
	input: RecordGatewayUsageInput,
): Promise<void> {
	if (!env.API_SERVICE) return;
	try {
		await callRpc("runtimeEntitlements/recordGatewayUsage", input, {
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			retry: 1,
			retryStatusCodes: [500, 503],
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "system",
			},
		});
	} catch (error) {
		console.error("[tedi-runtime] gateway usage not recorded", {
			executionId: input.executionId,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

/**
 * Whether a background turn of this tedi can still be paid, read before its
 * facet opens: `"allowed"`, the monthly-limit refusal it would meet, or null
 * when the check cannot answer. Callers fail open on null: the turn's own
 * paid calls are still admitted one by one.
 */
export async function readTurnCredits(
	env: Pick<BillingReservationEnv, "API_SERVICE">,
	input: { organizationId: string; tediId: string },
): Promise<"allowed" | BillingAdmissionError | null> {
	if (!env.API_SERVICE) return null;
	const reply = await callRpc<unknown>(
		"runtimeEntitlements/checkTurnCredits",
		input,
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: { "X-Service-Binding": "true", "X-Tedix-Org-Id": "system" },
		},
	).catch(() => null);
	const record = reply && typeof reply === "object" ? reply : null;
	const parsed = CheckTurnCreditsResponseSchema.safeParse(
		record && "json" in record ? record.json : record,
	);
	if (!parsed.success) return null;
	if (parsed.data.allowed) return "allowed";
	return new BillingAdmissionError(
		parsed.data.code,
		`${BILLING_POLICY_DENIED_MESSAGE}${parsed.data.code} — ${parsed.data.message}`,
	);
}
