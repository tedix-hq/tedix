import {
	buildRuntimeRunId,
	buildRuntimeWorkflowInstanceId,
	isEphemeralSessionKey,
	parseRuntimeRunSurface,
	sanitizeRuntimeTurnKey,
} from "@tedix/api-contract/utils/runtime-identity";

/**
 * Build the deterministic per-turn runId: `${tediId}:${surface}:${turnKey}`.
 * `surface` is a body-neutral channel tag (`chat` | `mcp`), never a body name —
 * an isolate facet and a runtime body both emit `chat` for interactive turns.
 * `turnKey` is a STABLE, colon-free token derived from the inbound message's
 * client-generated id (sanitized via {@link sanitizeTurnKey}), never a
 * wall-clock or server-generated random.
 */
export function buildRunId(
	tediId: string,
	turnKey: string,
	surface: string = "chat",
): string {
	return buildRuntimeRunId({ tediId, turnKey, surface });
}

/**
 * Normalize a raw client-generated id into a colon-free, whitespace-collapsed
 * `turnKey` safe for the `${tediId}:${surface}:${turnKey}` runId scheme.
 *
 * - Strips surrounding `<>` (email Message-IDs are angle-bracketed).
 * - Replaces every `:` with `_` — a colon in the key would shift the
 *   second-to-last segment {@link parseRunSurface} reads, corrupting the
 *   surface tag and the `{runId}:{seq}` event-id dedup.
 * - Collapses internal whitespace runs to a single `_` and trims.
 *
 * Throws on an empty result: callers MUST pass a real inbound id. A fabricated
 * (clock/random) key is the bug this refactor removes, so we fail loudly rather
 * than invent one.
 */
export function sanitizeTurnKey(raw: string): string {
	return sanitizeRuntimeTurnKey(raw);
}

export function buildWorkflowInstanceId(raw: string): string {
	return buildRuntimeWorkflowInstanceId(raw);
}

/**
 * Extract the surface segment from a runId, preserving whatever tag it already
 * carries (including the legacy body-name tag `isolate`) so reconstruction is
 * byte-stable: `buildRunId(t, parseRunSurface(r) === surface ? key : key, ...)`
 * round-trips — concretely `buildRunId(t, key, parseRunSurface(r)) === r` for
 * any `r = ${t}:${surface}:${key}` where `t` is a colonless UUID and `key` is a
 * colon-free turnKey (the only kind {@link buildRunId} ever produces). This is
 * what keeps the `{runId}:{seq}` event-id dedup from breaking on the deploy
 * boundary.
 */
export function parseRunSurface(runId: string): string {
	return parseRuntimeRunSurface(runId);
}

/**
 * Session-key convention for EPHEMERAL (test / validation) traffic.
 *
 * The DO builds `conversationId = "{slug}:{sessionKey}"` and durably mirrors
 * every turn to the cognitive ledger. Validation harnesses (codex/claude/val/
 * smoke/probe) that mint real chat turns would therefore leave permanent ledger
 * conversations. Any harness that prefixes its session key with `__throwaway:`
 * (or `__test:`) opts that traffic out of durable ledger mirroring + brain
 * bridging — the turn still runs and replies normally; it just isn't recorded.
 *
 * `sessionKey` here is the part AFTER the slug in the conversation id.
 */
export function isEphemeralSession(sessionKey: string | undefined): boolean {
	return isEphemeralSessionKey(sessionKey);
}
