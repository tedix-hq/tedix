// Emitted by the tedi-runtime DO when cron governance auto-acts (an expired job
// is cancelled at fire time, or a fire is budget-suppressed). Written to
// RUNTIME_ANALYTICS so the action is queryable and never silent — console lines
// alone get tail-sampled away.
export const CRON_GOVERNANCE_ANALYTICS_BLOB_ORDER = [
	"eventType", // always "cron_governance"
	"action", // "expired_cancelled" | "budget_suppressed"
	"tediId",
	"jobName",
	"scheduleId",
] as const;
export const CRON_GOVERNANCE_ANALYTICS_DOUBLE_ORDER = [
	"durationMs", // expiredByMs or remaining budget-suppression window
	"usedTokens",
	"tokenLimit",
	"remainingTokens",
	"usedMessages",
	"messageLimit",
	"remainingMessages",
] as const;
export interface CronGovernanceAnalyticsDataPointEvent {
	action: "expired_cancelled" | "budget_suppressed";
	tediId?: string;
	jobName?: string;
	scheduleId?: string;
	expiredByMs?: number;
	suppressedForMs?: number;
	usedTokens?: number;
	tokenLimit?: number;
	remainingTokens?: number;
	usedMessages?: number;
	messageLimit?: number;
	remainingMessages?: number;
}
export function buildCronGovernanceAnalyticsDataPoint(
	event: CronGovernanceAnalyticsDataPointEvent,
): { blobs: string[]; doubles: number[]; indexes: string[] } {
	return {
		blobs: [
			"cron_governance",
			event.action,
			event.tediId || "",
			event.jobName || "",
			event.scheduleId || "",
		],
		doubles: [
			event.expiredByMs ?? event.suppressedForMs ?? 0,
			event.usedTokens ?? 0,
			event.tokenLimit ?? 0,
			event.remainingTokens ?? 0,
			event.usedMessages ?? 0,
			event.messageLimit ?? 0,
			event.remainingMessages ?? 0,
		],
		indexes: [event.tediId || "unknown"],
	};
}
