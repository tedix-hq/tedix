import type { Source } from "@tedix/db/schema/catalog";

export type SyncType = "full" | "incremental" | "upload" | "r2";

export interface CatalogSyncWorkflowParams {
	/** Sync mode */
	syncType: SyncType;
	searchOnly?: boolean;
	/** R2 path to JSON file or folder (for r2 mode) */
	r2Path?: string;
	/** Live source dispatch for full syncs */
	source?: "claude" | "snapshot";
	snapshotKey?: string;
	snapshotFeed?: string;
	snapshotUpstreamUrl?: string;
	snapshotExpression?: string;
	snapshotProvenanceKey?: string;
	snapshotRemovalSources?: Source[];
	snapshotOwner?: string;
	snapshotInputHash?: string;
	/** For upload mode: pre-fetched JSON data */
	data?: Record<string, unknown>;
	/** Sync log ID (created before workflow starts) */
	syncLogId: string;
}

// Keep partial input results available to the failure log if a later step throws.
export interface CatalogSyncProgress {
	totalAppsDiscovered: number;
	totalInserted: number;
	totalUpdated: number;
	totalFailed: number;
	filesProcessed: string[];
	sourcesProcessed: Source[];
	allErrors: string[];
	sourceAppIds: Map<Source, string[]>;
}
