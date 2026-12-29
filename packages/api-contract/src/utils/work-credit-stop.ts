/** The stable marker inside both current and older delegation failure summaries. */
export const CREDIT_STOP_MARKER = "(monthly_credit_limit_reached)";
export const WORK_CREDIT_STOP_REASON =
	"There aren’t enough Tedix credits left for this task.";

export function isWorkCreditStop(attempt?: {
	executorType: string;
	runtimeState?: string;
	summary?: string | null;
}) {
	return (
		attempt?.executorType === "tedi" &&
		attempt.runtimeState === "failed" &&
		attempt.summary?.includes(CREDIT_STOP_MARKER) === true
	);
}
