/**
 * Workers AI Clef decision-model wrapper.
 *
 * Clef (`@cf/cloudflare/clef`, `@cf/cloudflare/clef-flash`) turns a state and
 * a map of typed questions into probabilities. Request, per
 * https://developers.cloudflare.com/workers-ai/models/clef/ (schema-input.json):
 *
 *   { model: "clef" | "clef-flash", state: string | object,
 *     questions: { [id]: { type: "noul", instructions }
 *                       | { type: "choice", instructions, criteria: {opt: desc} } } }
 *
 * Response (schema-output.json):
 *
 *   { model, usage: { input_tokens, output_tokens },
 *     answers: { [id]: { type: "noul", noul: number }
 *                    | { type: "choice", choice, probabilities: {opt: p}, confidence } } }
 *
 * Model failure is an expected outcome here, not an exception: every call is
 * bounded by a timeout and any error, timeout, or malformed answer returns
 * `{ ok: false }` so callers can degrade to a safe default.
 */

import { scopedCoreQueryDb } from "@tedix/db/core-store/scope";
import { getTedixCreditsOff } from "@tedix/db/queries/runner-policy";

export const CLEF_TIMEOUT_MS = 2_500;

export type ClefModelId = "@cf/cloudflare/clef-flash" | "@cf/cloudflare/clef";

export type ClefQuestion =
	| { type: "noul"; instructions: string }
	| {
			type: "choice";
			instructions: string;
			criteria: Record<string, string | null>;
	  };

export type ClefAnswer =
	| { type: "noul"; noul: number }
	| {
			type: "choice";
			choice: string;
			probabilities: Record<string, number>;
			confidence: number;
	  };

export interface ClefTokenUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
}

export type ClefRunResult =
	| {
			ok: true;
			answers: Record<string, ClefAnswer>;
			latencyMs: number;
			usage?: ClefTokenUsage;
	  }
	| {
			ok: false;
			/** `credits_off`: the organization switched Tedix credits off; nothing was sent. */
			reason: "error" | "timeout" | "malformed" | "credits_off";
			latencyMs: number;
	  };

const CREDITS_OFF_CACHE_MS = 30_000;
const creditsOffCache = new Map<string, { off: boolean; at: number }>();

/**
 * Whether the organization switched Tedix credits off, cached briefly per
 * isolate. Clef runs on Tedix's own Workers AI account, so it is skipped for
 * such an organization. Without a core store scope it reads nothing and the
 * call proceeds; a failed read refuses, since Tedix must not spend for an
 * organization it cannot confirm pays for itself.
 */
async function tedixCreditsOffFor(orgId: string): Promise<boolean> {
	const cached = creditsOffCache.get(orgId);
	if (cached && Date.now() - cached.at < CREDITS_OFF_CACHE_MS)
		return cached.off;
	const db = scopedCoreQueryDb();
	if (!db) return false;
	const off = await getTedixCreditsOff(db, orgId).catch(() => true);
	creditsOffCache.set(orgId, { off, at: Date.now() });
	return off;
}

function parseTokenUsage(raw: unknown): ClefTokenUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const usage = raw as Record<string, unknown>;
	const input = usage.input_tokens ?? usage.prompt_tokens;
	const output = usage.output_tokens ?? usage.completion_tokens;
	if (
		typeof input !== "number" ||
		!Number.isSafeInteger(input) ||
		input < 0 ||
		typeof output !== "number" ||
		!Number.isSafeInteger(output) ||
		output < 0
	) {
		return undefined;
	}
	const total =
		typeof usage.total_tokens === "number" &&
		Number.isSafeInteger(usage.total_tokens) &&
		usage.total_tokens >= input + output
			? usage.total_tokens
			: input + output;
	return { inputTokens: input, outputTokens: output, totalTokens: total };
}

type ClefEnv = Pick<CloudflareEnv, "AI" | "AI_GATEWAY_LLM_ID">;

function modelSelector(modelId: ClefModelId): "clef" | "clef-flash" {
	return modelId === "@cf/cloudflare/clef" ? "clef" : "clef-flash";
}

function isProbability(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= 1
	);
}

function parseAnswer(question: ClefQuestion, raw: unknown): ClefAnswer | null {
	if (!raw || typeof raw !== "object") return null;
	const answer = raw as Record<string, unknown>;
	if (question.type === "noul") {
		return isProbability(answer.noul)
			? { type: "noul", noul: answer.noul }
			: null;
	}
	const probabilities = answer.probabilities;
	if (
		typeof answer.choice !== "string" ||
		!Object.hasOwn(question.criteria, answer.choice) ||
		!probabilities ||
		typeof probabilities !== "object"
	) {
		return null;
	}
	const parsed: Record<string, number> = {};
	for (const [option, p] of Object.entries(probabilities)) {
		if (!isProbability(p)) return null;
		parsed[option] = p;
	}
	return {
		type: "choice",
		choice: answer.choice,
		probabilities: parsed,
		confidence: isProbability(answer.confidence) ? answer.confidence : 0,
	};
}

/**
 * Run one Clef evaluation. Never throws for model failure.
 *
 * The binding returns the `result` object directly; the REST envelope
 * (`{ result: {...} }`) is unwrapped too so a gateway that passes it through
 * does not read as malformed.
 */
export async function runClef(
	env: ClefEnv,
	input: {
		modelId: ClefModelId;
		state: string | Record<string, unknown>;
		questions: Record<string, ClefQuestion>;
		surface: string;
		organizationId?: string;
		tediId?: string;
		timeoutMs?: number;
	},
): Promise<ClefRunResult> {
	const started = Date.now();
	const timeoutMs = input.timeoutMs ?? CLEF_TIMEOUT_MS;
	const orgId = input.organizationId?.trim();
	const tediId = input.tediId?.trim();
	if (orgId && (await tedixCreditsOffFor(orgId)))
		return {
			ok: false,
			reason: "credits_off",
			latencyMs: Date.now() - started,
		};
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve("timeout");
		}, timeoutMs);
	});
	try {
		const call = env.AI.run(
			input.modelId as keyof AiModels,
			{
				model: modelSelector(input.modelId),
				state: input.state,
				questions: input.questions,
			} as never,
			{
				signal: controller.signal,
				...(env.AI_GATEWAY_LLM_ID
					? {
							gateway: {
								id: env.AI_GATEWAY_LLM_ID,
								metadata: {
									surface: input.surface,
									...(orgId ? { orgId } : {}),
									...(orgId && tediId ? { tediId } : {}),
								},
							},
						}
					: {}),
			},
		) as Promise<unknown>;
		// A late rejection after the timeout won must not surface as unhandled.
		call.catch(() => undefined);
		const outcome = await Promise.race([call, timeout]);
		const latencyMs = Date.now() - started;
		if (outcome === "timeout")
			return { ok: false, reason: "timeout", latencyMs };

		const envelope = outcome as {
			answers?: unknown;
			usage?: unknown;
			result?: unknown;
		} | null;
		const body =
			envelope && envelope.answers === undefined && envelope.result
				? (envelope.result as { answers?: unknown; usage?: unknown })
				: envelope;
		const rawAnswers = body?.answers;
		if (!rawAnswers || typeof rawAnswers !== "object") {
			return { ok: false, reason: "malformed", latencyMs };
		}
		const answers: Record<string, ClefAnswer> = {};
		for (const [id, question] of Object.entries(input.questions)) {
			const answer = parseAnswer(
				question,
				(rawAnswers as Record<string, unknown>)[id],
			);
			if (!answer) return { ok: false, reason: "malformed", latencyMs };
			answers[id] = answer;
		}
		const usage = parseTokenUsage(body?.usage ?? envelope?.usage);
		return usage
			? { ok: true, answers, latencyMs, usage }
			: { ok: true, answers, latencyMs };
	} catch {
		return { ok: false, reason: "error", latencyMs: Date.now() - started };
	} finally {
		clearTimeout(timer);
	}
}
