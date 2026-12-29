import { modelInputModality } from "@tedix/api-contract/schemas/data-residency";
import {
	outputTokensCanBeCapped,
	requestedOutputTokens,
} from "@tedix/api-contract/utils/output-token-limit";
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
import { BillingSettlementModeSchema } from "@tedix/api-contract/schemas/billing-settlement-mode";
import {
	AuthorizeRuntimeInferenceResponseSchema,
	type AuthorizeRuntimeInferenceResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	decodeAiGatewayAttribution,
	encodeAiGatewayAttribution,
} from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { BillingAdmissionError } from "./billing-policy-denial";
import type { AigMetadata } from "./llm";
import { markInferenceAuthorize } from "./runtime-latency-markers";

export interface BillingReservationEnv {
	SECRETS_MASTER_KEY?: string;
	API_SERVICE?: Fetcher;
	TEDIX_BILLING_SETTLEMENT_MODE?: string;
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
		const requested = requestedOutputTokens(JSON.parse(body));
		if (requested !== null) outputTokens = Math.min(requested, 2_000_000);
	} catch {
		// The byte estimate below is still a safe upper-bound input estimate.
	}
	return {
		// Bytes, not characters: one Chinese character is about one token.
		inputTokens: Math.max(
			1,
			Math.ceil(new TextEncoder().encode(body).byteLength / 3),
		),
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
		/**
		 * The caller lowers its output limit to `receipt.maxOutputTokens`. Then a
		 * person's call can run on the organization's last credits.
		 */
		capsOutput?: boolean;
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
			...(input.metadata?.requireOwn ? { requireOwn: true } : {}),
			...(input.execution.provider === "aws-bedrock"
				? { resolveBedrockRoute: true }
				: {}),
			...(input.capsOutput &&
			typeof input.body === "string" &&
			outputTokensCanBeCapped(input.body)
				? { capsOutputTokens: true }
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
