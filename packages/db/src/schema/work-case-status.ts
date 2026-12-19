export const WORK_CASE_STAGE_VALUES = [
	"investigating",
	"planning",
	"executing",
	"monitoring",
	"closed",
] as const;
export type WorkCaseStage = (typeof WORK_CASE_STAGE_VALUES)[number];

export const WORK_HEALTH_STATUS_VALUES = [
	"on_track",
	"at_risk",
	"off_track",
	"paused",
] as const;
export type WorkHealthStatus = (typeof WORK_HEALTH_STATUS_VALUES)[number];
