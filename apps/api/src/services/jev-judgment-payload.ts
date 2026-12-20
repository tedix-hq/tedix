import {
	JEV_CONTEXT_BUDGET_BYTES,
	JevRequestError,
	JevResponseError,
	type JevQuestion,
	type JevRequest,
} from "@tedix/workers-ai/jev";

export function buildJudgmentRequest<Q extends Record<string, JevQuestion>>({
	model,
	state,
	questions,
	signal,
	timeoutMs = 2000,
}: JevRequest<Q>) {
	return { model, state, questions, signal, timeoutMs };
}

export function estimateJudgmentTokens(
	body: unknown,
	questions: Record<string, JevQuestion>,
) {
	const encoder = new TextEncoder();
	return {
		// A byte is a conservative token bound; /3 undercounts multilingual state.
		input:
			typeof body === "string"
				? Math.max(1, encoder.encode(body).byteLength)
				: JEV_CONTEXT_BUDGET_BYTES,
		// Bound copied legends plus answer probabilities and envelope for any primitive.
		output: Object.values(questions).reduce(
			(sum, question) =>
				sum + encoder.encode(JSON.stringify(question)).byteLength + 1024,
			128,
		),
	};
}

export function classifyJudgmentFailure(
	error: unknown,
	denial: string | null | undefined,
	fallbackReason: string,
) {
	const timedOut =
		error instanceof Error && error.message === "Jev request timed out";
	if (error instanceof JevResponseError) {
		return {
			reason: error.status
				? `provider_http_${error.status}`
				: "invalid_provider_response",
			failure: "provider_response",
			status: error.status ?? null,
			timedOut,
		};
	}
	if (error instanceof JevRequestError) {
		return {
			reason: `request_${error.code}`,
			failure: "pre_dispatch",
			status: null,
			timedOut,
		};
	}
	const aborted =
		error instanceof Error &&
		["AbortError", "TimeoutError"].includes(error.name);
	return {
		reason: denial
			? `billing_${denial}`
			: timedOut || aborted
				? "aborted_or_timeout"
				: fallbackReason,
		failure: "dispatch_or_admission",
		status: null,
		timedOut,
	};
}
