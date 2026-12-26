/** Counts of one page of saved Code Mode results; see the MCP Worker's RPC. */
export interface SavedResultCounts {
	filesRead: number;
	/** Files that name a billing read. */
	rows: number;
	/** Files that also quote its answer. */
	quoting: number;
	/** Files that name a read and are too long to judge. */
	skipped: number;
	failed: number;
	next: string | null;
}

export interface SavedResultsRpc {
	countSavedResults(cursor?: string): Promise<SavedResultCounts>;
}
