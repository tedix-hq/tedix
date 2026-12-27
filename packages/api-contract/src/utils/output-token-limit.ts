/** The output token limit inside a provider request body, in every shape Tedix sends. */

const LIMIT_FIELDS = [
	"max_completion_tokens",
	"max_tokens",
	"max_output_tokens",
] as const;

type RequestBody = Record<string, unknown> & {
	inferenceConfig?: { maxTokens?: unknown };
};

const isLimit = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The most output tokens the body allows; null when it names no limit. */
export function requestedOutputTokens(body: RequestBody): number | null {
	for (const value of [
		...LIMIT_FIELDS.map((field) => body[field]),
		body.inferenceConfig?.maxTokens,
	])
		if (value !== undefined && value !== null)
			return isLimit(value) ? value : null;
	return null;
}

/**
 * Whether {@link capOutputTokens} can lower this body's limit. A fixed thinking
 * budget must stay below the limit, so such a request keeps its own.
 */
export function outputTokensCanBeCapped(body: string): boolean {
	if (body.includes('"budget_tokens"')) return false;
	try {
		return requestedOutputTokens(JSON.parse(body) as RequestBody) !== null;
	} catch {
		return false;
	}
}

/** The same request with at most `limit` output tokens. Never raises a limit. */
export function capOutputTokens(body: string, limit: number): string {
	const parsed = JSON.parse(body) as RequestBody;
	if (requestedOutputTokens(parsed) === null)
		throw new Error("The model request has no output limit to lower");
	for (const field of LIMIT_FIELDS) {
		const value = parsed[field];
		if (isLimit(value)) parsed[field] = Math.min(value, limit);
	}
	const converse = parsed.inferenceConfig;
	if (converse && isLimit(converse.maxTokens))
		converse.maxTokens = Math.min(converse.maxTokens, limit);
	return JSON.stringify(parsed);
}
