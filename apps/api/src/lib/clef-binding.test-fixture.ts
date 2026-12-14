import type { JevAnswer, JevResult } from "@tedix/workers-ai/jev";
import type { executeJevJudgment } from "../services/jev-judgment";

type JudgmentInput = Parameters<typeof executeJevJudgment>[0];
type Run = (model: string, body: unknown) => Promise<unknown>;

const probability = (value: unknown): value is number =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	value >= 0 &&
	value <= 1;

/**
 * Test stand-in for `executeJevJudgment` that answers Clef decisions from the
 * test env's `AI.run` stub, so caller tests keep their Clef answer fixtures.
 * Providers admission and receipts are covered in `jev-judgment.test.ts`.
 * Answers outside the questions, failures and timeouts return null.
 */
export async function clefOnTestBinding(
	input: JudgmentInput,
): Promise<JevResult | null> {
	const run = (input.env as { AI?: { run?: Run } }).AI?.run;
	if (!input.model?.includes("/clef") || !run) {
		input.onUnavailable?.("billing_model_route_unavailable");
		return null;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let raw: unknown;
	try {
		raw = await Promise.race([
			run(input.model, {
				model: input.model.endsWith("-flash") ? "clef-flash" : "clef",
				state: input.state,
				questions: input.questions,
			}),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Jev request timed out")),
					input.timeoutMs ?? 2_000,
				);
			}),
		]);
	} catch (error) {
		input.onUnavailable?.(
			error instanceof Error && error.message === "Jev request timed out"
				? "aborted_or_timeout"
				: "dispatch_failed",
		);
		return null;
	} finally {
		clearTimeout(timer);
	}
	const envelope = raw as { answers?: unknown; result?: unknown } | null;
	const body = (
		envelope && envelope.answers === undefined && envelope.result
			? envelope.result
			: envelope
	) as { answers?: Record<string, Record<string, unknown>> } | null;
	const answers: Record<string, JevAnswer> = {};
	for (const [id, question] of Object.entries(input.questions)) {
		const answer = body?.answers?.[id];
		const valid =
			question.type === "noul"
				? probability(answer?.noul)
				: question.type === "choice" &&
					typeof answer?.choice === "string" &&
					Object.hasOwn(question.criteria, answer.choice) &&
					typeof answer.probabilities === "object" &&
					answer.probabilities !== null &&
					Object.values(answer.probabilities).every(probability);
		if (!valid) {
			input.onUnavailable?.("invalid_provider_response");
			return null;
		}
		answers[id] = (
			question.type === "choice"
				? {
						...answer,
						confidence: probability(answer!.confidence)
							? answer!.confidence
							: 0,
					}
				: answer
		) as JevAnswer;
	}
	return {
		model: input.model,
		answers,
		usage: { input_tokens: 0, output_tokens: 0 },
	};
}
