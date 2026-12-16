import type { HomeRunSummary } from "./home-payload";

export type TerminalOutput = Pick<Console, "log" | "error">;

export function routeKind(summary: HomeRunSummary): string | undefined {
	const routeKind = summary.kernelRoute?.routeKind;
	return typeof routeKind === "string" ? routeKind : undefined;
}

/**
 * The answer text a summary is responsible for showing.
 *
 * A child preview/result is newer than the parent's pre-dispatch ack. Prefer it
 * so approval cannot resurrect stale "not dispatched yet" copy.
 */
export function summaryAnswerText(summary: HomeRunSummary): string {
	return (
		(summary.childRunId && summary.childRunPreview
			? summary.childRunPreview
			: summary.assistantText || summary.childRunPreview) ?? ""
	);
}

/**
 * The part of the answer that is NOT already in the terminal's scrollback.
 *
 * The CLI's live region promotes stable blocks into scrollback while the run is
 * in flight and reports the prefix it committed. A committed line is immutable,
 * so the summary prints only what is left. A prefix that no longer matches the
 * canonical answer is ignored outright: the canonical message is the source of
 * truth and reprints in full rather than being silently truncated.
 */
export function unrenderedAnswerText(summary: HomeRunSummary): string {
	const text = summaryAnswerText(summary);
	const rendered = summary.renderedAnswerPrefix;
	if (!rendered || !text.startsWith(rendered)) return text;
	return text.slice(rendered.length).trim() ? text.slice(rendered.length) : "";
}
