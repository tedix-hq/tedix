/**
 * Distill a person's replies in one learning-feed scope into durable rules.
 *
 * Quotes of past replies rarely change how a later session behaves; a rule
 * the person keeps restating does. The model sees the scope's replies
 * numbered newest first and must cite, for every rule, the replies that state
 * it. A rule survives only when its cited replies come from at least two
 * sessions, or one cited reply states it as standing ("always", "never",
 * "from now on"), and the cited replies share its words. One-off task
 * instructions, meta/test prompts, names and money never become rules. When
 * replies conflict the newest wins. A failure returns null and the miner
 * keeps the quoted lesson.
 */

import {
	GPT_OSS_120B_MODEL,
	LLAMA_3_3_70B_INSTRUCT_FP8_FAST_MODEL,
	WORKERS_AI_QWEN3_MODEL_PREFIX,
} from "@tedix/api-contract/constants/model-ids";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import {
	acceptedRules,
	type DistilledRule,
	type DistillInput,
	distillPrompt,
	type DistillReply,
	distillReplies,
	MAX_REPLIES,
	mergeRules,
	parseCitedRules,
	responseText,
	sameRule,
} from "./lesson-distiller-prompt";
import { modelEnvOrganization } from "./unrouted-model-egress";

export {
	type CitedRule,
	type DistilledRule,
	type DistillInput,
	type DistillReply,
	META_REPLY,
	MONEY,
	parseCitedRules,
	responseText,
	STANDING,
	supportedRules,
	words,
} from "./lesson-distiller-prompt";

/** Follows long instructions and cites well; 128k context. */
export const MAP_REDUCE_MODEL = GPT_OSS_120B_MODEL;
const DISTILL_TIMEOUT_MS = 25_000;

/**
 * Learning model calls go through provider admission
 * (`organizationModelEnv`'s `billWorkersAiSurface`), so the organization's own
 * Workers AI key on Providers runs them, Tedix credits pay otherwise, and a
 * refusal leaves the deterministic result.
 */
export const LEARNING_MODEL_SURFACES = [
	"learning-feed-distill",
	"learning-feed-routing",
	"learning-feed-map",
	"learning-feed-reduce",
] as const;

export type LessonDistiller = (
	input: DistillInput,
) => Promise<DistilledRule[] | null>;

/**
 * Bumped when the prompt or filter changes, so lessons distilled by an
 * earlier version are rewritten once.
 */
export const DISTILL_VERSION = 6;

export type DistillEnv = Pick<CloudflareEnv, "AI"> & {
	AI_GATEWAY_LLM_ID?: string;
};

/** One call to the distiller model; null on failure or timeout. */
export async function runDistillModel(
	env: DistillEnv,
	prompt: string,
	{
		maxTokens = 500,
		timeoutMs = DISTILL_TIMEOUT_MS,
		surface = "learning-feed-distill",
		model = LLAMA_3_3_70B_INSTRUCT_FP8_FAST_MODEL,
		system,
		onFailure,
		jsonObject,
		nonThinking,
		reasoningEffort,
		organizationId,
		tediId,
	}: {
		maxTokens?: number;
		timeoutMs?: number;
		surface?: string;
		model?: string;
		system?: string;
		onFailure?: (reason: string) => void;
		jsonObject?: boolean;
		nonThinking?: boolean;
		reasoningEffort?: "low" | "medium" | "high";
		organizationId?: string;
		tediId?: string;
	} = {},
): Promise<string | null> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (!env.AI?.run) {
			onFailure?.("model_binding_unavailable");
			return null;
		}
		const orgId = organizationId?.trim();
		const cleanTediId = tediId?.trim();
		const call = env.AI.run(
			model as keyof AiModels,
			{
				messages: [
					...(system ? [{ role: "system", content: system }] : []),
					{
						role: "user",
						content:
							nonThinking && model.startsWith(WORKERS_AI_QWEN3_MODEL_PREFIX)
								? `${prompt}\n/no_think`
								: prompt,
					},
				],
				max_tokens: maxTokens,
				temperature: 0,
				...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
				...(jsonObject ? { response_format: { type: "json_object" } } : {}),
			} as never,
			{
				signal: controller.signal,
				...(env.AI_GATEWAY_LLM_ID
					? {
							gateway: {
								id: env.AI_GATEWAY_LLM_ID,
								metadata: {
									surface,
									...(orgId ? { orgId } : {}),
									...(orgId && cleanTediId ? { tediId: cleanTediId } : {}),
								},
							},
						}
					: modelEnvOrganization(env)
						? { surface }
						: {}),
			},
		) as Promise<unknown>;
		// A call cut at its timeout still writes its billing records; keep the
		// request's Postgres client open until it settles.
		trackCoreStoreWork(call.then(undefined, () => undefined));
		const outcome = await Promise.race([
			call,
			new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => {
					resolve("timeout");
					controller.abort();
				}, timeoutMs);
			}),
		]);
		if (outcome === "timeout") {
			onFailure?.("model_timeout");
			return null;
		}
		const structured = (outcome as { response?: unknown } | null)?.response;
		const text =
			jsonObject && structured && typeof structured === "object"
				? JSON.stringify(structured)
				: responseText(outcome);
		if (!text) onFailure?.("model_response_empty");
		return text;
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const providerCode = message.match(/\b\d{4}\b/)?.[0];
		onFailure?.(
			/residency|regional adapter/i.test(message)
				? "model_residency_blocked"
				: /authoriz|authenticat|gateway|credential|token/i.test(message)
					? "model_authorization_failed"
					: /model.*(not found|unavailable|does not exist|deprecated)/i.test(
								message,
						  )
						? "model_unavailable"
						: /json mode|schema|grammar|response_format/i.test(message)
							? "model_schema_rejected"
							: `model_provider_failed${providerCode ? `:${providerCode}` : ""}`,
		);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** At most this many model calls per lesson, one per slice of replies. */
const MAX_CHUNKS = 3;

export function modelLessonDistiller(env: DistillEnv): LessonDistiller {
	const ask = async (
		input: DistillInput,
		replies: DistillReply[],
	): Promise<DistilledRule[] | null> => {
		const response = await runDistillModel(env, distillPrompt(input, replies));
		if (response === null) return null;
		const cited = parseCitedRules(response);
		return cited ? acceptedRules(cited, replies) : null;
	};
	return async (input) => {
		// Up to three slices of the scope's history, read in parallel, so a
		// long history is learned whole instead of only its newest replies.
		const all = distillReplies(input.replies ?? [], MAX_REPLIES * MAX_CHUNKS);
		if (all.length === 0) return null;
		const slices: DistillReply[][] = [];
		for (let i = 0; i < all.length; i += MAX_REPLIES)
			slices.push(all.slice(i, i + MAX_REPLIES));
		const answers = await Promise.all(slices.map((slice) => ask(input, slice)));
		const usable = answers.filter(
			(rules): rules is DistilledRule[] => rules !== null,
		);
		if (usable.length === 0) return null;
		return mergeRules(usable.map((rules) => rules.map((r) => r.rule))).map(
			(rule) => ({
				rule,
				sources: [
					...new Map(
						usable
							.flat()
							.filter((r) => sameRule(r.rule, rule))
							.flatMap((r) => r.sources)
							.map((source) => [source.id, source]),
					).values(),
				],
			}),
		);
	};
}
