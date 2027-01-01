import { useQueries, useQuery } from "@tanstack/react-query";
import type {
	HandoverItem,
	MemberRemovalSummary,
} from "@tedix/api-contract/schemas/member-removal";
import { REMOVAL_CHECKS_ENTRY } from "@tedix/api-contract/schemas/member-removal";
import { useRef, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Collection } from "@/components/kumo/page";
import { Pagination } from "@/components/kumo/pagination";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { ListEmpty } from "@/components/list-state";
import { useOsFormattingPreferences } from "@/lib/format";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import {
	memberQueryOptions,
	MEMBERS_PAGE_SIZE,
} from "@/lib/query-options/admin";
import { absoluteTime, formatScheduleTimestamp } from "@/lib/time";
import { workOwnerName } from "@/lib/work-display";
import { workItemHref } from "./work-items-row-facts";
import { useWorkPrincipalNames } from "./work-operations-hooks";
import { WorkspaceAppRenderer } from "./workspace-app-renderer";

const itemLabels: Record<HandoverItem["kind"], string> = {
	task: "Task",
	taskStewardship: "Task stewardship",
	workspace: "Private workspace",
	file: "File",
	tedi: "Tedi",
	connection: "Connection",
	shareLink: "Share link",
	workspaceLink: "Workspace share link",
	repeatingTask: "Repeating task",
};

const TASK_READ_LIMIT = 50;

function AffectedTasks({
	tasks,
	organizationId,
	record,
	open,
}: {
	tasks: Map<string, HandoverItem>;
	organizationId: string;
	record: MemberRemovalSummary;
	open: boolean;
}) {
	const ids = [...tasks.keys()];
	const names = useWorkPrincipalNames(organizationId);
	const departed = useQuery({
		...memberQueryOptions({ organizationId, memberId: record.memberId }),
		enabled: open,
	});
	const reads = useQueries({
		queries: Array.from(
			{ length: Math.ceil(ids.length / TASK_READ_LIMIT) },
			(_, index) => {
				const offset = index * TASK_READ_LIMIT;
				return {
					...osQuery.workItems.getMany.queryOptions({
						input: { ids: ids.slice(offset, offset + TASK_READ_LIMIT) },
						meta: LIVE_QUERY_META,
					}),
					enabled: open,
				};
			},
		),
	});
	const current = new Map(
		reads.flatMap((read) =>
			(read.data?.items ?? []).map((task) => [task.id, task] as const),
		),
	);
	const member = departed.data?.data;

	return (
		<section className="space-y-2">
			<Text as="h3" role="section">
				Affected tasks
			</Text>
			<Collection appearance="inline" aria-label="Affected tasks">
				{[...tasks.values()].map((item, index) => {
					const task = current.get(item.id);
					const stillAssigned =
						task?.stewardType === "user" &&
						task.stewardId &&
						member?.status === "left" &&
						[member.userId, member.descopeUserId].includes(task.stewardId);
					const read = reads[Math.floor(index / TASK_READ_LIMIT)];
					let steward = read?.isPending ? "Checking…" : "Unavailable";
					if (task) {
						steward = stillAssigned
							? record.name || record.email
							: workOwnerName(task.stewardType, task.stewardId, names);
					}
					return (
						<li key={item.id} className="space-y-1 py-2 wrap-anywhere">
							<Link href={workItemHref(item.id)}>
								{task?.title ?? item.title}
							</Link>
							<Text role="label" tone="secondary">
								Current steward: {steward}
							</Text>
							{stillAssigned &&
								(task.disposition === "accepted" ||
									task.disposition === "proposed") && (
									<Text role="label">
										Follow-up needed. The removed member is still the steward.
									</Text>
								)}
						</li>
					);
				})}
			</Collection>
		</section>
	);
}

function HandoverItems({
	title,
	items,
	empty,
}: {
	title: string;
	items: HandoverItem[];
	empty: string;
}) {
	return (
		<section className="space-y-2">
			<Text as="h3" role="section">
				{title}
			</Text>
			{items.length === 0 ? (
				<Text role="body" tone="secondary">
					{empty}
				</Text>
			) : (
				<Collection appearance="inline" aria-label={title}>
					{items.map((item) => (
						<li
							key={`${item.kind}:${item.id}`}
							className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2"
						>
							<div className="min-w-0 break-words">
								<Text role="label" tone="secondary">
									{itemLabels[item.kind]}
								</Text>
								<Text role="body">{item.title}</Text>
							</div>
							<Text role="label" className="min-w-0 break-words">
								{item.newOwner ?? "Unowned"}
							</Text>
						</li>
					))}
				</Collection>
			)}
		</section>
	);
}

export function TeamMemberRemovalList({
	organizationId,
	records,
	page,
	total,
	onPageChange,
}: {
	organizationId: string;
	records: MemberRemovalSummary[];
	page: number;
	total: number;
	onPageChange: (page: number) => void;
}) {
	useOsFormattingPreferences();
	const [selected, setSelected] = useState<MemberRemovalSummary | null>(null);
	const [open, setOpen] = useState(false);
	const opener = useRef<HTMLButtonElement | null>(null);
	const detail = useQuery({
		...osQuery.members.getRemoval.queryOptions({
			input: { organizationId, removalId: selected?.id ?? "" },
		}),
		enabled: open && selected !== null,
	});
	const items = detail.data?.items;
	const affectedTasks = new Map(
		items
			?.filter(
				(item) => item.kind === "task" || item.kind === "taskStewardship",
			)
			.map((item) => [item.id, item]),
	);

	return (
		<>
			{records.length === 0 ? (
				<ListEmpty
					title="No removed members match"
					description="Removal records appear here when an admin removes a member."
				/>
			) : (
				<Collection appearance="inline" aria-label="Removed members">
					{records.map((record) => (
						<li
							key={record.id}
							className="flex flex-wrap items-start justify-between gap-3 py-3"
						>
							<div className="min-w-0 space-y-1 break-words">
								<div className="flex flex-wrap items-center gap-2">
									<Text as="h3" role="body" weight="medium">
										{record.name || record.email}
									</Text>
									<Badge variant="secondary">Removed</Badge>
								</div>
								{record.name && (
									<Text role="label" tone="secondary">
										{record.email}
									</Text>
								)}
								<Text role="label" tone="secondary">
									{absoluteTime(record.removedAt)} · Removed by{" "}
									{record.removedBy}
								</Text>
							</div>
							<Button
								size="sm"
								variant="outline"
								onClick={(event) => {
									opener.current = event.currentTarget;
									setSelected(record);
									setOpen(true);
								}}
							>
								View handover
							</Button>
						</li>
					))}
				</Collection>
			)}
			{total > 0 && (
				<Pagination
					className="mt-4 flex-col items-stretch gap-3 border-t pt-4 sm:flex-row sm:items-center"
					page={page}
					perPage={MEMBERS_PAGE_SIZE}
					totalCount={total}
					setPage={onPageChange}
				>
					<Pagination.Info />
					<Pagination.Controls controls="simple" />
				</Pagination>
			)}
			<Dialog
				open={open}
				onOpenChange={setOpen}
				onOpenChangeComplete={(next) => {
					if (!next) setSelected(null);
				}}
			>
				<DialogContent size="xl" finalFocus={opener}>
					<DialogHeader>
						<DialogTitle>
							Handover for {selected?.name || selected?.email}
						</DialogTitle>
						<DialogDescription>
							{selected &&
								`Removed on ${absoluteTime(selected.removedAt)} by ${selected.removedBy}. The handover below records ownership at the time of removal.`}
						</DialogDescription>
					</DialogHeader>
					<DialogBody className="space-y-5">
						{detail.isError ? (
							<LoadError
								title="The handover record is unavailable"
								error={detail.error}
								onRetry={() => detail.refetch()}
								retrying={detail.isFetching}
							/>
						) : items === undefined ? (
							<Skeleton className="h-20 w-full" aria-label="Loading handover" />
						) : items === null ? (
							<Text role="body">
								This removal was recorded before item handovers were saved.
							</Text>
						) : (
							<>
								{selected && affectedTasks.size > 0 && (
									<AffectedTasks
										tasks={affectedTasks}
										organizationId={organizationId}
										record={selected}
										open={open}
									/>
								)}
								<HandoverItems
									title="Handed over"
									items={items.filter((item) => item.newOwner !== null)}
									empty="No items were handed over."
								/>
								<HandoverItems
									title="Left without an owner at removal"
									items={items.filter(
										(item) =>
											item.kind !== "taskStewardship" && item.newOwner === null,
									)}
									empty="No items were left without an owner."
								/>
							</>
						)}
						{detail.data?.scheduleChanges &&
							detail.data.scheduleChanges.length > 0 && (
								<section className="space-y-2">
									<Text as="h3" role="section">
										Repeating task changes
									</Text>
									<ul className="grid gap-2">
										{detail.data.scheduleChanges.map((row, index) => (
											<li key={index} className="min-w-0 wrap-anywhere">
												<Text role="label">{row.title}</Text>
												<Text role="body">
													{row.status === "paused"
														? "Paused"
														: "Authorized by a colleague"}
													{" · "}
													{row.nextRunAt
														? `Next run when saved: ${formatScheduleTimestamp(row.nextRunAt)}`
														: "No run scheduled when saved"}
												</Text>
											</li>
										))}
									</ul>
								</section>
							)}
						{detail.data && !detail.isError && selected && (
							<WorkspaceAppRenderer
								manifest={{
									entry: REMOVAL_CHECKS_ENTRY,
									capabilities: [],
									config: { organizationId, removalId: selected.id },
								}}
							/>
						)}
					</DialogBody>
				</DialogContent>
			</Dialog>
		</>
	);
}
