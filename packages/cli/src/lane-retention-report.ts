import type { RetentionReaders } from "./lane-retention-liveness";

/** Why the disk pressure pass left a run folder in place. */
export type HeldReason =
	| "live"
	| "protected"
	| "unsettled"
	| "error"
	| "deferred";

export interface HeldRunFolder {
	/** The runner's dispatcher folder name. */
	runner: string;
	name: string;
	reason: HeldReason;
	/** The protection, the receipt phase or the error. */
	detail?: string;
	bytes: number;
	/** Of `bytes`, what node_modules, dist and the like hold, once fully measured. */
	regenerableBytes?: number;
}

export interface RetentionReport {
	compactedDirs: number;
	compactedBytes: number;
	expiredRuns: number;
	expiredBytes: number;
	/** Temp folders of runner sessions whose run folder is gone. */
	sessionTempFolders: number;
	sessionTempBytes: number;
	restorePoints: number;
	restorePointsPruned: number;
	rotatedFiles: number;
	/** Allocated bytes freed by rotation. */
	rotatedBytes: number;
	archivesDeleted: number;
	archivesBytes: number;
	restoreDependenciesCompacted: number;
	unverifiedBackupDependencies: number;
	restorePointsBytes: number;
	dependencyCachePruned: number;
	dependencyCacheBytes: number;
	/** Old `refs/lane-evicted` already reachable from origin/main. */
	evictedRefsPruned: number;
	freeBefore: number;
	freeAfter: number;
	skipped?: "another cleanup is running" | "preflight cooldown";
	/** Set when free disk falls below the low watermark, until the high watermark is met. */
	pressure?: {
		freeBefore: number;
		freeAfter: number;
		target: number;
		expiredRuns: number;
		expiredBytes: number;
		/**
		 * Set when the target was not reached: every run folder the pass
		 * kept, largest first. `heldPartial` means measuring stopped early and
		 * the bytes are a lower bound.
		 */
		held?: HeldRunFolder[];
		heldPartial?: boolean;
	};
	/** Folders left for the next pass because the time budget ran out. */
	deferred: number;
	protectedRuns: string[];
	errors: string[];
}

export interface RetentionOptions {
	readers?: RetentionReaders;
	env?: NodeJS.ProcessEnv;
	configDir?: string;
	now?: number;
	/** False plans only: nothing is moved or deleted. */
	apply?: boolean;
	mode?: "cache-only" | "preflight";
	continuePressure?: boolean;
	/** Per-checkout liveness probe; defaults to the dispatcher's own. */
	inUseCheckout?: (destination: string) => boolean | Promise<boolean>;
	/** Free bytes on the disk holding `path`; defaults to statfs. */
	freeDiskBytes?: (path: string) => number;
	/**
	 * Epoch ms after which no new folder is started; the rest is counted as
	 * deferred. A folder already started finishes.
	 */
	deadline?: number;
	/** Called with the step the pass is starting, for progress logs. */
	progress?: (step: string) => void;
	/**
	 * Whether to measure the run folders a pass that missed its pressure
	 * target kept; a caller that would not log them skips the walk.
	 */
	measureHeld?: (pressure: NonNullable<RetentionReport["pressure"]>) => boolean;
}
