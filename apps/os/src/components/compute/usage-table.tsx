import type { ReactNode } from "react";
import { DataTable, RowActionsMenu } from "@/components/kumo/data-table";
import { ListLayout } from "@/components/kumo/page-shell";
import { ListEmpty } from "@/components/list-state";

export function UsageTable<Row extends Record<string, unknown>>({
	label,
	emptyTitle,
	rows,
	rowKey,
	nameHeader,
	name,
	renderName = name,
	metrics,
	actions,
}: {
	label: string;
	emptyTitle: string;
	rows: Row[];
	rowKey: (row: Row) => string;
	nameHeader: string;
	name: (row: Row) => string;
	renderName?: (row: Row) => ReactNode;
	metrics: { label: string; value: (row: Row) => ReactNode }[];
	actions?: (row: Row) => ReactNode;
}) {
	const actionLabel = (row: Row) => `Actions for ${name(row)}`;
	return (
		<ListLayout
			aria-label={label}
			isEmpty={rows.length === 0}
			empty={
				<ListEmpty
					title={emptyTitle}
					description="Choose a different usage period."
				/>
			}
		>
			<DataTable
				data={rows}
				rowKey={rowKey}
				scrollLabel={label}
				tableClassName="tabular-nums"
				columns={[
					{
						header: nameHeader,
						accessor: renderName,
						cellClassName: "break-all font-medium",
					},
					...metrics.map((metric) => ({
						header: metric.label,
						accessor: metric.value,
						align: "right" as const,
						headerClassName: "whitespace-nowrap",
					})),
				]}
				rowActions={actions}
				rowActionsLabel={actionLabel}
				collectionItem={(row) => {
					const items = actions?.(row);
					return (
						<li className="grid gap-2 p-3">
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0 break-all type-tedix-control">
									{renderName(row)}
								</div>
								{items ? (
									<RowActionsMenu label={actionLabel(row)}>
										{items}
									</RowActionsMenu>
								) : null}
							</div>
							<dl className="grid grid-cols-2 gap-2 type-tedix-caption tabular-nums">
								{metrics.map(({ label, value }) => (
									<div key={label}>
										<dt className="text-kumo-subtle">{label}</dt>
										<dd>{value(row)}</dd>
									</div>
								))}
							</dl>
						</li>
					);
				}}
			/>
		</ListLayout>
	);
}
