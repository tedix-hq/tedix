import { packageManagerCacheDir, shellSingleQuote } from "./shared";

/** Metadata from the already governed dispatch, never a new authority grant. */
export function withWorkstationCommitProvenance(
	command: string,
	context: { workItemId: string | null; kernelRunId: string | null },
): string {
	// Clear both variables on unbound commands: the launching shell may belong to another run.
	return [
		`export BUN_INSTALL_CACHE_DIR=${shellSingleQuote(packageManagerCacheDir("bun"))}`,
		`export TEDIX_COMMIT_WORK_ITEM=${shellSingleQuote(context.workItemId ?? "")}`,
		`export TEDIX_COMMIT_AGENT_SESSION=${shellSingleQuote(context.workItemId && context.kernelRunId ? `kernel:${context.kernelRunId}` : "")}`,
		command,
	].join("\n");
}
