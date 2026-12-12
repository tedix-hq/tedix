import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DetailFact, DetailFacts } from "@/components/kumo/page-shell";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import type { Project } from "@tedix/api-contract/contracts/projects";
import type { ReactNode } from "react";
import { OS_COPY } from "@/shared/os-copy";
import { plainWorkText } from "@/lib/work-detail";
import { Link } from "@/components/kumo/link";
import { Badge } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import { ProjectTargetDate } from "@/components/project-target-date";
import { isProjectOverdue } from "@/lib/project-target-date";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteDate, absoluteTime } from "@/lib/time";
import {
	dispositionVariant,
	workOwnerName,
	type PrincipalNames,
} from "./work-item-status";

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
				<Link
					variant="record"
					href={href(item)}
					className="font-medium wrap-anywhere"
				>
					{plainWorkText(item.title)}
				</Link>
			),
			width: "40%",
			cellClassName: "whitespace-normal",
		},
		{ header: "Status", accessor: status },
		{ header: "Kind", accessor: kind },
		{
			header: OS_COPY.work.owner,
			accessor: owner,
			cellClassName: "whitespace-normal wrap-anywhere",
		},
		{ header: "Updated", accessor: updated },
	];
	return (
		<DataTable
			data={items}
			columns={columns}
			rowKey="id"
			scrollLabel="Project Work Items"
			tableClassName="table-fixed min-w-[36rem]"
			rowActions={actions}
			rowActionsLabel={actionsLabel}
			collectionLabel="Project Work Items"
			collectionItem={(item) => (
				<li className="flex min-w-0 items-start">
					<Link
						variant="collection"
						href={href(item)}
						className="grid min-w-0 flex-1 gap-1 py-3 ps-4 pe-2"
					>
						<span className="font-medium wrap-anywhere">
							{plainWorkText(item.title)}
						</span>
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
			<Text as="h2" role="label" tone="secondary">
				Brief
			</Text>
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
	if (planned <= 0) return { value: "No Work items yet" };
	const prefix = progress.truncated ? "At least " : "";
	const open = count("accepted");
	const proposed = count("proposed");
	const rest = [
		open ? `${open} open` : null,
		proposed ? `${proposed} not yet accepted` : null,
	].filter(Boolean);
	return {
		value: `${prefix}${count("completed")} of ${planned} Work items done`,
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
