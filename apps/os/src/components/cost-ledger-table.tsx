import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Skeleton } from "@/components/kumo/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { formatCount, formatUsdMicros } from "@/lib/format";
import { costLedgerQueryOptions } from "@/lib/query-options/billing";
import { absoluteTime, relativeTime } from "@/lib/time";

type Period = "24h" | "7d" | "30d";

const usd = (value: number) => formatUsdMicros(Math.round(value * 1_000_000));

function isTimeout(error: unknown): boolean {
	const record = error as { code?: unknown; message?: unknown } | null;
	return (
		record?.code === "TIMEOUT" ||
		(typeof record?.message === "string" && /timed? ?out/i.test(record.message))
	);
}

/** The newest itemised calls for the period, newest first as the API returns them. */
export function CostLedgerTable({
	organizationId,
	period,
}: {
	organizationId: string | undefined;
	period: Period;
}) {
	const query = useQuery({
		...costLedgerQueryOptions(organizationId ?? "", period),
		enabled: organizationId !== undefined,
	});
	const data = query.data;
	return (
		<section aria-label="Recent calls" className="space-y-2">
			<h3 className="font-semibold">Recent calls</h3>
			{query.isError ? (
				<LoadError
					title="Recent calls unavailable"
					help={
						isTimeout(query.error)
							? "Listing calls took too long. Try a shorter period."
							: undefined
					}
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			) : !data ? (
				<div
					className="grid gap-2"
					role="status"
					aria-busy="true"
					aria-label="Loading recent calls"
				>
					<Skeleton className="h-8" />
					<Skeleton className="h-8" />
					<Skeleton className="h-8" />
				</div>
			) : data.rows.length === 0 ? (
				<p>No calls in this period.</p>
			) : (
				<>
					<Table scrollLabel="Recent calls">
						<TableHeader>
							<TableRow>
								<TableHead>When</TableHead>
								<TableHead>Tedi</TableHead>
								<TableHead>Source</TableHead>
								<TableHead>Model</TableHead>
								<TableHead>Cost (USD)</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{data.rows.map((row) => {
								// snapshotAt is when the call happened, and the period and order
								// use it. createdAt is when the row was stored, in SQLite's
								// zoneless format, so browsers misread it as local time.
								const at = row.snapshotAt;
								return (
									<TableRow key={row.id}>
										<TableCell title={absoluteTime(at)}>
											{relativeTime(at)}
										</TableCell>
										<TableCell>
											{row.sessionType === "unattributed" ? (
												<Badge
													variant="warning"
													title="This call is not linked to a tedi session"
												>
													Unattributed
												</Badge>
											) : (
												row.tediName
											)}
										</TableCell>
										<TableCell>{row.source}</TableCell>
										<TableCell>{row.model}</TableCell>
										<TableCell>
											{row.estimatedCostUsd === null
												? "No price yet"
												: usd(row.estimatedCostUsd)}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
					{data.pagination.hasMore ? (
						<p className="text-kumo-subtle">
							Showing the newest {formatCount(data.pagination.returnedRows)} of{" "}
							{formatCount(data.pagination.totalRows)} calls.
						</p>
					) : null}
				</>
			)}
		</section>
	);
}
