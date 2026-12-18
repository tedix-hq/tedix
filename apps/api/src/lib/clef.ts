/**
 * Clef decision-model wrapper.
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
 * Every call is a governed decision (`executeJevJudgment`): it runs on a
 * source the organization's Settings > Providers admit, in source order (its
 * own Workers AI key pays, or Tedix's account while Tedix credits are on),
 * skips sources that hide the model, passes admission for residency on the
 * final route and the key's spend limit, and writes a receipt naming who
 * paid. Model failure is an expected outcome here, not an exception: any
 * refusal, error, timeout, or malformed answer returns `{ ok: false }` so
 * callers keep their non-model behavior.
 */

import type {
	CLEF_FLASH_MODEL,
	CLEF_MODEL,
} from "@tedix/api-contract/constants/model-ids";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import type { JevEntry, JevEnv } from "@tedix/workers-ai/jev";
import type { KernelWorkersAiEnv } from "../rpc/routers/kernel/workers-ai-client";
import { executeJevJudgment } from "../services/jev-judgment";
import { modelEnvOrganization } from "../services/unrouted-model-egress";

const CLEF_TIMEOUT_MS = 2_500;

export type ClefModelId = typeof CLEF_FLASH_MODEL | typeof CLEF_MODEL;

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

interface ClefTokenUsage {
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
			/**
			 * `credits_off`: Tedix credits are off and no own key serves Clef.
			 * `refused`: no Providers source serves Clef, or admission refused it.
			 * Nothing was sent in either case.
			 */
			reason: "error" | "timeout" | "malformed" | "credits_off" | "refused";
			latencyMs: number;
	  };

type ClefEnv = KernelWorkersAiEnv &
	JevEnv &
	CoreStoreEnv & { SECRETS_MASTER_KEY?: string };

function failureReason(
	reason: string | undefined,
): Extract<ClefRunResult, { ok: false }>["reason"] {
	if (reason === "billing_tedix_credits_off") return "credits_off";
	if (reason === "aborted_or_timeout" || reason === "skipped_recent_timeout")
		return "timeout";
	if (
		reason === "off_menu" ||
		reason === "invalid_provider_response" ||
		reason?.startsWith("provider_http_")
	)
		return "malformed";
	if (
		reason === "missing_organization" ||
		reason === "providers_unavailable" ||
		reason?.startsWith("billing_") ||
		reason?.startsWith("rate_")
	)
		return "refused";
	return "error";
}

/**
 * Run one Clef evaluation for an organization. Never throws for model
 * failure. The organization comes from `input.organizationId` or from an env
 * bound with `organizationModelEnv`; without one nothing is sent, since no
 * payer can be named.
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
	const organizationId =
		input.organizationId?.trim() || modelEnvOrganization(env);
	const tediId = input.tediId?.trim();
	let unavailable: string | undefined;
	try {
		if (!organizationId) {
			unavailable = "missing_organization";
			return {
				ok: false,
				reason: failureReason(unavailable),
				latencyMs: Date.now() - started,
			};
		}
		const result = await executeJevJudgment({
			db: coreDb(env),
			env,
			context: {
				organizationId,
				...(tediId ? { tediId } : {}),
				source: input.surface,
			},
			source: input.surface,
			billingSource: "system",
			sessionType: "kernel",
			model: input.modelId,
			transport: "cloudflare",
			// callJev checks that the state is JSON before anything is admitted.
			state: input.state as JevEntry,
			questions: input.questions,
			timeoutMs: input.timeoutMs ?? CLEF_TIMEOUT_MS,
			onUnavailable: (reason) => {
				unavailable = reason;
			},
		});
		const latencyMs = Date.now() - started;
		if (!result)
			return { ok: false, reason: failureReason(unavailable), latencyMs };
		const usage = {
			inputTokens: result.usage.input_tokens,
			outputTokens: result.usage.output_tokens,
			totalTokens: result.usage.input_tokens + result.usage.output_tokens,
		};
		return {
			ok: true,
			answers: result.answers as Record<string, ClefAnswer>,
			latencyMs,
			usage,
		};
	} catch {
		return { ok: false, reason: "error", latencyMs: Date.now() - started };
	}
}
