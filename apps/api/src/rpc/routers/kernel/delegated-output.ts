const EARLY_STOP_MARKER_RE = /\[Turn stopped early:\s*([^\]]*)\]/g;
const TECHNICAL_REPORT_RE =
	/\[technical-report\]\s*([\s\S]*?)\s*\[\/technical-report\]/g;
const PARTIAL_RESULT_HEADER_RE = /\[partial-result\]\s*(?:stopReason=[^\n]*)?/g;
const TRUNCATION_MARKER_RE = /\[(?:assistant|tool) result truncated\]/g;
const EMPTY_ASSISTANT_SENTINEL_RE = /^\s*empty_assistant_message\s*$/i;

/** The text without its technical block; every other marker is kept. */
export function stripTechnicalReport(text: string): string {
	return text.replace(new RegExp(TECHNICAL_REPORT_RE.source, "g"), "").trim();
}

/**
 * The engineer-facing part of a child's final report, which the runtime keeps
 * behind `[technical-report]` markers. `null` when the text carries none.
 */
export function extractTechnicalReport(
	text: string | null | undefined,
): string | null {
	if (!text) return null;
	const parts: string[] = [];
	for (const match of text.matchAll(
		new RegExp(TECHNICAL_REPORT_RE.source, "g"),
	)) {
		const body = match[1]?.trim();
		if (body) parts.push(body);
	}
	return parts.length ? parts.join("\n\n") : null;
}

/**
 * Remove every marker the runtime or the kernel injects into assistant text
 * so that what remains is what the tedi actually wrote.
 */
export function stripSyntheticMarkers(text: string): string {
	return text
		.replace(EARLY_STOP_MARKER_RE, "")
		.replace(TECHNICAL_REPORT_RE, "")
		.replace(PARTIAL_RESULT_HEADER_RE, "")
		.replace(TRUNCATION_MARKER_RE, "")
		.replace(EMPTY_ASSISTANT_SENTINEL_RE, "")
		.trim();
}

/** Whether assistant text carries anything beyond synthetic markers. */
export function hasDelegatedOutput(text: string | null | undefined): boolean {
	return typeof text === "string" && stripSyntheticMarkers(text).length > 0;
}

export type EarlyStopMarker = {
	/** Reason id inferred from the marker wording. */
	stopReason: string;
	/** The reason phrase without the runtime's trailing boilerplate or counters. */
	reason: string;
	steps: number | null;
};

/** Parse the runtime's `[Turn stopped early: <reason>. Partial results above; …]` notice. */
export function parseEarlyStopMarker(
	text: string | null | undefined,
): EarlyStopMarker | null {
	if (!text) return null;
	const match = new RegExp(EARLY_STOP_MARKER_RE.source).exec(text);
	if (!match?.[1]) return null;
	const full = match[1].trim();
	const raw = full
		.replace(/\.\s*Partial results above;.*$/is, "")
		.replace(/\.\s*$/, "")
		.trim();
	const stepsMatch =
		/\bover\s+(\d+)\s+steps?\b/i.exec(raw) ??
		/\((\d+)\/\d+\s+steps?\)/i.exec(raw);
	const steps = stepsMatch?.[1] ? Number.parseInt(stepsMatch[1], 10) : null;
	const reason = raw.replace(/\s*\([^)]*\)\s*$/, "").trim() || full;
	const stopReason = /input-token ceiling/i.test(reason)
		? "context_ceiling"
		: /provider-call ceiling/i.test(reason)
			? "step_ceiling"
			: /budget exhausted/i.test(reason)
				? "budget_exhausted"
				: /provider error/i.test(reason)
					? "provider_error"
					: "early_stop";
	return { stopReason, reason, steps: Number.isFinite(steps) ? steps : null };
}
