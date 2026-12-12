import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import type { homeModelPrompt } from "./attachment-content";
import type { KernelExecutionAttempt } from "./gateway-attribution";
import type { KernelEnv, SelectedKernelModel } from "./llm";
import { SYSTEM_PROMPT } from "./route-prompt";

/**
 * Bounded, body-neutral token usage of the route-planner's model pass (two
 * passes summed when the Auto Router needs a separate answer pass). Mirrors
 * the `BodyExecutionResult.usage` slots (provider/model/in/out/cacheRead/
 * cacheWrite) so the turn body can thread it straight into the kernel
 * `bodyExecutionResult` instead of leaving every usage field null. All fields
 * are nullable: the Azure round only surfaces token counts when the provider
 * returns them, so an absent count normalizes to `null` (never a fabricated 0).
 */
export interface KernelRouteUsage {
	attempts: KernelExecutionAttempt[];
	attemptCount: number;
	executionId: string | null;
	pricingIdentity: ProviderExecutionIdentity | null;
	occurredAt: string | null;
	complete: boolean;
	provider: string | null;
	model: string | null;
	inputTokens: number | null;
	outputTokens: number | null;
	reasoningTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
}

/**
 * Default first-partial deadline before the second identical request starts.
 * Live 2026-10-12 (8 probes): at 3 s the hedge fired on half the turns and
 * won one in four, each fire one extra ~13k-token request. 5 s only catches
 * the real tail (the 15 s outliers), which is the cost/benefit we want.
 */
export const KERNEL_ROUTE_HEDGE_AFTER_MS_DEFAULT = 5_000;

/**
 * `KERNEL_ROUTE_HEDGE_AFTER_MS`: ms without a first partial before one
 * identical hedge request starts. Unset → the default; `0` disables; anything
 * unparsable keeps the default.
 */
export function resolveRouteHedgeAfterMs(
	env: Pick<KernelEnv, "KERNEL_ROUTE_HEDGE_AFTER_MS"> | null | undefined,
): number {
	const raw = env?.KERNEL_ROUTE_HEDGE_AFTER_MS?.trim();
	if (!raw) return KERNEL_ROUTE_HEDGE_AFTER_MS_DEFAULT;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0
		? Math.floor(parsed)
		: KERNEL_ROUTE_HEDGE_AFTER_MS_DEFAULT;
}

export interface KernelRouteTraceInput {
	provider: string;
	model: string;
	systemPrompt: string;
	userPrompt: string;
	requestShape: "prompt" | "messages";
	truncated: boolean;
	/** Non-text model parts are represented by type, never copied into R2. */
	mediaOmitted: boolean;
	messages: Array<{
		role: string;
		content:
			| string
			| Array<{
					type: string;
					text?: string;
					mediaType?: string;
					omitted?: true;
			  }>;
	}>;
}

export function azureTraceInput(
	model: SelectedKernelModel,
	request: ReturnType<typeof homeModelPrompt>,
): KernelRouteTraceInput {
	const messages =
		"prompt" in request
			? [{ role: "user", content: request.prompt }]
			: request.messages.map((message) => ({
					role: message.role,
					content:
						typeof message.content === "string"
							? message.content
							: message.content.map((part) =>
									part.type === "text"
										? { type: "text", text: part.text }
										: {
												type: part.type,
												...(part.type === "file"
													? { mediaType: part.mediaType }
													: {}),
												omitted: true as const,
											},
								),
				}));
	return {
		provider:
			typeof model.model === "string" ? "unknown" : model.model.provider,
		model: typeof model.model === "string" ? model.model : model.model.modelId,
		systemPrompt: SYSTEM_PROMPT,
		userPrompt:
			"prompt" in request
				? request.prompt
				: (() => {
						const latest = messages.at(-1)?.content;
						return typeof latest === "string"
							? latest
							: (latest?.find((part) => part.type === "text")?.text ?? "");
					})(),
		requestShape: "prompt" in request ? "prompt" : "messages",
		truncated: false,
		mediaOmitted: messages.some(
			(message) =>
				Array.isArray(message.content) &&
				message.content.some((part) => "omitted" in part),
		),
		messages,
	};
}

function numOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Map an AI SDK `generateObject` `usage` object onto the bounded
 * {@link KernelRouteUsage} shape. Tolerates the v6 detailed-token fields plus
 * the deprecated `cachedInputTokens` alias, mirroring the isolate's
 * `shapeStepTelemetry` mapping. Fully defensive: any missing field → `null`.
 */
export function shapeRouteUsage(
	usage: unknown,
	model: SelectedKernelModel,
): KernelRouteUsage {
	const u = (usage ?? {}) as {
		inputTokens?: unknown;
		outputTokens?: unknown;
		cachedInputTokens?: unknown;
		inputTokenDetails?: {
			cacheReadTokens?: unknown;
			cacheWriteTokens?: unknown;
		};
		outputTokenDetails?: { reasoningTokens?: unknown };
		reasoningTokens?: unknown;
	};
	const cacheRead =
		numOrNull(u.inputTokenDetails?.cacheReadTokens) ??
		numOrNull(u.cachedInputTokens);
	// `LanguageModel` is `string | LanguageModelV3`; the kernel always passes the
	// resolved model object (azure.chat(deployment)), which carries `modelId`.
	const actual = model.attempts.at(-1);
	const identity = actual?.identity ?? model.pricingIdentity;
	const modelId = identity?.requestModel ?? null;
	const provider = identity?.provider ?? null;
	return {
		attempts: model.attempts,
		pricingIdentity: identity,
		occurredAt: actual?.occurredAt ?? null,
		complete: model.attempts.length === 1,
		attemptCount: model.attempts.length,
		executionId: actual?.executionId ?? null,
		provider: typeof provider === "string" ? provider : null,
		model: typeof modelId === "string" ? modelId : null,
		inputTokens: numOrNull(u.inputTokens),
		outputTokens: numOrNull(u.outputTokens),
		reasoningTokens:
			numOrNull(u.outputTokenDetails?.reasoningTokens) ??
			numOrNull(u.reasoningTokens),
		cacheReadTokens: cacheRead ?? (u.inputTokens !== undefined ? 0 : null),
		cacheWriteTokens:
			numOrNull(u.inputTokenDetails?.cacheWriteTokens) ??
			(u.inputTokens !== undefined ? 0 : null),
	};
}
