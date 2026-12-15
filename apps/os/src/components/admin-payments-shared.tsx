import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { Empty, EmptyDescription } from "@/components/kumo/empty";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { shortId } from "@/components/admin-payments-format";
import { useTediNames } from "@/lib/use-tedi-names";

export function PaymentList<Row extends { id: string }>({
	query,
	name,
	emptyMessage,
	renderRow,
}: {
	query: UseQueryResult<Row[], Error>;
	name: string;
	emptyMessage: string;
	renderRow: (row: Row) => ReactNode;
}) {
	if (query.isPending) {
		return <LoadingArea className="h-24" label={`Loading ${name}`} size="sm" />;
	}
	if (query.isError) {
		return (
			<LoadError
				title={`Could not load ${name}`}
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	if (query.data.length === 0) {
		return (
			<Empty appearance="inline">
				<EmptyDescription>{emptyMessage}</EmptyDescription>
			</Empty>
		);
	}
	return (
		<Collection appearance="inline" aria-label={name}>
			{query.data.map((row) => (
				<li key={row.id} className="space-y-1 py-3">
					{renderRow(row)}
				</li>
			))}
		</Collection>
	);
}

export function PolicyStat({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<Text role="label" tone="secondary">
				{label}
			</Text>
			<Text role="label" weight="medium" truncate>
				{value}
			</Text>
		</div>
	);
}

/** A tedi's name, or its short ID until the name is known; the full ID is the tooltip. */
export function PaymentTediName({ tediId }: { tediId: string }) {
	const name = useTediNames()[tediId];
	return <span title={tediId}>{name ?? shortId(tediId)}</span>;
}
