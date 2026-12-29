/**
 * Credit admission for workspace chat model calls.
 *
 * Every provider call reserves credits through apps/api before it is sent,
 * on the same path the kernel and the tedi runtime use. The call's AI Gateway
 * log names the reservation and execution, so settlement replaces the hold
 * with the actual cost. When a reply ends, its own usage frees the unused part
 * of the hold at once. A call that never reached the provider, or that the
 * provider refused, releases its hold at once.
 */
import {
	type OwnKeyFallback,
	OwnProviderFailedError,
	ownProviderFailure,
} from "@tedix/api-contract/schemas/model-fallback";
import { modelInputModality } from "@tedix/api-contract/schemas/data-residency";
import { capOutputTokens } from "@tedix/api-contract/utils/output-token-limit";
import { encodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	workersAiKeyChatUrl,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	type AuthorizeRuntimeInferenceResponse,
	AuthorizeRuntimeInferenceResponseSchema,
	type CreditShortfall,
	type AuthorizeWorkspaceInferenceInput,
	type RecordGatewayUsageInput,
	type RecordProviderKeyUsageInput,
	type ReleaseInferenceReservationInput,
	type ReportEndedCallInput,
	type RuntimeEntitlementDenialCode,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	applyAiGatewayCustomCost,
	applyProviderApiKey,
	regionalAzureGatewayUrl,
} from "@tedix/workers-ai/gateway-transport";
import {
	fetchDirectAzure,
	isDirectAzure,
} from "@tedix/workers-ai/azure-direct";
import { reportEndedCallUsage } from "@tedix/workers-ai/ended-call-usage";
import { applyGatewayKey } from "@tedix/workers-ai/customer-gateway";
import { gatewayProviderOfRef } from "@tedix/api-contract/schemas/provider-execution";

export interface InferenceAdmissionPort {
	authorize(
		input: AuthorizeWorkspaceInferenceInput,
	): Promise<AuthorizeRuntimeInferenceResponse>;
	release(input: ReleaseInferenceReservationInput): Promise<void>;
	/** Usage of a call to the organization's own gateway, for its spend limit. */
	recordGatewayUsage(input: RecordGatewayUsageInput): Promise<void>;
	/** Reports the usage of a call an organization's own Workers AI key paid. */
	recordProviderKeyUsage?(input: RecordProviderKeyUsageInput): Promise<void>;
	/** Frees the credits an ended call held but did not use. */
	reportEndedCall?(input: ReportEndedCallInput): Promise<void>;
}

/** Who a workspace chat model call is for; the gateway caps metadata at five entries. */
export interface WorkspaceModelCall {
	organizationId: string;
	workspaceId: string;
	turnId: string;
	/** The guest tedi the turn runs as; its tedi cap applies. */
	tediId?: string | null;
	/** Sign-in subject of the member who sent the turn; their member cap applies. */
	userId?: string | null;
	requireOwn?: boolean;
	/** Called before a call that moved from an own key to Tedix credits is sent. */
	onOwnKeyFallback?(fallback: OwnKeyFallback): void;
	/**
	 * Called after each call on the organization's own key or gateway: with what
	 * went wrong, in words for the person, or null when it answered.
	 */
	onOwnProviderAnswer?(failed: OwnProviderFailedError | null): void;
	/** Called when a call was allowed, before it is sent. */
	onAdmitted?(): void;
}

/** Gateway work id for workspace chat calls, which belong to no Work Item. */
export const WORKSPACE_CHAT_WORK_ID = "system:workspace_chat";

/** A refused admission: the message is what the person reads in the chat. */
export class InferenceRefusedError extends Error {
	readonly code: RuntimeEntitlementDenialCode;

	constructor(code: RuntimeEntitlementDenialCode, detail?: string) {
		super(runtimeInferenceDenialMessage(code, detail));
		this.name = "InferenceRefusedError";
		this.code = code;
	}
}

/** The RPC methods apps/api's `WorkspaceConnectionsEntrypoint` offers this object. */
interface WorkspaceApiEntrypoint {
	authorizeWorkspaceInference(
		input: AuthorizeWorkspaceInferenceInput,
	): Promise<unknown>;
	releaseInferenceReservation(
		input: ReleaseInferenceReservationInput,
	): Promise<unknown>;
	recordGatewayUsage(input: RecordGatewayUsageInput): Promise<unknown>;
	recordProviderKeyUsage(input: RecordProviderKeyUsageInput): Promise<unknown>;
	reportEndedCall(input: ReportEndedCallInput): Promise<unknown>;
}

/** Admission over the API service binding's workspace entrypoint. */
export function apiInferenceAdmission(
	api: unknown,
	ctx: Pick<DurableObjectState, "waitUntil">,
): InferenceAdmissionPort {
	const rpc = api as WorkspaceApiEntrypoint;
	return {
		async authorize(input) {
			return AuthorizeRuntimeInferenceResponseSchema.parse(
				await rpc.authorizeWorkspaceInference(input),
			);
		},
		async release(input) {
			await rpc.releaseInferenceReservation(input);
		},
		async recordGatewayUsage(input) {
			const write = rpc.recordGatewayUsage(input);
			// The provider SDK can return before its reader's cancel completes.
			ctx.waitUntil(write.catch(() => undefined));
			await write;
		},
		async recordProviderKeyUsage(input) {
			await rpc.recordProviderKeyUsage(input);
		},
		async reportEndedCall(input) {
			const report = rpc.reportEndedCall(input);
			ctx.waitUntil(report.catch(() => undefined));
			await report;
		},
	};
}

function estimatedInputTokens(body: string, imageCount: number): number {
	// Base64 length does not reflect the number of visual tokens.
	const text = imageCount
		? body.replace(
				/("image_url"\s*:\s*"data:image\/[a-z]+;base64,)[A-Za-z0-9+/=]+/g,
				"$1",
			)
		: body;
	return Math.min(
		10_000_000,
		Math.max(
			1,
			// Bytes, not characters: one Chinese character is about one token.
			Math.ceil(new TextEncoder().encode(text).byteLength / 3) +
				imageCount * 4_096,
		),
	);
}

/**
 * The request a new chat would send for the same prompt: the instructions and
 * tools, and what follows the person's last message. Null when the body holds
 * no earlier messages.
 */
function withoutEarlierMessages(body: string): string | null {
	const parsed = JSON.parse(body) as Record<string, unknown>;
	const field = ["messages", "input"].find((key) => Array.isArray(parsed[key]));
	if (!field) return null;
	const messages = parsed[field] as Array<{ role?: string }>;
	const prompt = messages.findLastIndex(({ role }) => role === "user");
	const kept = messages.filter(
		({ role }, index) =>
			index >= prompt || role === "system" || role === "developer",
	);
	return kept.length < messages.length
		? JSON.stringify({ ...parsed, [field]: kept })
		: null;
}

/**
 * Whether only the conversation's length keeps a reply from starting: the
 * credits left would cover the same prompt in a new chat.
 */
function newChatWouldFit(
	body: string,
	imageCount: number,
	{ leftCredits, neededCredits, outputCredits }: CreditShortfall,
): boolean {
	const fresh = withoutEarlierMessages(body);
	if (fresh === null) return false;
	const share =
		estimatedInputTokens(fresh, imageCount) /
		estimatedInputTokens(body, imageCount);
	return (
		Math.ceil(outputCredits + (neededCredits - outputCredits) * share) <=
		leftCredits
	);
}

const LONG_CONVERSATION =
	"This conversation is long, and a longer conversation needs more credits for each reply. Start a new chat to continue with the credits left.";

/** Gateway metadata naming the admitted execution, so its log settles the hold. */
export function admittedGatewayMetadata(
	call: WorkspaceModelCall,
	decision: Extract<AuthorizeRuntimeInferenceResponse, { allowed: true }>,
): string {
	return JSON.stringify({
		surface: "workspace_object",
		workspaceId: call.workspaceId,
		orgId: call.organizationId,
		...(call.tediId ? { tediId: call.tediId } : {}),
		attribution: encodeAiGatewayAttribution({
			runId: call.turnId,
			workItemId: WORKSPACE_CHAT_WORK_ID,
			executionId: decision.executionId,
			...(decision.reservationId
				? { billingReservationId: decision.reservationId }
				: {}),
		}),
	});
}

interface ChatCompletionBody {
	id?: string;
	model?: string;
	choices?: Array<{
		message?: {
			content?: string | null;
			reasoning_content?: string | null;
			tool_calls?: Array<{
				id?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
		finish_reason?: string | null;
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		prompt_tokens_details?: { cached_tokens?: number };
	};
}

/**
 * Send one call on the organization's own Workers AI key. It goes straight to
 * the organization's Cloudflare account (never through Tedix's gateway), so
 * only that token leaves, the reply is read whole and its usage is reported
 * to be priced. The stream the chat expects is rebuilt from the reply.
 */
async function ownKeyWorkersAiResponse(input: {
	admission: InferenceAdmissionPort;
	organizationId: string;
	executionId: string;
	execution: ProviderExecutionIdentity;
	apiKey: string;
	body: string;
	signal: AbortSignal;
	release: (
		reason: ReleaseInferenceReservationInput["reason"],
	) => Promise<void>;
}): Promise<Response> {
	const payload = JSON.parse(input.body) as Record<string, unknown>;
	payload.stream = false;
	delete payload.stream_options;
	const startedAt = Date.now();
	const response = await fetch(workersAiKeyChatUrl(input.execution), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${input.apiKey}`,
		},
		body: JSON.stringify(payload),
		signal: input.signal,
		redirect: "manual",
	});
	if (!response.ok) {
		await input.release("provider_request_failed");
		return response;
	}
	let data: ChatCompletionBody;
	try {
		data = (await response.json()) as ChatCompletionBody;
	} catch (error) {
		// The provider answered, so the request was sent.
		if (!input.signal.aborted) await input.release("provider_request_failed");
		throw error;
	}
	const choice = data.choices?.[0];
	const toolCalls = (choice?.message?.tool_calls ?? []).map((tool, index) => ({
		index,
		id: tool.id ?? `call_${crypto.randomUUID().replaceAll("-", "")}`,
		type: "function",
		function: {
			name: tool.function?.name ?? "",
			arguments: tool.function?.arguments ?? "{}",
		},
	}));
	const promptTokens = data.usage?.prompt_tokens ?? 0;
	const completionTokens = data.usage?.completion_tokens ?? 0;
	await input.admission
		.recordProviderKeyUsage?.({
			organizationId: input.organizationId,
			executionId: input.executionId,
			inputTokens: promptTokens,
			outputTokens: completionTokens,
			...(data.usage?.prompt_tokens_details?.cached_tokens !== undefined
				? { cachedInputTokens: data.usage.prompt_tokens_details.cached_tokens }
				: {}),
			callDurationMs: Date.now() - startedAt,
		})
		.catch((error) => {
			// The reply stands; the missing cost row is the only loss.
			console.error("[workspace-chat] own-key usage not recorded", {
				executionId: input.executionId,
				message: error instanceof Error ? error.message : String(error),
			});
		});
	const chunk = {
		id: data.id ?? crypto.randomUUID(),
		model: data.model ?? input.execution.requestModel,
		choices: [
			{
				index: 0,
				delta: {
					role: "assistant",
					content: choice?.message?.content ?? "",
					reasoning_content: choice?.message?.reasoning_content,
					...(toolCalls.length ? { tool_calls: toolCalls } : {}),
				},
				finish_reason: toolCalls.length
					? "tool_calls"
					: (choice?.finish_reason ?? "stop"),
			},
		],
		usage: {
			prompt_tokens: promptTokens,
			completion_tokens: completionTokens,
			total_tokens: promptTokens + completionTokens,
		},
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

/** What admission handed the sender for one call. */
export interface AdmittedCall {
	executionId: string;
	/** The organization's own AWS key and the execution in its account and region. */
	aws?: {
		credentials: { accessKeyId: string; secretAccessKey: string };
		execution: ProviderExecutionIdentity;
	};
}

/**
 * Reserve, send and settle one provider request. The refusal stays with the
 * caller (`onRefused`) because the provider SDK replaces a thrown fetch error
 * with its own connection message.
 */
export async function admittedProviderFetch(input: {
	admission: InferenceAdmissionPort;
	call: WorkspaceModelCall;
	execution: ProviderExecutionIdentity;
	request: Request;
	maxOutputTokens: number;
	imageCount?: number;
	classifyResidencyModality?: boolean;
	send: (request: Request, admitted: AdmittedCall) => Promise<Response>;
	onRefused: (error: InferenceRefusedError) => void;
}): Promise<Response> {
	let body = await input.request.clone().text();
	const modality = input.classifyResidencyModality
		? modelInputModality(body)
		: undefined;
	const decision = await input.admission.authorize({
		organizationId: input.call.organizationId,
		workspaceId: input.call.workspaceId,
		turnId: input.call.turnId,
		tediId: input.call.tediId ?? null,
		userId: input.call.userId ?? null,
		execution: input.execution,
		...(input.call.requireOwn ? { requireOwn: true } : {}),
		residencyModality: input.imageCount
			? "image"
			: modality === "unknown"
				? undefined
				: modality,
		estimatedInputTokens: estimatedInputTokens(body, input.imageCount ?? 0),
		estimatedOutputTokens: Math.min(
			2_000_000,
			Math.max(1, input.maxOutputTokens),
		),
		idempotencyKey: `workspace-inference:${crypto.randomUUID()}`,
	});
	if (!decision.allowed) {
		const tooLong =
			decision.shortfall &&
			newChatWouldFit(body, input.imageCount ?? 0, decision.shortfall);
		const refused = new InferenceRefusedError(
			decision.code,
			tooLong
				? [LONG_CONVERSATION, decision.message].filter(Boolean).join(" ")
				: decision.message,
		);
		input.onRefused(refused);
		throw refused;
	}
	input.call.onAdmitted?.();
	// The provider SDK turns an answer into its own error text, so read why the
	// organization's own provider failed here, where its answer is still whole.
	const ref =
		decision.providerExecution?.requestModel ?? input.execution.requestModel;
	const provider = (decision.providerExecution ?? input.execution).provider;
	const ownRef = !decision.providerKeyId
		? null
		: provider === "tenant" || ref.startsWith(`${provider}/`)
			? ref
			: `${provider}/${ref}`;
	const ownFailed = (cause: unknown) => {
		const failure = ownRef && ownProviderFailure(cause);
		input.call.onOwnProviderAnswer?.(
			failure ? new OwnProviderFailedError(ownRef, failure, cause) : null,
		);
	};
	const ownAnswer = async (sent: Promise<Response>): Promise<Response> => {
		let response: Response;
		try {
			response = await sent;
		} catch (error) {
			if (!input.request.signal.aborted) ownFailed(error);
			throw error;
		}
		if (!ownRef || response.ok) {
			ownFailed(null);
			return response;
		}
		const responseBody = await response.text().catch(() => "");
		ownFailed({ statusCode: response.status, responseBody });
		return new Response(responseBody, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
	let released = false;
	const release = (reason: ReleaseInferenceReservationInput["reason"]) => {
		if (released || !decision.reservationId) return Promise.resolve();
		released = true;
		return input.admission
			.release({
				organizationId: input.call.organizationId,
				reservationId: decision.reservationId,
				reason,
			})
			.catch(() => {
				// Unreleased holds expire on their own; the reply still stands.
			});
	};
	if (Date.parse(decision.sendBefore) <= Date.now()) {
		await release("provider_request_not_sent");
		throw new Error("Model call admission expired before it was sent");
	}
	if (decision.maxOutputTokens !== undefined) {
		// Fewer credits are left than this call could cost.
		try {
			body = capOutputTokens(body, decision.maxOutputTokens);
		} catch (error) {
			await release("provider_request_not_sent");
			throw error;
		}
	}

	if (
		decision.providerKeyId &&
		decision.providerApiKey &&
		decision.providerExecution?.provider === "workers-ai" &&
		decision.providerExecution.transportKind === "direct-https"
	) {
		try {
			return await ownAnswer(
				ownKeyWorkersAiResponse({
					admission: input.admission,
					organizationId: input.call.organizationId,
					executionId: decision.executionId,
					execution: decision.providerExecution,
					apiKey: decision.providerApiKey,
					body,
					signal: input.request.signal,
					release,
				}),
			);
		} catch (error) {
			if (!input.request.signal.aborted)
				await release("provider_request_not_sent");
			throw error;
		}
	}

	if (isDirectAzure(decision.providerExecution ?? input.execution)) {
		return ownAnswer(
			fetchDirectAzure({
				execution: decision.providerExecution ?? input.execution,
				apiKey: decision.providerKeyId
					? (decision.providerApiKey ?? null)
					: null,
				body,
				signal: input.request.signal,
				usage: {
					organizationId: input.call.organizationId,
					executionId: decision.executionId,
				},
				recordUsage: async (usage) =>
					input.admission.recordProviderKeyUsage?.(usage),
			}),
		);
	}

	// Amazon Bedrock chat runs only on the organization's own AWS key.
	if (
		input.execution.provider === "aws-bedrock" &&
		!decision.providerAwsCredentials
	) {
		await release("provider_request_not_sent");
		const refused = new InferenceRefusedError(
			"provider_key_unavailable",
			"Amazon Bedrock models run in chat only on your organization's own Amazon Bedrock key. An organization owner can add one on Settings > Providers.",
		);
		input.onRefused(refused);
		throw refused;
	}

	const headers = new Headers(input.request.headers);
	// A call to the organization's own gateway uses its own key and prices.
	const gateway =
		input.execution.provider === "tenant" &&
		gatewayProviderOfRef(input.execution.requestModel) !== null;
	if (
		input.execution.transportKind !== "loopback" &&
		input.execution.transportKind !== "direct-https"
	) {
		headers.set(
			"cf-aig-metadata",
			admittedGatewayMetadata(input.call, decision),
		);
		applyAiGatewayCustomCost(headers, decision.providerRate);
	}
	let url = input.request.url;
	const vendorKey =
		input.execution.provider === "anthropic" ||
		input.execution.provider === "openai" ||
		input.execution.provider === "google-ai-studio";
	if (
		(gateway && !decision.providerKeyId) ||
		(vendorKey &&
			(!decision.providerKeyId ||
				!decision.providerApiKey ||
				decision.providerExecution?.provider !== input.execution.provider ||
				decision.providerExecution.requestModel !==
					input.execution.requestModel ||
				decision.providerExecution.transportKind !==
					input.execution.transportKind))
	) {
		await release("provider_request_not_sent");
		throw new Error(
			gateway
				? "Gateway calls need the organization's own key"
				: `${input.execution.provider} calls need the organization's own key`,
		);
	}
	if (gateway && decision.providerApiKey) {
		applyGatewayKey(
			headers,
			url,
			decision.providerApiKey,
			decision.providerHeaders,
		);
		if (new URL(url).hostname === "gateway.ai.cloudflare.com")
			headers.set(
				"cf-aig-metadata",
				JSON.stringify({ executionId: decision.executionId }),
			);
	} else if (decision.providerApiKey && decision.providerExecution) {
		// A regional pool or the organization's own key (Settings > Providers)
		// sends on the organization's resource with its key.
		url = regionalAzureGatewayUrl(url, decision.providerExecution);
		applyProviderApiKey(headers, {
			provider: decision.providerExecution.provider,
			apiKey: decision.providerApiKey,
			ownKey: Boolean(decision.providerKeyId),
		});
	}
	if (decision.ownKeyFallback)
		input.call.onOwnKeyFallback?.(decision.ownKeyFallback);
	let response: Response;
	try {
		response = await ownAnswer(
			input.send(
				new Request(url, {
					method: input.request.method,
					headers,
					body,
					signal: input.request.signal,
					redirect: decision.providerApiKey ? "manual" : "follow",
				}),
				{
					executionId: decision.executionId,
					...(decision.providerAwsCredentials && decision.providerExecution
						? {
								aws: {
									credentials: decision.providerAwsCredentials,
									execution: decision.providerExecution,
								},
							}
						: {}),
				},
			),
		);
	} catch (error) {
		// A stopped turn may already have reached the provider; settle it then.
		if (!input.request.signal.aborted)
			await release("provider_request_not_sent");
		throw error;
	}
	if (!response.ok) await release("provider_request_failed");
	const { admission } = input;
	if (!decision.reservationId || !admission.reportEndedCall) return response;
	return reportEndedCallUsage(
		response,
		{
			organizationId: input.call.organizationId,
			executionId: decision.executionId,
		},
		(usage) => admission.reportEndedCall!(usage),
	);
}
