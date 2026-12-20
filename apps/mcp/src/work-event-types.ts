import type {
	MACHINE_COMMAND_ENDED_EVENT,
	WORK_STATE_CHANGED_EVENT,
} from "@tedix/api-contract/schemas/mcp-events";
import type { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";

export const WORK_ITEM_CREATED_EVENT = "work.item.created";
export const WORK_ITEM_ASSIGNED_EVENT = "work.item.assigned";
export const WORK_ITEM_CLOSED_EVENT = "work.item.closed";
export const WORK_APPROVAL_REQUESTED_EVENT = "work.approval.requested";
export const WORK_ITEM_COMMENTED_EVENT = "work.item.commented";
export const WORK_INTERACTION_REQUESTED_EVENT = "work.interaction.requested";
export const LANE_REQUESTED_EVENT = "lane.requested";
export const SKILL_RUN_FAILED_EVENT = "skill.run.failed";
export const HOME_RUN_FINISHED_EVENT = "home.run.finished";

export const WORK_LIFECYCLE_EVENTS = {
	[WORK_ITEM_CREATED_EVENT]: { kind: "created", prefix: "wic1" },
	[WORK_ITEM_ASSIGNED_EVENT]: { kind: "assigned", prefix: "wia1" },
	[WORK_ITEM_CLOSED_EVENT]: { kind: "closed", prefix: "wcl1" },
} as const;
type WorkLifecycleEventName = keyof typeof WORK_LIFECYCLE_EVENTS;

export function isWorkLifecycleEvent(
	name: string,
): name is WorkLifecycleEventName {
	return Object.hasOwn(WORK_LIFECYCLE_EVENTS, name);
}

export type PollableEventName =
	| typeof HOME_RUN_FINISHED_EVENT
	| typeof MACHINE_COMMAND_ENDED_EVENT
	| typeof INTERACTION_REPLY_EVENT
	| typeof WORK_STATE_CHANGED_EVENT
	| WorkLifecycleEventName
	| typeof WORK_APPROVAL_REQUESTED_EVENT
	| typeof WORK_ITEM_COMMENTED_EVENT
	| typeof WORK_INTERACTION_REQUESTED_EVENT
	| typeof LANE_REQUESTED_EVENT
	| typeof SKILL_RUN_FAILED_EVENT;
