import type { ToolOutcomeFilter } from "@/lib/tool-events";

export const OUTCOME_FILTERS = [
	{ id: "all", label: "All" },
	{ id: "success", label: "Succeeded" },
	{ id: "failure", label: "Failed" },
] as const satisfies readonly { id: ToolOutcomeFilter; label: string }[];

/** Matching event rows rendered before the remainder becomes a count. */
export const EVENT_ROWS_LIMIT = 40;
