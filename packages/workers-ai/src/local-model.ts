import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
	type localModelConfig,
	localModelFetch,
} from "@tedix/api-contract/schemas/local-model";

/**
 * A chat model that runs on this computer, for a local copy of Tedix. Every
 * request is admitted by `authorize` before it is sent.
 */
export function localChatModel(input: {
	local: NonNullable<ReturnType<typeof localModelConfig>>;
	model: string;
	authorize: (request: { body: string; signal: AbortSignal }) => Promise<void>;
}) {
	const { baseUrl, apiKey } = input.local;
	return createOpenAICompatible({
		name: "local-openai",
		baseURL: baseUrl,
		fetch: localModelFetch(baseUrl, apiKey, async (request) =>
			input.authorize({
				body: await request.clone().text(),
				signal: request.signal,
			}),
		) as typeof fetch,
	}).chatModel(input.model);
}
