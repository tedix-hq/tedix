/** Counts stop here; callers show "N+" when `capped`. */
export const FINDING_COUNT_CAP = 500;
export const FINDING_SAMPLE_LIMIT = 5;

export type MemoryFindingKind =
	| "unused"
	| "stale_in_use"
	| "duplicate"
	| "contradiction"
	| "orphan";

export interface MemoryFindingSample {
	factId: string;
	tediId: string | null;
	text: string;
	detail: string;
	confidence: number;
	source: string | null;
	sourceUrl: string | null;
	sourceSessionId: string | null;
	reviewStatus: string | null;
	createdAt: string | null;
	lastVerifiedAt: string | null;
	lastAccessedAt: string | null;
}

export interface MemoryFinding {
	kind: MemoryFindingKind;
	count: number;
	capped: boolean;
	samples: MemoryFindingSample[];
}

export interface MemoryHealthFindingsResult {
	checkedAt: string;
	unusedDays: number;
	staleDays: number;
	orphanWindow: number;
	findings: MemoryFinding[];
	/** What "unused" meant here, including the read-tracking caveat. */
	note: string;
}

export interface MemoryHealthFindingsOptions {
	now?: Date;
	unusedDays?: number;
	staleDays?: number;
}

type SampleRow = Omit<MemoryFindingSample, "detail">;

export function toSample(row: SampleRow, detail: string): MemoryFindingSample {
	return {
		factId: row.factId,
		tediId: row.tediId,
		text: row.text,
		detail,
		confidence: row.confidence,
		source: row.source,
		sourceUrl: row.sourceUrl,
		sourceSessionId: row.sourceSessionId,
		reviewStatus: row.reviewStatus,
		createdAt: row.createdAt,
		lastVerifiedAt: row.lastVerifiedAt,
		lastAccessedAt: row.lastAccessedAt,
	};
}

export function finish(
	kind: MemoryFindingKind,
	counts: number[],
	samples: MemoryFindingSample[],
): MemoryFinding {
	const total = counts.reduce((sum, n) => sum + n, 0);
	return {
		kind,
		count: Math.min(total, FINDING_COUNT_CAP),
		capped: total > FINDING_COUNT_CAP,
		samples: samples.slice(0, FINDING_SAMPLE_LIMIT),
	};
}
