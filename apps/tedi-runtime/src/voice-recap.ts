/**
 * Voice-call recap formatting — PURE helpers (no SDK / DO / network types) so
 * they are unit-testable offline with `node:assert`.
 *
 * When a live browser voice call ends, the `VoiceCallDO` (sibling DO, holds NO
 * canonical state) asks the canonical `AgentTediDO` to land a COMPACT recap
 * turn into the same conversation the call was keyed on. This mirrors the runtime
 * recap-to-session behavior: the durable record of the call is
 * a single session turn in the cognitive ledger, NOT the voice package's
 * ephemeral `cf_voice_messages` SQLite table.
 *
 * The recap is intentionally terse: a one-line header plus an optional short
 * transcript digest. It is authored as an `assistant`-role turn (a note the
 * tedi made about its own call) so it shows up as a real, ledger-mirrored turn
 * the NEXT chat/voice turn sees as context — without spending an LLM round-trip.
 */

/** One transcript line as captured by the voice pipeline during a live call. */
export interface VoiceRecapTurn {
	role: "user" | "assistant";
	content: string;
}

const MAX_LINES = 12;
const MAX_LINE_CHARS = 200;

/** Human-friendly mm:ss (or h:mm:ss) from a millisecond duration. */
function formatDuration(durationMs: number): string {
	if (!Number.isFinite(durationMs) || durationMs <= 0) return "0:00";
	const totalSeconds = Math.round(durationMs / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	const mm = hours > 0 ? String(minutes).padStart(2, "0") : String(minutes);
	const ss = String(seconds).padStart(2, "0");
	return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function clampLine(text: string, maxChars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= maxChars) return flat;
	return `${flat.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * Build the compact recap turn text for a finished live voice call. PURE.
 *
 * Shape:
 *   [Voice call] Live browser voice call ended (3 turns, 1:24).
 *   - user: …
 *   - assistant: …
 *
 * VoiceCallDO.onCallEnd filters blank turns and skips empty calls.
 */
export function buildVoiceCallRecap({
	transcript,
	durationMs,
}: {
	transcript: readonly VoiceRecapTurn[];
	durationMs: number;
}): string {
	const turnCount = transcript.length;
	const durationPart = durationMs > 0 ? `, ${formatDuration(durationMs)}` : "";
	const header = `[Voice call] Live browser voice call ended (${turnCount} ${turnCount === 1 ? "turn" : "turns"}${durationPart}).`;
	const body = transcript
		.slice(-MAX_LINES)
		.map((t) => `- ${t.role}: ${clampLine(t.content, MAX_LINE_CHARS)}`)
		.join("\n");

	return `${header}\n${body}`;
}
