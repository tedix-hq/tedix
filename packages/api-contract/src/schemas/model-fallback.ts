import * as z from "zod";
import {
	ModelPayerSchema,
	ModelRefSchema,
	type ModelPayer,
} from "./model-catalog";
import {
	isOwnComputerModelId,
	isOwnPlanModelId,
	OWN_PLAN_MODELS,
} from "./runner-chat-turn";
import platformDefault from "../assets/model-fallback.v1.json";

const modelRef = ModelRefSchema;
export const ModelFallbackPolicySchema = z
	.object({
		version: z.literal(1),
		maxTransitions: z.number().int().min(0).max(5),
		ladder: z.record(modelRef, z.array(modelRef).max(5)),
	})
	.strict()
	.superRefine((policy, ctx) => {
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const visit = (ref: string): boolean => {
			if (visiting.has(ref)) return false;
			if (visited.has(ref)) return true;
			visiting.add(ref);
			const next = policy.ladder[ref] ?? [];
			if (new Set(next).size !== next.length || !next.every(visit))
				return false;
			visiting.delete(ref);
			visited.add(ref);
			return true;
		};
		if (!Object.keys(policy.ladder).every(visit))
			ctx.addIssue({
				code: "custom",
				message: "Fallback ladder must be acyclic with unique edges",
				path: ["ladder"],
			});
	});
export type ModelFallbackPolicy = z.infer<typeof ModelFallbackPolicySchema>;
export const PLATFORM_MODEL_FALLBACK =
	ModelFallbackPolicySchema.parse(platformDefault);
export type ModelFallbackReason =
	| "credits_exhausted"
	| "quota_exhausted"
	| "provider_unavailable";
export const ModelFallbackStepSchema = z
	.object({
		from: modelRef,
		to: modelRef,
		reason: z.enum([
			"credits_exhausted",
			"quota_exhausted",
			"provider_unavailable",
		]),
		/** Who paid for the call that failed, and who pays for the next one. */
		fromPayer: ModelPayerSchema,
		toPayer: ModelPayerSchema,
		ordinal: z.number().int().min(1).max(5),
		policyVersion: z.literal(1),
	})
	.strict();
export type ModelFallbackStep = z.infer<typeof ModelFallbackStepSchema>;

/** Provider status is required: application budget/auth failures must never change the model. */
export function fallbackFailureReason(
	error: unknown,
): ModelFallbackReason | null {
	if (!error || typeof error !== "object") return null;
	const e = error as {
		statusCode?: unknown;
		status?: unknown;
		message?: unknown;
		responseBody?: unknown;
	};
	const status = e.statusCode ?? e.status;
	if (status === 402) return "credits_exhausted";
	if (typeof status === "number" && status >= 500 && status <= 599)
		return "provider_unavailable";
	if (
		status === 429 &&
		/insufficient_quota|quota[_\s-]*(?:exceeded|exhausted)|(?:out of|insufficient)\s+(?:usage\s+)?credits|usage limit reached/i.test(
			`${e.message ?? ""} ${e.responseBody ?? ""}`,
		)
	)
		return "quota_exhausted";
	return null;
}

/**
 * Whether a call may move from one payer to the other. Calls Tedix pays for
 * never move to an own key or gateway; an own provider moves to Tedix only
 * when the organization allowed it.
 */
export function fallbackPayerAllowed(
	from: ModelPayer,
	to: ModelPayer,
	tedixIncluded: boolean,
): boolean {
	return from === to || (from === "tenant" && tedixIncluded);
}

/** Why a call on the organization's own key or gateway failed. */
export type OwnProviderFailure =
	| "key_rejected"
	| "balance_exhausted"
	| "rate_limited"
	| "model_missing"
	| "unavailable";

const BALANCE_EXHAUSTED =
	/insufficient[_\s-]*(?:quota|credits|balance|funds)|credit balance is too low|credits are depleted|out of credits|billing[_\s-]*hard[_\s-]*limit|credit[_\s-]*balance[_\s-]*exhausted|spend[_\s-]*limit[_\s-]*(?:exceeded|reached)|usage[_\s-]*limit[_\s-]*exceeded|reached your api usage limits|\blimit: 0\b/i;
const KEY_REJECTED =
	/api[_\s-]*key (?:not valid|expired)|invalid[_\s-]*api[_\s-]*key/i;
const MODEL_MISSING =
	/model[_\s-]*not[_\s-]*found|no such model|unknown model|model[^.]{0,200}(?:does not exist|not found|not available|decommissioned|no longer)/i;
const NO_CONNECTION =
	/^(?:fetch failed|failed to fetch|cannot connect to api\b|network connection lost)/i;

/**
 * Read a provider's own reply, or the lack of one. Only `statusCode` counts:
 * Tedix's own errors carry `status`, and must never be blamed on the key.
 */
export function ownProviderFailure(error: unknown): OwnProviderFailure | null {
	if (!error || typeof error !== "object") return null;
	const { statusCode, message, responseBody, name } = error as {
		statusCode?: unknown;
		message?: unknown;
		responseBody?: unknown;
		name?: unknown;
	};
	if (typeof statusCode !== "number")
		return name === "ModelStreamDeadlineError" ||
			(typeof message === "string" && NO_CONNECTION.test(message))
			? "unavailable"
			: null;
	const text = `${message ?? ""} ${responseBody ?? ""}`;
	if (statusCode === 402) return "balance_exhausted";
	if ([400, 403, 429].includes(statusCode) && BALANCE_EXHAUSTED.test(text))
		return "balance_exhausted";
	if (statusCode === 401 || statusCode === 403) return "key_rejected";
	if (statusCode === 400 && KEY_REJECTED.test(text)) return "key_rejected";
	if ([400, 404, 410].includes(statusCode) && MODEL_MISSING.test(text))
		return "model_missing";
	if (statusCode === 429) return "rate_limited";
	return statusCode >= 500 || statusCode === 408 ? "unavailable" : null;
}

const PROVIDER_NAMES: Record<string, string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	google: "Google",
	"google-ai-studio": "Google",
	"aws-bedrock": "Amazon Bedrock",
	"azure-openai": "Azure OpenAI",
	"workers-ai": "Cloudflare Workers AI",
	cloudflare: "Cloudflare",
};

function ownProviderName(ref: string): string {
	const [provider = "", gateway] = ref.split("/");
	return provider === "gateway"
		? `your gateway "${gateway}"`
		: (PROVIDER_NAMES[provider] ?? provider);
}

/** The model as the provider names it: the ref without its provider or gateway. */
export function ownModelName(ref: string): string {
	const parts = ref.split("/");
	return parts.slice(parts[0] === "gateway" ? 2 : 1).join("/") || ref;
}

/**
 * Whether replies of a chat model run on the person's or organization's own
 * AI. The id alone tells it for a model on a person's computer and for one
 * that only an own key or gateway serves; for the rest the offer names it.
 */
export function runsOnOwnAi(
	id: string,
	offer?: { payer?: ModelPayer } | undefined,
): boolean {
	return (
		isOwnComputerModelId(id) ||
		/^(?:gateway|anthropic|openai|google)\//.test(id) ||
		offer?.payer === "tenant"
	);
}

/**
 * Whether a saved choice of the organization's own provider can no longer run
 * there. `ownRef` is the mark left on the choice when that provider went. Such
 * a choice stops; it never moves to Tedix credits by itself.
 */
export function ownModelChoiceGone(
	ref: string,
	ownRef: unknown,
	offer: { payer?: ModelPayer } | undefined,
): boolean {
	return (
		(ownRef === ref || ref.startsWith("gateway/")) && offer?.payer !== "tenant"
	);
}

/** Said when a chat's own model can no longer answer, before anything else may. */
export function ownModelGoneText(id: string): string {
	const name = isOwnPlanModelId(id)
		? `${OWN_PLAN_MODELS[id].agent} on your computer`
		: isOwnComputerModelId(id)
			? "The model on your computer"
			: ownModelName(id);
	return `${name} is not available. Choose another model for this chat.`;
}

/**
 * A reply that moved from the organization's own key or gateway to Tedix
 * credits, in what a person needs to see: which key, and why it moved.
 */
export const OwnKeyFallbackSchema = z.object({
	kind: z.enum(["key", "gateway"]),
	/** The key or gateway as Settings > Providers lists it, else its vendor. */
	name: z.string().min(1).max(200),
	reason: z.enum([
		"balance_exhausted",
		"no_answer",
		"spend_limit_reached",
		"unusable",
	]),
});
export type OwnKeyFallback = z.infer<typeof OwnKeyFallbackSchema>;

/** The `step.retry` operation of a move made before the call was sent. */
export const OWN_KEY_FALLBACK_OPERATION = "own_key_fallback";

/** The move to Tedix credits a `step.retry` event records; null for any other retry. */
export function ownKeyFallbackOfRetry(payload: unknown): OwnKeyFallback | null {
	if (!payload || typeof payload !== "object") return null;
	const { operation, ...rest } = payload as Record<string, unknown>;
	if (operation === OWN_KEY_FALLBACK_OPERATION)
		return OwnKeyFallbackSchema.safeParse(rest.ownKeyFallback).data ?? null;
	if (operation !== "model_fallback") return null;
	const step = ModelFallbackStepSchema.safeParse(rest).data;
	if (step?.fromPayer !== "tenant" || step.toPayer !== "tedix") return null;
	const [provider = "", gateway] = step.from.split("/");
	return {
		...(provider === "gateway" && gateway
			? { kind: "gateway", name: gateway }
			: { kind: "key", name: PROVIDER_NAMES[provider] ?? provider }),
		reason:
			step.reason === "provider_unavailable"
				? "no_answer"
				: "balance_exhausted",
	};
}

/** Which key failed and that Tedix credits took over, in one sentence. */
export function ownKeyFallbackText(fallback: OwnKeyFallback): string {
	const why = {
		balance_exhausted: "has no credit or quota left",
		no_answer: "did not answer",
		spend_limit_reached: "reached its monthly spend limit",
		unusable: "could not be used",
	}[fallback.reason];
	return `Your organization's own ${fallback.kind} (${fallback.name}) ${why}, so this reply moved to Tedix credits.`;
}

const OWN_PROVIDER_FAILED = "Your own provider failed: ";
const OWN_PROVIDER_FAILED_END = "Tedix did not switch to its own models.";

/**
 * A call on the organization's own key or gateway failed and nothing else may
 * answer. The message is what the person reads. It also identifies the failure
 * after an RPC or a stored run keeps only the text.
 */
export class OwnProviderFailedError extends Error {
	override readonly name = "OwnProviderFailedError";
	readonly failure: OwnProviderFailure;
	/** What happened, without the next step. */
	readonly summary: string;
	constructor(ref: string, failure: OwnProviderFailure, cause: unknown) {
		const provider = ownProviderName(ref);
		// The chat agent retries errors that say "rate limit" or "temporarily
		// unavailable" a few times itself; the other two must not say either.
		const [summary, nextStep] = {
			key_rejected: [
				`${provider} refused your organization's key.`,
				"Ask an organization owner to check or replace it in Settings > Providers, then send your message again.",
			],
			balance_exhausted: [
				`${provider} says your organization's account has no credit or quota left.`,
				"Ask an organization owner to add credit there, then send your message again.",
			],
			rate_limited: [
				`${provider} reached the rate limit on your organization's key.`,
				"Wait a minute, then send your message again. If it keeps happening, ask an organization owner to raise the limit with the provider.",
			],
			model_missing: [
				`${provider} does not offer the model "${ownModelName(ref)}" any more, or your key may not use it.`,
				"Choose another model, then send your message again. An organization owner can turn off the missing model in Settings > Providers.",
			],
			unavailable: [
				`${provider} did not answer. The service is temporarily unavailable or could not be reached.`,
				"Try again in a few minutes, or choose another model.",
			],
		}[failure] as [string, string];
		super(
			`${OWN_PROVIDER_FAILED}${summary} ${nextStep} Your message is saved. ${OWN_PROVIDER_FAILED_END}`,
			{ cause },
		);
		this.failure = failure;
		this.summary = summary[0]!.toUpperCase() + summary.slice(1);
	}
}

/** The own-provider failure behind an error, through the errors that wrap it. */
export function findOwnProviderFailedError(
	error: unknown,
): OwnProviderFailedError | null {
	let current = error;
	for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
		if (current instanceof OwnProviderFailedError) return current;
		current = current.cause;
	}
	return null;
}

/**
 * Whether an own-provider failure lasts until a person changes something: a
 * refused key, an empty account or a missing model. The next try fails too.
 */
export function ownProviderNeedsPerson(text: string): boolean {
	return (
		ownProviderFailedText(text) !== null &&
		/ refused your organization's key\.| has no credit or quota left\.| does not offer the model /.test(
			text,
		)
	);
}

/** The own-provider message inside a stored or relayed error text. */
export function ownProviderFailedText(text: string): string | null {
	const start = text.indexOf(OWN_PROVIDER_FAILED);
	const end = text.indexOf(OWN_PROVIDER_FAILED_END, start);
	return start < 0 || end < 0
		? null
		: text.slice(start, end + OWN_PROVIDER_FAILED_END.length);
}
