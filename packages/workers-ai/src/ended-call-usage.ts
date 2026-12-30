import type { ReportEndedCallInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	chatCompletionsUsage,
	type GatewayCallUsage,
	nativeProviderUsage,
	tapGatewayUsage,
} from "./customer-gateway";

/** The event after which a provider sends no more usage for this call. */
function isFinalEvent(body: unknown): boolean {
	if (!body || typeof body !== "object") return false;
	const event = body as {
		type?: unknown;
		choices?: Array<{ finish_reason?: unknown }>;
	};
	return (
		event.type === "response.completed" ||
		event.type === "response.incomplete" ||
		(Array.isArray(event.choices) &&
			(event.choices.length === 0 || Boolean(event.choices[0]?.finish_reason)))
	);
}

/**
 * Pass on the reply of a call paid with Tedix credits and, once it has ended,
 * report the tokens it used so its hold shrinks to the real cost. A reply that
 * broke off reports nothing: it may still be billed, so its hold stays until
 * the provider's log settles it. Never waits for the report.
 */
export function reportEndedCallUsage(
	response: Response,
	call: Pick<ReportEndedCallInput, "organizationId" | "executionId">,
	report: (usage: ReportEndedCallInput) => Promise<unknown>,
): Response {
	if (!response.ok || !response.body) return response;
	let final = false;
	return tapGatewayUsage(
		response,
		(usage: GatewayCallUsage | null, end) => {
			if (end === "error" || (end === "cancel" && !final)) return;
			if (usage?.inputTokens == null || usage.outputTokens == null) return;
			void report({
				...call,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				cachedInputTokens: usage.cacheReadTokens ?? 0,
				// Cache writes cost more than input; leaving them out under-held.
				...(usage.cacheWriteTokens
					? { cacheWriteTokens: usage.cacheWriteTokens }
					: {}),
			}).catch((error: unknown) => {
				// The provider's log still settles the hold within minutes.
				console.warn("Ended call usage not reported", {
					executionId: call.executionId,
					error: error instanceof Error ? error.name : "unknown",
				});
			});
		},
		(body, previous) => {
			const usage =
				chatCompletionsUsage(body) ??
				nativeProviderUsage("openai", body, previous);
			if (usage && isFinalEvent(body)) final = true;
			return usage;
		},
	);
}
