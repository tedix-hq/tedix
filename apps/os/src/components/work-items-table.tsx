import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { cn } from "@/components/kumo/cn";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DetailFact, DetailFacts } from "@/components/kumo/page-shell";
import {
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { Project } from "@tedix/api-contract/contracts/projects";
import { type ReactNode, useState } from "react";
import { OS_COPY } from "@/shared/os-copy";
import { plainWorkText } from "@/lib/work-detail";
import { Link } from "@/components/kumo/link";
import { Badge } from "@/components/kumo/badge";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ProjectTargetDate } from "@/components/project-target-date";
import { isProjectOverdue } from "@/lib/project-target-date";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workNeedsYouInteractionsQueryOptions } from "@/lib/query-options/work-operations";
import { useNow } from "@/lib/use-now";
import {
	isOpen,
	PRIORITY_LABELS,
	rowFacts,
	UpdatedTime,
	WaitingFor,
	workColumns,
	WorkDeliveryEvidence,
	workItemHref,
	type RowContext,
	type WorkItemRow,
} from "@/components/work-items-columns";
import {
	dispositionVariant,
	workOwnerName,
	type PrincipalNames,
} from "./work-item-status";
import { listRowProps, useListShortcuts } from "./use-list-shortcuts";

type WorkItemSummary = Pick<
	WorkItem,
	| "id"
	| "title"
	| "disposition"
	| "workKind"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "createdAt"
	| "updatedAt"
>;

export function WorkItemsTable({
	items,
	principalNames,
}: {
	items: WorkItemSummary[];
	principalNames?: PrincipalNames;
}) {
	useOsFormattingPreferences();
	const status = (item: WorkItemSummary) => (
		<Badge variant={dispositionVariant(item.disposition)}>
			{OS_COPY.work.dispositions[item.disposition]}
		</Badge>
	);
	const kind = (item: WorkItemSummary) =>
		OS_COPY.work.kinds[item.workKind] ?? OS_COPY.work.kinds.other;
	const owner = (item: WorkItemSummary) =>
		workOwnerName(
			item.accountableOwnerType,
			item.accountableOwnerId,
			principalNames,
		);
	const updated = (item: WorkItemSummary) => {
		const date = item.updatedAt ?? item.createdAt;
		return (
			<time dateTime={date} title={absoluteTime(date)}>
				{absoluteDate(date)}
			</time>
		);
	};
	const href = (item: WorkItemSummary) => `/work/items/${item.id}`;
	const actionsLabel = (item: WorkItemSummary) =>
		`Actions for ${plainWorkText(item.title)}`;
	const actions = (item: WorkItemSummary) => (
		<>
			<DropdownMenuLinkItem render={<Link href={href(item)} />}>
				Open
			</DropdownMenuLinkItem>
			<DropdownMenuItem
				onClick={async () => {
					if (await copyText(`${window.location.origin}${href(item)}`))
						toast.success("Link copied");
					else toast.warning("Copy it by hand; the clipboard is blocked");
				}}
			>
				{OS_COPY.work.copyLink}
			</DropdownMenuItem>
		</>
	);
	const columns: TableColumn<WorkItemSummary>[] = [
		{
			header: "Outcome",
			accessor: (item) => (
				<Link variant="record" href={href(item)} className="wrap-anywhere">
					{plainWorkText(item.title)}
				</Link>
			),
			width: "34%",
			cellClassName: "whitespace-normal",
		},
		{ header: "Status", accessor: status, width: "13%" },
		{
			header: "Kind",
			accessor: kind,
			width: "17%",
			cellClassName: "whitespace-normal",
		},
		{
			header: OS_COPY.work.owner,
			accessor: owner,
			cellClassName: "whitespace-normal wrap-anywhere",
		},
		{ header: "Updated", accessor: updated, width: "14%" },
	];
	return (
		<DataTable
			data={items}
			columns={columns}
			rowKey="id"
			scrollLabel="Project tasks"
			tableClassName="table-fixed min-w-[36rem]"
			rowActions={actions}
			rowActionsLabel={actionsLabel}
			collectionLabel="Project tasks"
			collectionItem={(item) => (
				<li className="flex min-w-0 items-start">
					<Link
						variant="collection"
						href={href(item)}
						className="min-w-0 flex-1 flex-col items-start! gap-1 py-3 ps-4 pe-2"
					>
						<Text as="span" className="wrap-anywhere">
							{plainWorkText(item.title)}
						</Text>
						<span className="flex flex-wrap items-center gap-2">
							{status(item)}
							<Text as="span" role="label" tone="secondary">
								{kind(item)}
							</Text>
						</span>
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="wrap-anywhere"
						>
							{owner(item)} · {updated(item)}
						</Text>
					</Link>
					<span className="shrink-0 pe-2 pt-3">
						<RowActionsMenu label={actionsLabel(item)}>
							{actions(item)}
						</RowActionsMenu>
					</span>
				</li>
			)}
		/>
	);
}

/** The project's brief: its description, shown verbatim with line breaks. */
export function ProjectBrief({ description }: { description: string | null }) {
	const brief = description?.trim();
	return (
		<section aria-label="Brief" className="grid gap-1">
			<SectionTitle>Brief</SectionTitle>
			{brief ? (
				<Text as="p" role="body" className="m-0 whitespace-pre-line">
					{brief}
				</Text>
			) : (
				<Text as="p" role="body" tone="secondary" className="m-0">
					This project has no brief yet.
				</Text>
			)}
		</section>
	);
}

type ProjectProgress = {
	total: number;
	byDisposition: Record<string, number>;
	truncated: boolean;
};

/** "10 of 11 Work items done", counting neither cancelled items nor drafts twice. */
function projectProgressCopy(progress: ProjectProgress | undefined): {
	value: string;
	description?: string;
} {
	if (!progress) return { value: "Unavailable" };
	const count = (key: string) => progress.byDisposition[key] ?? 0;
	const planned = progress.total - count("cancelled");
	if (planned <= 0) return { value: "No tasks yet" };
	const prefix = progress.truncated ? "At least " : "";
	const open = count("accepted");
	const proposed = count("proposed");
	const rest = [
		open ? `${open} open` : null,
		proposed ? `${proposed} not yet accepted` : null,
	].filter(Boolean);
	return {
		value: `${prefix}${count("completed")} of ${planned} tasks done`,
		...(rest.length ? { description: rest.join(" · ") } : {}),
	};
}

export function ProjectSummary({
	status,
	progress,
	progressState,
	targetDate,
	projectId,
}: {
	status: Project["status"];
	progress?: ProjectProgress;
	progressState?: ReactNode;
	targetDate: string | null;
	projectId: string;
}) {
	const { value, description } = projectProgressCopy(progress);
	return (
		<DetailFacts>
			<DetailFact label="Target date">
				<ProjectTargetDate projectId={projectId} targetDate={targetDate} />
				{isProjectOverdue({ status, targetDate }) ? (
					<Text as="span" role="caption" tone="secondary" className="block">
						This date has passed
					</Text>
				) : null}
			</DetailFact>
			<DetailFact label="Progress">
				{progressState ?? (
					<>
						<span className="tabular-nums">{value}</span>
						{description ? (
							<Text as="span" role="caption" tone="secondary" className="block">
								{description}
							</Text>
						) : null}
					</>
				)}
			</DetailFact>
		</DetailFacts>
	);
}

/** Row actions: open, copy the link, change priority and cancel open Work. */
function WorkRowActions({
	item,
	onPriority,
	onCancel,
}: {
	item: WorkItemRow;
	onPriority: (item: WorkItemRow, priority: WorkItem["priority"]) => void;
	onCancel: (item: WorkItemRow) => void;
}) {
	return (
		<>
			<DropdownMenuLinkItem
				render={
					<OsRouterLink
						to="/work/items/$workItemId"
						params={{ workItemId: item.id }}
					/>
				}
			>
				Open
			</DropdownMenuLinkItem>
			<DropdownMenuItem
				onClick={async () => {
					if (
						await copyText(`${window.location.origin}${workItemHref(item.id)}`)
					)
						toast.success("Link copied");
					else toast.warning("Copy it by hand; the clipboard is blocked");
				}}
			>
				{OS_COPY.work.copyLink}
			</DropdownMenuItem>
			{isOpen(item) ? (
				<>
					<DropdownMenuSeparator />
					<DropdownMenuRadioGroup
						value={item.priority}
						onValueChange={(value) => {
							if (value !== item.priority)
								onPriority(item, value as WorkItem["priority"]);
						}}
					>
						<DropdownMenuLabel>Change priority</DropdownMenuLabel>
						{(Object.keys(PRIORITY_LABELS) as WorkItem["priority"][]).map(
							(priority) => (
								<DropdownMenuRadioItem key={priority} value={priority}>
									{PRIORITY_LABELS[priority]}
								</DropdownMenuRadioItem>
							),
						)}
					</DropdownMenuRadioGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem variant="danger" onClick={() => onCancel(item)}>
						Cancel task…
					</DropdownMenuItem>
				</>
			) : null}
		</>
	);
}

function WorkRow({
	item,
	context,
	actions,
	activeId,
}: {
	item: WorkItemRow;
	context: RowContext;
	actions: ReactNode;
	activeId: string | undefined;
}) {
	const facts = rowFacts(item, context);
	const title = plainWorkText(item.title);
	const row = listRowProps(item.id, activeId);
	return (
		<li {...row} className={cn("flex min-w-0 items-start", row.className)}>
			<div className="min-w-0 flex-1">
				<Link
					variant="collection"
					href={workItemHref(item.id)}
					className="flex min-h-16 w-full min-w-0 flex-1 items-start py-3 ps-4 pe-2"
				>
					<span className="grid min-w-0 flex-1 gap-1">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="line-clamp-2 break-words"
						>
							{title}
						</Text>
						<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
							<Badge variant={dispositionVariant(item.disposition)}>
								{OS_COPY.work.dispositions[item.disposition]}
							</Badge>
							{facts.next ? (
								<Text as="span" role="label" tone="secondary">
									{facts.next.label}
								</Text>
							) : null}
						</span>
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="wrap-anywhere"
						>
							{facts.owner}
							{facts.project ? ` · ${facts.project}` : ""} ·{" "}
							<UpdatedTime item={item} />
							{facts.cost.text !== "—" ? ` · ${facts.cost.text}` : ""}
						</Text>
					</span>
				</Link>
				{context.planned && item.readiness && !item.readiness.ready && (
					<div className="px-4 pb-2 type-tedix-label">
						Waiting for: <WaitingFor item={item} context={context} />
					</div>
				)}
				{context.planned ? null : (
					<div className="px-4 pb-2">
						<WorkDeliveryEvidence item={item} />
					</div>
				)}
			</div>
			<span className="shrink-0 pe-2 pt-3">
				<RowActionsMenu label={`Actions for ${title}`}>
					{actions}
				</RowActionsMenu>
			</span>
		</li>
	);
}

export function WorkTable({
	items,
	principalNames,
	planned,
	capabilityLinks,
}: {
	items: readonly WorkItemRow[];
	principalNames?: Map<string, string>;
	planned: boolean;
	capabilityLinks?: Record<string, string>;
}) {
	const now = useNow(
		items.some((item) => item.disposition === "accepted"),
		60_000,
	);
	const client = useQueryClient();
	const refresh = () =>
		client.invalidateQueries({ queryKey: osQuery.workItems.key() });
	const priority = useMutation({
		mutationFn: ({
			item,
			value,
		}: {
			item: WorkItemRow;
			value: WorkItem["priority"];
		}) =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				priority: value,
			}),
		onSuccess: (_result, { value }) => {
			toast.success(`Priority set to ${PRIORITY_LABELS[value].toLowerCase()}`);
			return refresh();
		},
		onError: (error) =>
			toast.error("Priority was not changed", {
				description: errorMessage(error, "Refresh and try again."),
			}),
	});
	const [cancelling, setCancelling] = useState<WorkItemRow | null>(null);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const cancel = useMutation({
		mutationFn: (item: WorkItemRow) =>
			osApi.workItems.cancel({ id: item.id, reason: "Cancelled from Work" }),
		onSuccess: async () => {
			setConfirmOpen(false);
			toast.success("Task cancelled");
			await refresh();
		},
	});
	const inbox = useQuery({
		...workNeedsYouInteractionsQueryOptions(),
		enabled:
			planned &&
			items.some(
				(item) =>
					item.readiness?.waitingFor === "person" ||
					item.readiness?.waitingFor === "capability",
			),
	});
	const requests = new Map<string, string>();
	const waitingItems = new Map(items.map((item) => [item.id, item]));
	for (const { request, effectiveState } of inbox.data?.data ?? []) {
		if (effectiveState !== "open" || !request.workItemId) continue;
		const item = waitingItems.get(request.workItemId);
		if (!item || requests.has(item.id)) continue;
		const block = item.metadata?.runBlock;
		const matchesRunBlock =
			isRecord(block) &&
			block.version === item.version &&
			block.interactionId === request.id &&
			block.kind === item.readiness?.waitingFor;
		const matchesQuestion =
			item.readiness?.waitingFor === "person" &&
			request.requestedFromType === "user" &&
			["question", "input", "handoff"].includes(request.kind) &&
			request.metadata.source !== "work-run-block" &&
			request.metadata.source !== "lane-failure-limit";
		if (matchesRunBlock || matchesQuestion) requests.set(item.id, request.id);
	}
	const context: RowContext = {
		items,
		factsByItem: new WeakMap(),
		principalNames,
		now,
		planned,
		requests,
		capabilityLinks,
	};
	const { activeId, sheet } = useListShortcuts(items.map((item) => item.id));
	const actions = (item: WorkItemRow) => (
		<WorkRowActions
			item={item}
			onPriority={(row, value) => priority.mutate({ item: row, value })}
			onCancel={(row) => {
				cancel.reset();
				setCancelling(row);
				setConfirmOpen(true);
			}}
		/>
	);
	return (
		<>
			{sheet}
			<DataTable
				rowProps={(item) => listRowProps(item.id, activeId)}
				data={[...items]}
				columns={workColumns(context)}
				rowKey="id"
				scrollLabel="Tasks"
				tableClassName="table-fixed min-w-[64rem]"
				rowActions={actions}
				rowActionsLabel={(item) => `Actions for ${plainWorkText(item.title)}`}
				collectionItem={(item) => (
					<WorkRow
						item={item}
						context={context}
						actions={actions(item)}
						activeId={activeId}
					/>
				)}
				collectionLabel="Tasks"
			/>
			<ConfirmDialog
				open={confirmOpen}
				onOpenChange={setConfirmOpen}
				title="Cancel this task?"
				description={
					cancelling
						? `“${plainWorkText(cancelling.title)}” stops and leaves the open list. Its runs and history stay on the record.`
						: ""
				}
				confirmLabel="Cancel task"
				pendingLabel="Cancelling…"
				retryLabel="Try again"
				cancelLabel="Keep it"
				destructive
				isPending={cancel.isPending}
				error={cancel.error}
				onConfirm={() => cancelling && cancel.mutate(cancelling)}
			/>
		</>
	);
}
