import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

const STATE_VARIANT: Record<string, BadgeVariant> = {
	healthy: "success",
	running: "secondary",
	failed: "warning",
	stale: "warning",
	missing: "warning",
	disabled: "outline",
};

const STATE_LABEL: Record<string, string> = {
	healthy: "On time",
	running: "Running",
	failed: "Failed",
	stale: "Late",
	missing: "Not seen",
	disabled: "Off",
};

const RUN_STATUS_LABEL: Record<string, string> = {
	running: "Running",
	success: "Succeeded",
	failure: "Failed",
};

const CAPACITY_LABEL: [key: string, label: string][] = [
	["diskUsedPercent", "Disk % used"],
	["memoryUsedPercent", "Memory % used"],
	["databaseConnections", "Database connections"],
	["databaseConnectionsMax", "Database connection limit"],
];

/** The self-host reporter writes a sentence; other jobs store JSON diagnostics. */
function failureSentence(error: string | null | undefined): string | null {
	return error && !error.startsWith("{") ? error : null;
}

/** Read-only freshness table for API maintenance schedules (platform admins). */
export function AdminScheduleHealth() {
	const health = useQuery(
		osQuery.controlPlane.listPlatformCronHealth.queryOptions(),
	);
	const schedules = health.data?.schedules ?? [];
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Maintenance schedule health</SectionTitle>
					<SectionDescription>
						Each maintenance job with its last run and whether it is on time.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{health.isPending ? (
				<ListSkeleton />
			) : health.isError ? (
				<LoadError
					title="Schedule health could not be loaded"
					error={health.error}
					onRetry={() => void health.refetch()}
					retrying={health.isFetching}
				/>
			) : schedules.length === 0 ? (
				<p>No maintenance schedules are registered.</p>
			) : (
				<Table scrollLabel="Maintenance schedule health">
					<TableHeader>
						<TableRow>
							<TableHead>Job</TableHead>
							<TableHead>Freshness</TableHead>
							<TableHead>Last run</TableHead>
							<TableHead>Last success</TableHead>
							<TableHead>Next expected</TableHead>
							<TableHead>
								<span className="grid gap-0.5 py-2">
									Last 24 h
									<Text as="span" role="caption" tone="secondary">
										ok / failed / running
									</Text>
								</span>
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{schedules.map((job) => {
							const failure =
								job.state === "failed"
									? failureSentence(job.latest?.error)
									: null;
							const capacity = CAPACITY_LABEL.flatMap(([key, label]) => {
								const value = job.latest?.affectedRowCounts[key];
								return value === undefined ? [] : [`${label}: ${value}`];
							}).join(" · ");
							return (
								<TableRow key={job.id}>
									<TableCell>
										{job.id}
										<Text role="caption" tone="secondary">
											{job.cron}
										</Text>
									</TableCell>
									<TableCell className="min-w-40 whitespace-normal">
										<Badge variant={STATE_VARIANT[job.state] ?? "secondary"}>
											{STATE_LABEL[job.state] ?? job.state}
										</Badge>
										{failure ? <Text role="caption">{failure}</Text> : null}
									</TableCell>
									<TableCell className="min-w-44 whitespace-normal">
										{job.latest
											? `${RUN_STATUS_LABEL[job.latest.status] ?? job.latest.status} · ${relativeTime(job.latest.startedAt)}`
											: "Never"}
										{capacity ? (
											<Text role="caption" tone="secondary">
												{capacity}
											</Text>
										) : null}
									</TableCell>
									<TableCell className="min-w-28 whitespace-normal">
										{job.lastSuccessAt ? absoluteTime(job.lastSuccessAt) : "—"}
									</TableCell>
									<TableCell className="min-w-28 whitespace-normal">
										{job.nextExpectedAt
											? absoluteTime(job.nextExpectedAt)
											: "—"}
									</TableCell>
									<TableCell>
										{job.countsLast24h.success} / {job.countsLast24h.failure} /{" "}
										{job.countsLast24h.running}
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			)}
		</PageSection>
	);
}
