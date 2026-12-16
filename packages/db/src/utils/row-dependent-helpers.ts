export const OPEN_WORK_DISPOSITIONS = ["proposed", "accepted"] as const;
export const LIVE_EXECUTION_STATES = [
	"queued",
	"awaiting_approval",
	"running",
	"paused",
] as const;

export function countLabel(
	count: number,
	singular: string,
	plural?: string,
): string {
	return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}
