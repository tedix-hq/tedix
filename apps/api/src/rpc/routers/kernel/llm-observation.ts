import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { LanguageModel } from "ai";
import { captureKernelAttemptUsage } from "./gateway-attribution";
import type { SelectedKernelModel } from "./llm";

/** Each operation owns a fresh transport closure, including when callers run concurrently. */
export function observeKernelModel(
	model: LanguageModel,
	attempts: SelectedKernelModel["attempts"],
): LanguageModel {
	if (typeof model === "string")
		throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
			message: "Kernel requires a concrete model",
		});
	return new Proxy(model, {
		get(target, key, receiver) {
			const value = Reflect.get(target, key, receiver);
			if (key !== "doGenerate" && key !== "doStream")
				return typeof value === "function" ? value.bind(target) : value;
			return async (...args: unknown[]) => {
				const start = attempts.length;
				const capture = (usage: unknown, providerMetadata?: unknown) => {
					if (attempts.length > start)
						captureKernelAttemptUsage(attempts, usage, providerMetadata);
				};
				try {
					const result = (await Reflect.apply(value, target, args)) as {
						usage?: unknown;
						providerMetadata?: unknown;
						stream: ReadableStream<{
							type: string;
							usage?: unknown;
							providerMetadata?: unknown;
						}>;
					};
					if (key === "doGenerate")
						capture(result.usage, result.providerMetadata);
					else
						result.stream = result.stream.pipeThrough(
							new TransformStream({
								transform(
									chunk: {
										type: string;
										usage?: unknown;
										providerMetadata?: unknown;
									},
									controller,
								) {
									if (chunk.type === "finish")
										capture(chunk.usage, chunk.providerMetadata);
									controller.enqueue(chunk);
								},
							}),
						);
					return result;
				} catch (error) {
					if (error && typeof error === "object" && "usage" in error)
						capture(error.usage);
					throw error;
				}
			};
		},
	});
}
