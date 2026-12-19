/** Prefix of a planner decline detail; a {@link PlannerDeclineCode} follows. */
const PLANNER_DECLINED_PREFIX = "Argument planner declined the selected tool: ";

export const PLANNER_DECLINE_CODES = [
	"multiple_writes",
	"missing_destination",
	"missing_content",
	"other",
] as const;
/** Why the planner returned NONE, as a closed code the operator message maps. */
type PlannerDeclineCode = (typeof PLANNER_DECLINE_CODES)[number];

export function formatPlannerDecline(
	code: PlannerDeclineCode | null,
	reasoning: string | null,
): string {
	const detail = `${PLANNER_DECLINED_PREFIX}${code ?? "other"}`;
	const reason = reasoning?.trim().slice(0, 160);
	return reason ? `${detail}: ${reason}` : detail;
}

/** The decline code at the start of a planner decline detail. */
export function plannerDeclineCodeFrom(
	detail: string | undefined,
): PlannerDeclineCode | null {
	if (!detail?.startsWith(PLANNER_DECLINED_PREFIX)) return null;
	const code = detail.slice(PLANNER_DECLINED_PREFIX.length).split(":")[0];
	return PLANNER_DECLINE_CODES.find((entry) => entry === code) ?? null;
}
