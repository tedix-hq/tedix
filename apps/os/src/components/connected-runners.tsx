import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuLinkItem } from "@/components/kumo/dropdown-menu";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { isAgentLane } from "@/lib/computer-agent-rows";
import { errorMessage } from "@/lib/orpc-error";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { runnerDisplayName } from "@/lib/runner-names";
import { relativeTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { workRefreshOptions } from "@/lib/work-refresh";
import { type RunnerStatus, runnerStatus } from "@/lib/work-runners";

type Row = {
	id: string;
	name: string;
	machine: string;
	status: RunnerStatus;
	reportedAt: string;
	[key: string]: unknown;
};

function StatusBadge({ status }: { status: RunnerStatus }) {
	return (
		<Badge appearance="dot" variant={status.variant}>
			{status.label}
		</Badge>
	);
}

function RunnerMenu() {
	return (
		<DropdownMenuLinkItem render={<OsRouterLink to="/computers" />}>
			Open in Computers
		</DropdownMenuLinkItem>
	);
}

/**
 * The runners on this organization's computers that pick up Work, one row
 * each with its latest status. Computers holds their tasks and history.
 */
export function ConnectedRunners() {
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		...workRefreshOptions,
	});
	const now = useNow(Boolean(health.data?.data.length), 30_000);
	const rows: Row[] = (health.data?.data ?? [])
		.filter((lane) => isAgentLane(lane) && !lane.retired)
		.map((lane) => ({
			id: `${lane.reporterId}:${lane.lane}`,
			name: runnerDisplayName(lane),
			machine: lane.machineName ?? lane.reporterId,
			status: runnerStatus(lane, now),
			reportedAt: lane.reportedAt,
		}))
		.sort(
			(a, b) =>
				Number(a.status.kind === "stale") - Number(b.status.kind === "stale") ||
				a.machine.localeCompare(b.machine) ||
				a.name.localeCompare(b.name),
		);
	const columns: TableColumn<Row>[] = [
		{
			header: "Agent",
			accessor: (row) => (
				<Text as="span" weight="medium" className="break-words">
					{row.name}
				</Text>
			),
		},
		{ header: "Computer", accessor: "machine", cellClassName: "break-words" },
		{
			header: "Status",
			accessor: (row) => <StatusBadge status={row.status} />,
			width: "9rem",
		},
		{
			header: "Last report",
			accessor: (row) => (
				<Text as="span" tone="secondary" className="whitespace-nowrap">
					{relativeTime(row.reportedAt)}
				</Text>
			),
			width: "8rem",
		},
	];
	const label = (row: Row) => `Actions for ${row.name} on ${row.machine}`;
	return (
		<SettingsSection
			heading="Agents on your computers"
			description="Agents on your computers that pick up Work for this organization."
			aria-label="Agents on your computers"
		>
			<DataTable
				data={rows}
				columns={columns}
				rowKey={(row) => row.id}
				scrollLabel="Agents on your computers"
				isLoading={health.isPending}
				loadingRows={2}
				error={
					health.error
						? errorMessage(health.error, "Agents could not be loaded.")
						: null
				}
				errorTitle="Agents could not be loaded"
				onRetry={() => void health.refetch()}
				emptyTitle="No agents on your computers yet"
				emptyMessage="Set up the Tedix app on a computer so its agents can pick up Work."
				rowActions={() => <RunnerMenu />}
				rowActionsLabel={label}
				collectionLabel="Agents"
				collectionItem={(row) => (
					<li className="flex min-w-0 items-start gap-3 py-3 ps-4 pe-2">
						<span className="grid min-w-0 flex-1 gap-1">
							<span className="flex min-w-0 flex-wrap items-center gap-2">
								<Text as="strong" weight="medium" className="break-words">
									{row.name}
								</Text>
								<StatusBadge status={row.status} />
							</span>
							<Text as="span" role="label" tone="secondary">
								{row.machine} · {relativeTime(row.reportedAt)}
							</Text>
						</span>
						<RowActionsMenu label={label(row)}>
							<RunnerMenu />
						</RowActionsMenu>
					</li>
				)}
			/>
		</SettingsSection>
	);
}
