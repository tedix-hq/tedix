import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { type TableColumn } from "@/components/kumo/data-table";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { dispositionVariant } from "@/components/work-item-status";
import { absoluteTime, relativeTime } from "@/lib/time";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { OS_COPY } from "@/shared/os-copy";
import { WorkDueDate } from "./work-due-date";
import {
	PRIORITY_LABELS,
	rowFacts,
	updatedAt,
	waitingForDetails,
	workItemHref,
	type RowContext,
	type WorkItemRow,
} from "./work-items-row-facts";

export {
	isOpen,
	PRIORITY_LABELS,
	PRIORITY_ORDER,
	rowFacts,
	WAIT_LABELS,
	workItemHref,
	type RowContext,
	type WorkItemRow,
	type WorkItemsFilters,
} from "./work-items-row-facts";

export function WaitingFor({
	item,
	context,
}: {
	item: WorkItemRow;
	context: RowContext;
}) {
	const wait = waitingForDetails(item, context);
	if (!wait) return <>—</>;
	const { detail, href, label } = wait;
	return (
		<span className="line-clamp-2 break-words" title={detail}>
			{href ? <Link href={href}>{label}</Link> : label}
		</span>
	);
}

function StatusCell({ item, next }: { item: WorkItemRow; next: ReactNode }) {
	return (
		<span className="grid min-w-0 justify-items-start gap-1">
			<Badge variant={dispositionVariant(item.disposition)}>
				{OS_COPY.work.dispositions[item.disposition]}
			</Badge>
			{next ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="line-clamp-2 break-words"
				>
					{next}
				</Text>
			) : null}
		</span>
	);
}

export function UpdatedTime({ item }: { item: WorkItemRow }) {
	const at = updatedAt(item);
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			{relativeTime(at)}
		</time>
	);
}

export function WorkDeliveryEvidence({ item }: { item: WorkItemRow }) {
	const delivery = item.latestAttempt?.delivery;
	return (
		<span className="grid gap-0.5">
			{delivery ? (
				<Link href={`${workItemHref(item.id)}?tab=evidence`}>
					View evidence
				</Link>
			) : (
				<Link href={workItemHref(item.id)}>View result</Link>
			)}
			{delivery?.verifiedAt || delivery?.landedAt ? (
				<Text as="span" role="caption" tone="secondary">
					{delivery.verifiedAt
						? `Checked ${workDate(delivery.verifiedAt)}`
						: "Change saved · Not checked yet"}
				</Text>
			) : null}
		</span>
	);
}

export function workColumns(context: RowContext): TableColumn<WorkItemRow>[] {
	return [
		{
			header: "Title",
			cellClassName: "whitespace-normal",
			accessor: (item) => (
				<span className="grid min-w-0 gap-0.5">
					<Link
						variant="record"
						href={workItemHref(item.id)}
						className="min-w-0 font-medium text-kumo-strong"
					>
						<span className="line-clamp-2 break-words">
							{plainWorkText(item.title)}
						</span>
					</Link>
					<Text as="span" role="label" tone="secondary">
						{OS_COPY.work.kinds[item.workKind]} ·{" "}
						{PRIORITY_LABELS[item.priority]}
					</Text>
					<WorkDueDate item={item} />
				</span>
			),
		},
		{
			header: OS_COPY.work.status,
			width: context.planned ? "10rem" : "7rem",
			cellClassName: "whitespace-normal",
			accessor: (item) => (
				<StatusCell item={item} next={rowFacts(item, context).next?.label} />
			),
		},
		...(context.planned &&
		context.items.some((item) => waitingForDetails(item, context))
			? [
					{
						header: "Waiting for",
						width: "10rem",
						cellClassName: "whitespace-normal",
						accessor: (item: WorkItemRow) => (
							<WaitingFor item={item} context={context} />
						),
					},
				]
			: []),
		{
			header: "Owner / runs on",
			width: context.planned ? "11rem" : "7.5rem",
			cellClassName: "whitespace-normal",
			accessor: (item) => {
				const facts = rowFacts(item, context);
				return (
					<span className="grid min-w-0 gap-0.5">
						<span className="truncate" title={facts.owner}>
							{facts.owner}
						</span>
						<Text as="span" role="label" tone="secondary" className="truncate">
							{facts.executor}
						</Text>
					</span>
				);
			},
		},
		{
			header: OS_COPY.work.project,
			width: context.planned ? "10rem" : "7.5rem",
			cellClassName: "whitespace-normal",
			accessor: (item) => {
				const facts = rowFacts(item, context);
				return (
					<span className="grid min-w-0 gap-0.5">
						{item.projectId ? (
							<Link
								variant="record"
								href={`/work/projects/${item.projectId}`}
								className="truncate"
							>
								{facts.project}
							</Link>
						) : (
							<Text as="span" tone="secondary">
								{OS_COPY.work.noProject}
							</Text>
						)}
						{facts.parent ? (
							<Link
								variant="record"
								href={workItemHref(facts.parent.id)}
								className="truncate text-kumo-subtle type-tedix-label"
							>
								{facts.parent.title
									? plainWorkText(facts.parent.title)
									: "Parent item"}
							</Link>
						) : null}
					</span>
				);
			},
		},
		{
			header: "Updated",
			width: context.planned ? "6.5rem" : "5rem",
			cellClassName: "text-kumo-subtle tabular-nums",
			accessor: (item) => <UpdatedTime item={item} />,
		},
		...(!context.planned
			? [
					{
						header: "Result",
						width: "7.5rem",
						cellClassName: "whitespace-normal",
						accessor: (item: WorkItemRow) => (
							<WorkDeliveryEvidence item={item} />
						),
					},
				]
			: []),
		...(context.items.some((item) => rowFacts(item, context).cost.text !== "—")
			? [
					{
						header: "Cost",
						width: context.planned ? "5.5rem" : "4rem",
						align: "right" as const,
						cellClassName: "text-kumo-subtle tabular-nums",
						accessor: (item: WorkItemRow) => {
							const cost = rowFacts(item, context).cost;
							return <span title={cost.title}>{cost.text}</span>;
						},
					},
				]
			: []),
	];
}
