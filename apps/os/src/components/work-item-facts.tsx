import { useQuery } from "@tanstack/react-query";
import type { GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Link } from "@/components/kumo/link";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
} from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import {
	plainWorkText,
	workDate,
	workDue,
	workReminders,
} from "@/lib/work-detail";
import { workPrincipalTooltip } from "@/lib/work-display";
import { OS_COPY } from "@/shared/os-copy";
import { useTediModelLine } from "./tedi-model-line";
import { attemptOutcomeLabel } from "./work-item-attempts";
import { WorkItemOwnerEditor } from "./work-item-owner-editor";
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
	nextStep: string;
	latestAttempt?: {
		id: string;
		attemptNumber: number;
		outcome: string | null;
		runtimeState: string;
	};
}) {
	const parent = useQuery({
		...workItemDetailQueryOptions(item.parentWorkItemId ?? ""),
		enabled: Boolean(item.parentWorkItemId),
	}).data?.workItem;
	const doneWhen = item.acceptanceContract?.doneLooksLike;
	const dueOn = item.dueDate;
	const reminders = workReminders(item.metadata, item.description ?? "");
	const executor = item.executorId
		? workPrincipalTooltip(
				item.executorType ?? "",
				item.executorId,
				principalNames,
			)
		: null;
	const modelLine = useTediModelLine(
		item.executorType === "tedi" &&
			item.disposition !== "completed" &&
			item.disposition !== "cancelled"
			? item.executorId
			: null,
	);
	return (
		<DetailFacts>
			<DetailFact label="Done when">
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
			<DetailFact label="Runs on">
				{executor ?? (
					<Text as="span" tone="secondary">
						{OS_COPY.work.unassigned}
					</Text>
				)}
				{modelLine ? (
					<Text as="span" tone="secondary" className="block">
						Answers with {modelLine}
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
			<DetailFact label="Parent">
				{item.parentWorkItemId ? (
					<Link
						variant="record"
						className="tap-target-y"
						href={`/work/items/${item.parentWorkItemId}`}
					>
						{parent ? plainWorkText(parent.title) : "Parent item"}
					</Link>
				) : (
					<Text as="span" tone="secondary">
						No parent item
					</Text>
				)}
			</DetailFact>
			{detail.epics?.length ? (
				<DetailFact label="Work groups">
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
			{item.deadline ? (
				<DetailFact label="Deadline">
					<time dateTime={item.deadline}>
						{workDate(item.deadline)} · {workDue(item.deadline)}
					</time>
				</DetailFact>
			) : null}
			{item.disposition !== "completed" ||
			nextStep !== OS_COPY.work.noNextStep ? (
				<DetailFact label={OS_COPY.work.nextStep}>
					<span className="line-clamp-4">{plainWorkText(nextStep)}</span>
				</DetailFact>
			) : null}
			{reminders.length ? (
				<DetailFact label={OS_COPY.work.reminders}>
					{reminders.join(" · ")}
				</DetailFact>
			) : null}
			<DetailFact label="Task ID">
				<CopyableId value={item.id} label="Task ID" />
			</DetailFact>
			<DetailFact label="Latest run">
				{latestAttempt ? (
					<span className="grid min-w-0">
						<span>
							Run {latestAttempt.attemptNumber} ·{" "}
							{attemptOutcomeLabel(latestAttempt)}
						</span>
						<CopyableId value={latestAttempt.id} label="Run ID" />
					</span>
				) : (
					<Text as="span" tone="secondary">
						No run recorded yet
					</Text>
				)}
			</DetailFact>
		</DetailFacts>
	);
}
