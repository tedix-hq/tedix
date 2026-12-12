export function identityValue(
	value: string | null | undefined,
): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Cold-start guard: how long turn setup waits for the initial MCP sync in
 * {@link AgentTediDO.getMcpRuntime} and for an ordinary isolated turn's sync.
 * `ensureSynced()`'s own legs are bounded: the credential fetches by
 * `AbortSignal` (mcp-client-runtime.ts) and each per-server connect by the
 * runtime's 10s `connectTimeoutMs`, with servers connected in parallel so one
 * slow server cannot fail the others. This guard is deliberately far shorter:
 * the turn proceeds while the sync keeps running, and the first tool access
 * joins it. A delegation that must verify callables first uses
 * {@link PREFLIGHT_MCP_SYNC_TIMEOUT_MS} instead.
 */
export const COLD_MCP_SYNC_TIMEOUT_MS = 250;

/**
 * Sync budget when the turn must verify delegated callables before inference.
 * Above the core's per-server connect ceiling (a slow but healthy cold connect
 * still lands) and under the 60s `prepare-context` catch-all, so a hang still
 * fails as a readable preflight error instead of a wedge.
 */
export const PREFLIGHT_MCP_SYNC_TIMEOUT_MS = 30_000;

/**
 * Per-turn provider-call discipline for interactive/delegated turns.
 * Cron turns learn their four-call budget from the
 * cron message body; operator/delegated turns previously learned about the
 * effective provider-round budget only by exhausting it (`budgetStopCondition`
 * appends the "[Turn stopped early: ...]" notice after the fact). Teaching the
 * bounded budget + batching up front is what made cron cycles viable; this
 * applies the same move to every other turn path. Appended per-turn beside
 * WORKSPACE_TOOLS_NOTE so warm DOs pick it up without an
 * AGENT_PROMPT_VERSION recompose.
 */
export const CODE_MODE_BATCHING_NOTE =
	"Provider-call budget: the active runtime and plan policy set the permitted provider rounds for each turn, and the runtime reserves the final permitted round for a tool-free answer. Treat the budget as finite. Each Code Mode execution costs ONE round no matter how many tool calls it composes inside. Batch aggressively: put any needed discovery, all dependent namespace.tool(args) calls, filtering, and readbacks into ONE async Code Mode program instead of one program per tool call. Reuse schemas already present in this conversation instead of rediscovering them. Return only the IDs, concise facts, completionEvidence, and readback needed for your answer; do not return full discovery catalogs or raw bulk payloads.";

export function unknownRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}
