import type { CallerTrustTier } from "@tedix/mcp-shared/auth/caller-trust";

/** Dispatches that carry a message to a tedi a person picked in the chat. */
const PICKED_TURN_SOURCES = new Set([
	"kernelRuntime.delegate",
	"kernelRuntime.retryDelegation",
	"kernelRuntime.retryRun",
	"kernelRuntime.respondApproval",
]);

/**
 * The person's chat conversation when this inject is a delegation to a tedi
 * that a signed-in person picked in the chat, otherwise undefined.
 *
 * The API sets `pickedByPerson` only on that dispatch, and on its retry or
 * its resume after an approval. A delegation Home decides by itself, a
 * scheduled turn and a turn from a caller that is not a
 * member never yield a conversation here, so they are not offered the
 * agent-run tools.
 */
export function personChatConversationForInject(
	metadata: Record<string, unknown> | null | undefined,
	callerTrust: CallerTrustTier,
): string | undefined {
	if (callerTrust !== "member") return undefined;
	if (metadata?.pickedByPerson !== true) return undefined;
	if (
		typeof metadata.source !== "string" ||
		!PICKED_TURN_SOURCES.has(metadata.source)
	)
		return undefined;
	const text = (value: unknown) =>
		typeof value === "string" && value.trim() ? value.trim() : undefined;
	if (!text(metadata.homeRunId) || !text(metadata.workItemId)) return undefined;
	return text(metadata.homeConversationId);
}
