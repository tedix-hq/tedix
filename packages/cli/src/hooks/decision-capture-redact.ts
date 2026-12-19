import { UUID } from "./hook-identifiers";
import type { JsonObject } from "./hook-json";

export const REPLY_LIMIT = 6000;

/** What an agent says to decline an auto-delivered tedi draft. */
export const DECLINE_MARKER = "Declining the tedi reply";
const DECLINE =
	/\bdeclin(?:e|es|ed|ing) (?:the |this )?(?:tedi|auto|drafted)\b/i;

/**
 * The agent's own decline of the auto draft it was just handed, recorded on
 * its next question as `metadata.priorDraft`: agent-sourced, never an answer
 * in the user's name. Undefined when the message does not decline it.
 */
export function declinedDraft(
	message: string,
	auto: JsonObject | undefined,
): JsonObject | undefined {
	if (!auto || auto.judged || typeof auto.draftId !== "string") return;
	if (!UUID.test(auto.draftId)) return;
	const match = DECLINE.exec(message);
	if (!match) return;
	const [reason] = redact(
		message.slice(match.index).split(/\r?\n/)[0] ?? "",
		200,
	);
	return {
		draftId: auto.draftId,
		draftOutcome: "rejected",
		reason,
		source: "agent-turn",
	};
}

const SECRETS: Array<[RegExp, string]> = [
	[
		/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
		"[redacted private key]",
	],
	[
		/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
		"[redacted jwt]",
	],
	[/:\/\/[^:/?#@\s]*:[^/?#@\s]+@/g, "://[redacted]@"],
	[/\b(basic)\s+[A-Za-z0-9+/=]{12,}/gi, "$1 [redacted]"],
	[/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, "[redacted key]"],
	[/\bAIza[0-9A-Za-z_-]{35}/g, "[redacted key]"],
	[/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g, "[redacted token]"],
	[/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted key]"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted token]"],
	[/\b(bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [redacted]"],
	[
		/\b([A-Z0-9_]*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key)[A-Z0-9_]*)["']?\s*([=:])\s*["']?[^\s"']{6,}/gi,
		"$1$2[redacted]",
	],
];

/** Coarse first-pass labels mined from historic replies; the learning pass re-reads the full pair. */
const CLASSES: Array<[string, RegExp]> = [
	[
		"frustration",
		/\b(wtf|babysit|i told you|you keep|i have been repeating|still (?:not|broken|failing|wrong))\b/i,
	],
	[
		"correction",
		/^\s*(no[,.! ]|nope|wrong|incorrect|that'?s not|not what i)|\b(is wrong|instead of the real)\b/i,
	],
	[
		"challenge",
		/\b(are you sure|really\?|already done, right|why (?:are we|do we|did you|is that not)|are all .* shipped|doubt|not true)\b/i,
	],
	[
		"verify",
		/\b(recheck|verify|validate|prove|evidence|logs?|live (?:call|check|test)|in the browser|double.?check)\b/i,
	],
	[
		"plain-english",
		/\b(plain english|simple (?:terms|user stories)|user stor(?:y|ies)|explain (?:me|it|in))\b/i,
	],
	[
		"simplify",
		/\b(aggressive(?:ly)?|refactor|simplif|clean ?up|legacy|remove (?:dead|unused|it|this|legacy)|delete (?:it|this|dead)|leaner|less is more)\b/i,
	],
	[
		"fan-out",
		/\b(sub-?agents?|fan ?out|in parallel|parallel sessions|goal loop|set a (?:codex )?goal|sprint)\b/i,
	],
	["ship", /\b(commit|push|deploy|ship|release)\b/i],
	[
		"approve",
		/^\s*(make it happen|approved?|authori[sz]ed|confirmed|go ahead|ok,? lets? do it|do it|yes\b)/i,
	],
	[
		"status",
		/^\s*(status|what'?s next|whats next|how do we proceed|next priorit)/i,
	],
	[
		"continue",
		/^\s*(continue|proceed|keep going|carry on|go on|next|retry|ok(?:ay)?|yep|yeah|sure|\d+)\b/i,
	],
	["question", /\?\s*$/],
];

export function classify(reply: string): string {
	for (const [label, pattern] of CLASSES) if (pattern.test(reply)) return label;
	return "instruction";
}

export function redact(
	input: string,
	limit: number,
	keep: "head" | "tail" = "head",
): [string, boolean] {
	let text = input;
	for (const [pattern, replacement] of SECRETS)
		text = text.replace(pattern, replacement);
	text = text.trim();
	if (text.length <= limit) return [text, true];
	if (keep === "tail") return [`…${text.slice(-(limit - 1))}`, false];
	return [`${text.slice(0, limit - 1)}…`, false];
}
