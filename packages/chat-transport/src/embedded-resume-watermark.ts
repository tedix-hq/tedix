import type { ResumeWatermarkStore } from "./resume-watermark";

/** NUL separates the scope and request ID and cannot occur in either. */
export function embeddedResumeWatermarkKey(
	scope: string,
	clientRequestId: string,
): string {
	return `${scope}\u0000${clientRequestId}`;
}

/**
 * Retains the last fully delivered frame ID across stream invocations for the
 * same turn. By default, each client has its own store, scoped to the session
 * it gets credentials for. For a shared store, use a scope that identifies the
 * tenant, subject, and conversation so one turn cannot seed another.
 *
 * The server rejects a cursor outside the run derived from its own authority;
 * the client then drops that seed and opens the stream without it.
 */
export type EmbeddedResumeOptions =
	| {
			resumeWatermarks: ResumeWatermarkStore<string>;
			resumeScope: string;
	  }
	| { resumeWatermarks?: undefined; resumeScope?: undefined };
