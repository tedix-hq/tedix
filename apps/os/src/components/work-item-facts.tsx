import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import type { GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import { Link } from "@/components/kumo/link";
import { DetailFact, DetailFacts } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import { workspaceDetailQueryOptions } from "@/lib/query-options/workspaces";
import {
	describedDoneWhen,
	plainWorkText,
	taskWorkspaceId,
	workDate,
	workDue,
	workReminders,
	workStartDay,
} from "@/lib/work-detail";
import { workDoerName, workTediId } from "@/lib/work-display";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OS_COPY } from "@/shared/os-copy";
import { useTaskTedis } from "./task-tedi-choice";
import { useTediModelLine } from "./tedi-model-line";
import { attemptOutcomeLabel } from "./work-item-attempts";
import { WorkItemOwnerEditor } from "./work-item-owner-editor";
import { WorkItemRepeat } from "./work-item-repeat";
import { type PrincipalNames, workOwnerName } from "./work-item-status";

/** Key facts beside every tab: what a person checks before acting. */
export function WorkItemFacts({
	item,
	detail,
	principalNames,
	nextStep,
	latestAttempt,
}: {
	item: WorkItem;
	detail: GetWorkItemResult;
	principalNames: PrincipalNames;
	nextStep?: string;
	latestAttempt?: {
		attemptNumber: number;
		outcome: string | null;
		runtimeState: string;
		executorType: string;
		executorId: string | null;
	};
}) {
	const workspaceId = taskWorkspaceId(item.sourceIntentId);
	const workspace = useQuery({
		...workspaceDetailQueryOptions(workspaceId ?? ""),
		enabled: Boolean(workspaceId),
		retry: false,
	});
	const parent = useQuery({
		...workItemDetailQueryOptions(item.parentWorkItemId ?? ""),
		enabled: Boolean(item.parentWorkItemId),
	}).data?.workItem;
	const role = useOsOperationalContext().data?.authority?.role;
	const doneWhen = describedDoneWhen(item);
	const dueOn = item.dueDate;
	const reminders = workReminders(item.metadata, item.description ?? "");
	const mayAccept = role === "owner" || role === "admin";
	const proposedToTedi =
		item.disposition === "proposed" && item.executorType === "tedi";
	const taskTedis = useTaskTedis(proposedToTedi && mayAccept).data;
	const tediId =
		workTediId(item, latestAttempt) ??
		(proposedToTedi && mayAccept ? (taskTedis?.defaultTediId ?? null) : null);
	const executor =
		(proposedToTedi &&
			taskTedis?.data.find((tedi) => tedi.id === tediId)?.name) ||
		workDoerName(item, principalNames, latestAttempt);
	const modelLine = useTediModelLine(
		item.disposition !== "completed" && item.disposition !== "cancelled"
			? tediId
			: null,
	);
	return (
		<DetailFacts>
			<DetailFact label={OS_COPY.work.workspace}>
				{workspace.isSuccess ? (
					<Link
						variant="record"
						className="tap-target-y"
						href={`/workspace/${workspace.data.workspace.id}`}
					>
						{workspace.data.workspace.name}
					</Link>
				) : (
					<Text as="span" tone="secondary">
						{!workspaceId
							? OS_COPY.work.noWorkspace
							: workspace.isPending
								? OS_COPY.work.workspaceLoading
								: OS_COPY.work.workspaceUnavailable}
					</Text>
				)}
			</DetailFact>
			<DetailFact label={germanCopy("Done when", "Erledigt, wenn")}>
				{doneWhen ? (
					<span className="line-clamp-6" title={doneWhen}>
						{doneWhen}
					</span>
				) : (
					<Text as="span" tone="secondary">
						Not described yet
					</Text>
				)}
			</DetailFact>
			<DetailFact label={OS_COPY.work.owner}>
				{workOwnerName(
					item.accountableOwnerType,
					item.accountableOwnerId,
					principalNames,
				)}
				<WorkItemOwnerEditor key={`${item.id}:${item.version}`} item={item} />
			</DetailFact>
			<DetailFact label={germanCopy("Who does it", "Wer sie erledigt")}>
				{executor ?? (
					<Text as="span" tone="secondary">
						{OS_COPY.work.unassigned}
					</Text>
				)}
				{modelLine ? (
					<Text as="span" tone="secondary" className="block">
						Does this task with {modelLine}
					</Text>
				) : null}
				{tediId ? (
					<span className="block">
						<Link
							variant="record"
							className="tap-target-y"
							href={`/team/${tediId}/authority`}
						>
							See what it may do
						</Link>
					</span>
				) : proposedToTedi && role && !mayAccept ? (
					<Text as="span" tone="secondary" className="block">
						The owner or admin who accepts the task sees which tedi does it and
						can choose another.
					</Text>
				) : null}
			</DetailFact>
			<DetailFact label={OS_COPY.work.project}>
				{detail.project ? (
					<Link
						variant="record"
						className="tap-target-y"
						href={`/work/projects/${detail.project.id}`}
					>
						{detail.project.name}
					</Link>
				) : (
					<Text as="span" tone="secondary">
						{OS_COPY.work.noProject}
					</Text>
				)}
			</DetailFact>
			{item.parentWorkItemId ? (
				<DetailFact label={OS_COPY.work.relations.parent}>
					<Link
						variant="record"
						className="tap-target-y"
						href={`/work/items/${item.parentWorkItemId}`}
					>
						{parent ? plainWorkText(parent.title) : "Open the larger task"}
					</Link>
				</DetailFact>
			) : null}
			{detail.epics?.length ? (
				<DetailFact label={germanCopy("Work groups", "Aufgabengruppen")}>
					<span className="flex flex-wrap gap-x-3 gap-y-1">
						{detail.epics.map((epic) => (
							<Link
								key={epic.id}
								variant="record"
								className="tap-target-y"
								href={`/work/cases/${epic.id}`}
							>
								{epic.title}
							</Link>
						))}
					</span>
				</DetailFact>
			) : null}
			<DetailFact label={OS_COPY.work.due}>
				{dueOn ? (
					<time dateTime={dueOn}>
						{workDate(dueOn)} · {workDue(dueOn)}
					</time>
				) : (
					<Text as="span" tone="secondary">
						{OS_COPY.work.noDue}
					</Text>
				)}
			</DetailFact>
			<WorkItemRepeat
				item={item}
				maySkip={detail.canMoveDates === true}
				mayEnd={detail.canSetRepeat ?? mayAccept}
			/>
			{/* A tedi's repeating task starts on its due day. */}
			{item.startAt && !tediRepeat(item) ? (
				<DetailFact label="Starts">
					<time dateTime={item.startAt}>
						{workDate(workStartDay(item.startAt))}
					</time>
				</DetailFact>
			) : null}
			{item.deadline ? (
				<DetailFact label="Deadline">
					<time dateTime={item.deadline}>
						{workDate(item.deadline)} · {workDue(item.deadline)}
					</time>
				</DetailFact>
			) : null}
			{nextStep ? (
				<DetailFact label={OS_COPY.work.nextStep}>
					<span className="line-clamp-4">{plainWorkText(nextStep)}</span>
				</DetailFact>
			) : null}
			{reminders.length ? (
				<DetailFact label={OS_COPY.work.reminders}>
					{reminders.join(" · ")}
				</DetailFact>
			) : null}
			{latestAttempt ? (
				<DetailFact label={germanCopy("Latest run", "Letzte Ausführung")}>
					Run {latestAttempt.attemptNumber} ·{" "}
					{attemptOutcomeLabel(latestAttempt)}
				</DetailFact>
			) : null}
		</DetailFacts>
	);
}
