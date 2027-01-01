import { TaskDatesMovedSchema } from "@tedix/api-contract/schemas/workspace-unread";
import { repeatText, taskRepeat } from "@tedix/api-contract/utils/task-repeat";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ComponentProps } from "react";
import { SectionCollection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { WorkActorAvatar } from "@/components/work-actor-avatar";
import { WorkItemFilingUndo } from "@/components/work-item-filing-undo";
import { WorkProposalVerdictEventDetails } from "@/components/work-proposal-verdict";
import { sentenceCase, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { workActorReference } from "@/lib/work-actor";
import { workDatesMoved } from "@/lib/work-detail";
import { workOwnerLabel, workPrincipalTooltip } from "@/lib/work-display";
import type { PrincipalNames } from "./work-item-status";

type WorkEventRow = {
	payload?: Record<string, unknown>;
	id: string;
	eventType: string;
	actorType: string;
	actorId: string;
	occurredAt: string;
};

const EVENT_LABELS: Record<string, string> = {
	"admission.task_contract": "Instructions saved for the next run",
	"attempt.started": "Run started",
	"attempt.settled": "Run ended",
	"attempt.expired": "Run stopped responding",
	"attempt.paused": "Run paused",
	"attempt.resumed": "Run resumed",
	"work.created": "Created",
	"work.accepted": "Accepted",
	"work.assigned": "Assignment changed",
	"work.specification_updated": "Details changed",
	"work.repeat_handoff_confirmed": "Repeat handoff confirmed",
	"work.completed": "Completed",
	"work.archived": "Archived",
	"work.restored": "Restored from archive",
	"work.cancelled": "Cancelled",
	"work.reopened": "Reopened",
	"work.handed_in": "Result handed in",
	"work.hand_in_sent_back": "Sent back for changes",
	"work.went_live": "The change went live",
	"work.check_observed": "Check result recorded",
	"work.parent_changed": "Larger task changed",
	"work.case_detached": "Removed from a work group",
	"work.filing_restored": "Project change undone",
	"work.proposal_held": "Proposal put on hold",
	"work.proposal_restored": "Proposal opened again",
	"work.proposal_reversed": "Decision on the proposal undone",
};

function movedDates(payload: WorkEventRow["payload"]): string[] {
	const dates = TaskDatesMovedSchema.safeParse(payload?.dates);
	return dates.success ? workDatesMoved(dates.data).map(sentenceCase) : [];
}

function repeatChange(payload: WorkEventRow["payload"]): string | null {
	if (!isRecord(payload?.planning)) return null;
	const { repeats: change, repeatsPaused: pause } = payload.planning;
	if (!isRecord(change))
		return isRecord(pause)
			? pause.to === true
				? "Repeating paused"
				: "Repeating resumed"
			: null;
	const repeat = taskRepeat({ repeats: change.to });
	return repeat ? `Repeats: ${repeatText(repeat)}` : "Stopped repeating";
}

function ownerChangeLabel(
	payload: WorkEventRow["payload"],
	names: PrincipalNames | undefined,
): string | null {
	const change = payload?.ownerChange;
	if (!isRecord(change) || !isRecord(change.from) || !isRecord(change.to))
		return null;
	const label = ({ id, type }: Record<string, unknown>) =>
		workOwnerLabel(
			typeof type === "string" ? type : null,
			typeof id === "string" ? id : null,
			names,
		);
	const from = label(change.from);
	const to = label(change.to);
	return from && to
		? `Accountable owner changed from ${from} to ${to}`
		: "Accountable owner changed";
}

/** An event in the words the task page uses; unknown ones keep their name. */
export function workEventLabel(eventType: string): string {
	return (
		EVENT_LABELS[eventType] ??
		sentenceCase(eventType.replace(/^work\./, "").replaceAll(".", "_"))
	);
}

/** Lifecycle events, newest first; the newest move is undoable while it still applies. */
export function WorkHistory({
	events,
	filingUndoItem,
	principalNames,
}: {
	events: WorkEventRow[];
	/** Set when the viewer may undo a filing change now (owner/admin, open Work, no live run). */
	filingUndoItem?: ComponentProps<typeof WorkItemFilingUndo>["item"] & {
		projectId: string | null;
	};
	principalNames?: PrincipalNames;
}) {
	useOsFormattingPreferences();
	// Only the newest project move can be undone, and only while the item still
	// sits where that move put it; events arrive newest first.
	const newestMove = events.find(
		(event) =>
			event.eventType === "work.specification_updated" &&
			isRecord(event.payload?.projectMove),
	);
	const move = newestMove?.payload?.projectMove as
		| { from: string | null; to: string | null }
		| undefined;
	const undoEventId =
		filingUndoItem && move && move.to === filingUndoItem.projectId
			? newestMove?.id
			: undefined;
	return (
		<SectionCollection
			title="History"
			description="What changed on this task, newest first."
			empty="Nothing has changed yet."
		>
			{events.length
				? events.map((event) => {
						const ownerChange = ownerChangeLabel(event.payload, principalNames);
						const actorName =
							ownerChange && event.actorType === "user"
								? (principalNames?.get(`user:${event.actorId}`) ?? "Editor")
								: workPrincipalTooltip(
										event.actorType,
										event.actorId,
										principalNames,
									);
						return (
							<li className="flex min-w-0 items-start gap-3" key={event.id}>
								<WorkActorAvatar
									actor={workActorReference(event.actorType, event.actorId)}
									name={actorName}
								/>
								<div className="grid min-w-0 flex-1 gap-0.5">
									<Text>{workEventLabel(event.eventType)}</Text>
									<WorkProposalVerdictEventDetails payload={event.payload} />
									{filingUndoItem && move && event.id === undoEventId ? (
										<WorkItemFilingUndo
											item={filingUndoItem}
											restoreProjectId={move.from}
										/>
									) : null}
									{ownerChange && <Text>{ownerChange}</Text>}
									{movedDates(event.payload).map((line) => (
										<Text key={line}>{line}</Text>
									))}
									{repeatChange(event.payload) ? (
										<Text>{repeatChange(event.payload)}</Text>
									) : null}
									{event.payload &&
									isRecord(event.payload.priority) &&
									typeof event.payload.priority.from === "string" &&
									typeof event.payload.priority.to === "string" ? (
										<Text>
											Priority changed from {event.payload.priority.from} to{" "}
											{event.payload.priority.to}
										</Text>
									) : null}
									<Text role="label" tone="secondary">
										{actorName} ·{" "}
										<time
											dateTime={event.occurredAt}
											title={absoluteTime(event.occurredAt)}
										>
											{absoluteTime(event.occurredAt)}
										</time>
									</Text>
								</div>
							</li>
						);
					})
				: undefined}
		</SectionCollection>
	);
}
