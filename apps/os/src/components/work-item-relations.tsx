import { useQuery } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import { Link } from "@/components/kumo/link";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import {
	workItemBlockersQueryOptions,
	workItemChildrenQueryOptions,
	workItemDetailQueryOptions,
} from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";

type Related = {
	id: string;
	title: string;
	disposition?: WorkItem["disposition"];
};

function RelatedGroup({ label, rows }: { label: string; rows: Related[] }) {
	if (rows.length === 0) return null;
	return (
		<div>
			<h3 className="type-tedix-control m-0 mb-1">{label}</h3>
			<ul className="m-0 grid list-none gap-1 p-0">
				{rows.map((row) => (
					<li key={row.id} className="flex flex-wrap gap-x-2">
						<Link variant="record" href={`/work/items/${row.id}`}>
							{row.title}
						</Link>
						{row.disposition && (
							<span className="text-kumo-subtle">
								{OS_COPY.work.dispositions[row.disposition]}
							</span>
						)}
					</li>
				))}
			</ul>
		</div>
	);
}

/** Parent, sub-tasks and blockers of one Work Item; renders nothing when it has none. */
export function WorkItemRelations({ item }: { item: WorkItem }) {
	const copy = OS_COPY.work.relations;
	const parentId = item.parentWorkItemId;
	const parent = useQuery({
		...workItemDetailQueryOptions(parentId ?? item.id),
		enabled: Boolean(parentId),
	});
	const children = useQuery(workItemChildrenQueryOptions(item.id));
	const blockers = useQuery(workItemBlockersQueryOptions(item.id));
	const queries = [children, blockers, ...(parentId ? [parent] : [])];
	const failed = queries.find((query) => query.isError);
	const pending = queries.some((query) => query.isPending);
	const parentRow: Related[] =
		parentId && parent.data
			? [
					{
						id: parentId,
						title: parent.data.workItem.title,
						disposition: parent.data.workItem.disposition,
					},
				]
			: [];
	const childRows: Related[] = (children.data?.data ?? []).map((row) => ({
		id: row.id,
		title: row.title,
		disposition: row.disposition,
	}));
	const blockerRows: Related[] = (
		blockers.data?.data.find((row) => row.id === item.id)?.blockers ?? []
	).map((row) => ({ id: row.id, title: row.title }));
	if (
		!failed &&
		!pending &&
		parentRow.length + childRows.length + blockerRows.length === 0
	)
		return null;
	return (
		<Card render={<section />} aria-label={copy.title}>
			<CardHeader>
				<CardTitle>{copy.title}</CardTitle>
			</CardHeader>
			<CardContent className="grid gap-4">
				{failed ? (
					<WorkReadFailure
						title={copy.loadFailed}
						error={failed.error}
						onRetry={() => failed.refetch({ cancelRefetch: false })}
						retrying={failed.isFetching}
					/>
				) : pending ? (
					<WorkListSkeleton rows={2} label={copy.title} />
				) : (
					<>
						<RelatedGroup label={copy.blockers} rows={blockerRows} />
						<RelatedGroup label={copy.parent} rows={parentRow} />
						<RelatedGroup label={copy.subTasks} rows={childRows} />
					</>
				)}
			</CardContent>
		</Card>
	);
}
