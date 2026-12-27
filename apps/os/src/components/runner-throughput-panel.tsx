import { useQueries } from "@tanstack/react-query";
import { formatNumber } from "@/lib/format";
import { runnerThroughputQueryOptions } from "@/lib/query-options/work-operations";
import { absoluteTime } from "@/lib/time";
import { Button } from "./kumo/button";
import { Card, CardContent, CardHeader, CardTitle } from "./kumo/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "./kumo/table";
import { Text } from "./kumo/text";

const COLUMNS = [
	"Machine",
	"Runs accepted · 12 h",
	"Commits · 12 h",
	"Last seen",
];

/** Admissions and landed commits each machine reported over the last 12 hours. */
export function RunnerThroughputPanel({
	machines,
}: {
	machines: { name: string; lastSeen: string }[];
}) {
	const results = useQueries({
		queries: machines.map(({ name }) => runnerThroughputQueryOptions(name)),
	});
	return (
		<Card className="min-w-0">
			<CardHeader>
				<CardTitle>Task activity by computer</CardTitle>
			</CardHeader>
			<CardContent>
				{machines.length ? (
					<Table
						aria-label="Task activity by computer"
						mobileLayout="stacked"
						scrollLabel="Task activity by computer"
					>
						<TableHeader>
							<TableRow>
								{COLUMNS.map((column) => (
									<TableHead key={column}>{column}</TableHead>
								))}
							</TableRow>
						</TableHeader>
						<TableBody>
							{machines.map((machine, index) => {
								const result = results[index];
								const hours = result?.data?.hours;
								const total = (
									count: (hour: NonNullable<typeof hours>[number]) => number,
								) =>
									hours
										? formatNumber(
												hours.reduce((n, hour) => n + count(hour), 0),
											)
										: result?.isError
											? "Unavailable"
											: "—";
								return (
									<TableRow key={machine.name}>
										<TableCell label={COLUMNS[0]}>
											{result?.isError ? (
												<span className="inline-flex items-center gap-2">
													{machine.name}
													<Button
														size="sm"
														variant="ghost"
														aria-label={`Retry throughput for ${machine.name}`}
														disabled={result.isFetching}
														aria-busy={result.isFetching}
														onClick={() => void result.refetch()}
													>
														{result.isFetching ? "Trying again…" : "Try again"}
													</Button>
												</span>
											) : (
												machine.name
											)}
										</TableCell>
										<TableCell label={COLUMNS[1]}>
											{total((hour) => hour.events.admitted ?? 0)}
										</TableCell>
										<TableCell label={COLUMNS[2]}>
											{total(
												(hour) =>
													(hour.outcomes.succeeded ?? 0) +
													(hour.outcomes.landed_unverified ?? 0),
											)}
										</TableCell>
										<TableCell label={COLUMNS[3]}>
											{machine.lastSeen ? absoluteTime(machine.lastSeen) : "—"}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				) : (
					<Text tone="secondary">No activity reported yet.</Text>
				)}
			</CardContent>
		</Card>
	);
}
