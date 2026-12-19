import { TOOL_VERB_MAP, VERB_PREFIX_MAP } from "./operator/tool-humanize";

// Suppress server placeholders in both the live panel and the transcript.
const ACTIVITY_NOISE = new Set(["no runtime events", "no events"]);

/** True when a progress/answer line is a no-signal server placeholder. */
export function isActivityNoise(text: string): boolean {
	const normalized = text.trim().toLowerCase();
	return (
		ACTIVITY_NOISE.has(normalized) ||
		/^\d+\s+runtime events?\s+recorded$/.test(normalized)
	);
}

/** Truncate a string to at most `max` codepoints, appending "…" if truncated. */
export function truncateCp(s: string, max: number): string {
	const cp = [...s];
	if (cp.length <= max) return s;
	return `${cp.slice(0, max - 1).join("")}…`;
}

/** Max codepoints for a humanized activity phrase. */
const ACTIVITY_MAX = 24;

/**
 * Humanize a raw tool/activity string from progressDetail into a short,
 * operator-readable phrase. Strips provider/namespace prefixes and maps
 * known patterns to clean verbs.
 *
 * The result is truncated to ACTIVITY_MAX codepoints.
 */
export function humanizeActivity(raw: string): string {
	// Strip leading "calling " prefix (the most common progressDetail form).
	let s = raw.replace(/^calling\s+/i, "").trim();

	// Strip known namespace prefixes — order matters: longest first.
	// Pattern: "<word>_tedix.<rest>" or "tedix_mcp_<rest>"
	s = s
		// tedix_mcp_<tool>  →  <tool>
		.replace(/^tedix_mcp_/, "")
		// <provider>_tedix.<tool>  →  <tool>  (e.g. "google_gmail_tedix.search_threads" → "search_threads")
		.replace(/^\w+_tedix\.\w+\.?/, (m) => {
			// Extract just the tool part after the last dot
			const dot = m.lastIndexOf(".");
			return dot >= 0 ? m.slice(dot + 1) : m;
		})
		// <provider>_tedix  (no dot)  →  drop the suffix entirely, keep provider label
		.replace(/^(\w+)_tedix$/, "$1")
		// Bare namespace like "tedix_<tool>" not matching above
		.replace(/^tedix_/, "");

	// Map known raw tool names to clean human labels.
	const clean = TOOL_VERB_MAP[s];
	if (clean) return truncateCp(clean, ACTIVITY_MAX);

	// Convert known snake_case verbs (e.g. "list_skills" → "listing skills").
	const parts = s.split("_").filter(Boolean);
	if (parts.length >= 2) {
		const verbFull = VERB_PREFIX_MAP[parts[0] ?? ""];
		if (verbFull) {
			const noun = parts.slice(1).join(" ");
			return truncateCp(`${verbFull} ${noun}`, ACTIVITY_MAX);
		}
	}

	const humanized = s.replace(/_/g, " ").trim();
	return truncateCp(humanized || raw, ACTIVITY_MAX);
}
