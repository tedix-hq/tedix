export interface ScorecardScope {
	orgId: string;
	projectId?: string;
	projectIds?: string[];
	viewerUserId?: string;
	since: string;
	now: string;
}

export const SCORECARD_READ_CHUNK = 500;

export const nullableNumber = (value: unknown): number | null => {
	if (value === null || value === undefined || value === "") return null;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) ? parsed : null;
};
