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
import { workPrincipalTooltip } from "@/lib/work-display";
import type { PrincipalNames } from "./work-item-status";

type WorkEventRow = {
	payload?: Record<string, unknown>;
	id: string;
	eventType: string;
	actorType: string;
	actorId: string;
	occurredAt: string;
};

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
	const eventActorName = (type: string, id: string) =>
		workPrincipalTooltip(type, id, principalNames);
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
			description="Lifecycle changes recorded for this Work Item, newest first."
			empty="No lifecycle events recorded."
		>
			{events.length
				? events.map((event) => (
						<li className="flex min-w-0 items-start gap-3" key={event.id}>
							<WorkActorAvatar
								actor={workActorReference(event.actorType, event.actorId)}
								name={eventActorName(event.actorType, event.actorId)}
							/>
							<div className="grid min-w-0 flex-1 gap-0.5">
								<Text>
									{sentenceCase(event.eventType.replaceAll(".", "_"))}
								</Text>
								<WorkProposalVerdictEventDetails payload={event.payload} />
								{filingUndoItem && move && event.id === undoEventId ? (
									<WorkItemFilingUndo
										item={filingUndoItem}
										restoreProjectId={move.from}
									/>
								) : null}
								{event.payload &&
								isRecord(event.payload.priority) &&
								typeof event.payload.priority.to === "string" ? (
									<Text>
										Priority: {String(event.payload.priority.from ?? "unset")} →{" "}
										{event.payload.priority.to}
									</Text>
								) : null}
								<Text role="label" tone="secondary">
									{eventActorName(event.actorType, event.actorId)} ·{" "}
									<time
										dateTime={event.occurredAt}
										title={absoluteTime(event.occurredAt)}
									>
										{absoluteTime(event.occurredAt)}
									</time>
								</Text>
							</div>
						</li>
					))
				: undefined}
		</SectionCollection>
	);
}
