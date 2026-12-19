import type { WorkItemDisposition } from "../../schema/work-item-enums";

/** A `blocks` edge stops gating when its blocker is completed or cancelled. */
export const TERMINAL_DISPOSITIONS: WorkItemDisposition[] = [
	"completed",
	"cancelled",
];

/** IN() chunk size that leaves room for other bindings under D1's 100-parameter cap. */
export const ORG_GRAPH_IN_LIST_CHUNK = 50;
