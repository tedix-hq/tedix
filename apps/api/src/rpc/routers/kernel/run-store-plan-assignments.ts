import {
	type TediRuntimeEventKind,
	TediRuntimeEventKindSchema,
} from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	approvedHomePlanStatus,
	planAssignmentStatusFromChildStatus,
} from "./home-plan";
import {
	childRunStatusFromSummary,
	childRunStatusKeyForAssignment,
	latestIso,
} from "./runtime-shared";

export type ReconciledHomePlanAssignment = {
	assignment: HomePlan["assignments"][number];
	latestEventAt: string | null;
	latestEventKind: TediRuntimeEventKind | undefined;
	preview: string | null;
	previousStatus: HomePlan["assignments"][number]["status"];
	status: HomePlan["assignments"][number]["status"];
	terminalAt: string | null;
};

export function reconcileHomePlanWithChildStatuses(
	plan: HomePlan,
	childRunStatuses: Map<string, Record<string, unknown>>,
): {
	changed: boolean;
	eventCount: number;
	latestEventAt: string | null;
	latestEventKind: TediRuntimeEventKind | undefined;
	plan: HomePlan;
	preview: string | null;
	terminalAssignments: ReconciledHomePlanAssignment[];
	terminalAt: string | null;
} {
	let changed = false;
	let eventCount = 0;
	const terminalAssignments: ReconciledHomePlanAssignment[] = [];
	const latestEventAts: string[] = [];
	const terminalAts: string[] = [];
	let latestEventKind: TediRuntimeEventKind | undefined;
	let preview: string | null = null;
	const assignments = plan.assignments.map((assignment) => {
		const key = childRunStatusKeyForAssignment(assignment);
		const childRunStatus = key ? childRunStatuses.get(key) : undefined;
		if (!childRunStatus) return assignment;
		const childStatus = childRunStatusFromSummary(childRunStatus);
		const nextStatus = planAssignmentStatusFromChildStatus(childStatus);
		const childEventCount =
			typeof childRunStatus.childRunEventCount === "number"
				? childRunStatus.childRunEventCount
				: 1;
		eventCount += childEventCount;
		const childLatestEventAt =
			typeof childRunStatus.childRunLatestEventAt === "string"
				? childRunStatus.childRunLatestEventAt
				: null;
		const childTerminalAt =
			typeof childRunStatus.childRunTerminalAt === "string"
				? childRunStatus.childRunTerminalAt
				: null;
		const childPreview =
			typeof childRunStatus.childRunPreview === "string"
				? childRunStatus.childRunPreview
				: null;
		const parsedEventKind =
			typeof childRunStatus.childRunLatestEventKind === "string"
				? TediRuntimeEventKindSchema.safeParse(
						childRunStatus.childRunLatestEventKind,
					)
				: null;
		if (childLatestEventAt) latestEventAts.push(childLatestEventAt);
		if (childTerminalAt) terminalAts.push(childTerminalAt);
		if (!preview && childPreview) preview = childPreview;
		if (!latestEventKind && parsedEventKind?.success) {
			latestEventKind = parsedEventKind.data;
		}
		const nextAssignment = {
			...assignment,
			error:
				nextStatus === "failed"
					? (childPreview ?? assignment.error ?? null)
					: (assignment.error ?? null),
			status: nextStatus,
		};
		const changedAssignment =
			assignment.status !== nextStatus ||
			(nextStatus === "failed" && nextAssignment.error !== assignment.error);
		if (changedAssignment) changed = true;
		if (
			["completed", "failed", "canceled"].includes(nextStatus) &&
			assignment.status !== nextStatus
		) {
			terminalAssignments.push({
				assignment: nextAssignment,
				latestEventAt: childLatestEventAt,
				latestEventKind: parsedEventKind?.success
					? parsedEventKind.data
					: undefined,
				preview: childPreview,
				previousStatus: assignment.status,
				status: nextStatus,
				terminalAt: childTerminalAt,
			});
		}
		return nextAssignment;
	});
	const nextPlan: HomePlan = {
		...plan,
		assignments,
		attentionRoutes: plan.attentionRoutes.map((route) => {
			const matching = assignments.find(
				(assignment) => assignment.ownerTediId === route.ownerTediId,
			);
			if (!matching) return route;
			const outcome =
				matching.status === "completed"
					? "completed"
					: matching.status === "canceled"
						? "rejected"
						: ["running", "queued"].includes(matching.status)
							? "dispatched"
							: route.outcome;
			return outcome === route.outcome ? route : { ...route, outcome };
		}),
	};
	nextPlan.status = approvedHomePlanStatus(nextPlan);
	if (nextPlan.status !== plan.status) changed = true;
	return {
		changed,
		eventCount,
		latestEventAt: latestIso(latestEventAts),
		latestEventKind,
		plan: nextPlan,
		preview,
		terminalAssignments,
		terminalAt: latestIso(terminalAts),
	};
}
