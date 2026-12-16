import { estimateInferenceTokens } from "./inference-guardrails";
import type {
	LanguageModelV2Prompt,
	LanguageModelV2Usage,
	LanguageModelV3Usage,
	LanguageModelV4Usage,
} from "@ai-sdk/provider";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";

export type MeasuredUsage = {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
};

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function sdkToPiUsage(
	usage: LanguageModelV2Usage | LanguageModelV3Usage | LanguageModelV4Usage,
	model: Model<Api>,
): {
	piUsage: Usage;
	measuredUsage: MeasuredUsage | undefined;
	cacheReadTokens: number | null;
} {
	const detailed =
		typeof usage.inputTokens === "object" && usage.inputTokens !== null
			? (usage as LanguageModelV3Usage | LanguageModelV4Usage)
			: undefined;
	const legacy = detailed ? undefined : (usage as LanguageModelV2Usage);
	const cacheReadTokens =
		detailed?.inputTokens.cacheRead ?? legacy?.cachedInputTokens ?? null;
	const cacheRead = cacheReadTokens ?? 0;
	const cacheWrite = detailed?.inputTokens.cacheWrite ?? 0;
	const noCache = detailed?.inputTokens.noCache;
	// SDK totals can be complete even when the provider omits cache details.
	const inputTokens =
		detailed?.inputTokens.total ??
		legacy?.inputTokens ??
		(noCache === undefined ? undefined : noCache + cacheRead + cacheWrite);
	const outputTokens = detailed?.outputTokens.total ?? legacy?.outputTokens;
	const input =
		noCache ?? Math.max(0, (inputTokens ?? 0) - cacheRead - cacheWrite);
	const output = outputTokens ?? 0;
	const reasoning = detailed?.outputTokens.reasoning ?? legacy?.reasoningTokens;
	const totalTokens =
		legacy?.totalTokens ??
		(inputTokens ?? input + cacheRead + cacheWrite) + output;
	const cost = {
		input: (input * model.cost.input) / 1e6,
		output: (output * model.cost.output) / 1e6,
		cacheRead: (cacheRead * model.cost.cacheRead) / 1e6,
		cacheWrite: (cacheWrite * model.cost.cacheWrite) / 1e6,
		total: 0,
	};
	cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
	return {
		cacheReadTokens,
		piUsage: {
			input,
			output,
			cacheRead,
			cacheWrite,
			...(reasoning === undefined ? {} : { reasoning }),
			totalTokens,
			cost,
		},
		measuredUsage:
			inputTokens === undefined || outputTokens === undefined
				? undefined
				: { inputTokens, outputTokens, totalTokens },
	};
}

/** Reserve binary media as its base64 wire length without serializing millions of byte-index properties. */
export function estimateSdkPromptTokens(prompt: LanguageModelV2Prompt): number {
	let binaryChars = 0;
	const textual = prompt.map((message) => ({
		...message,
		content:
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => {
						if (part.type === "file" && part.data instanceof Uint8Array) {
							binaryChars += Math.ceil(part.data.byteLength / 3) * 4;
							return { ...part, data: "" };
						}
						return part;
					}),
	}));
	return estimateInferenceTokens(textual) + Math.ceil(binaryChars / 3);
}
