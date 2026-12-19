/**
 * Key the artifact on its run so retries reuse the same row and a trace can
 * reference it without a lookup. The v2 ID distinguishes private content from
 * legacy URI-only claims for the same run.
 */
export function turnSummaryArtifactId(runId: string): string {
	return `${runId}:artifact:v2:turn_summary`;
}
