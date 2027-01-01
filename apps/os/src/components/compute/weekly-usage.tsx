import { useQuery } from "@tanstack/react-query";
import type {
	WeeklyUsage as WeeklyUsageData,
	WeeklyUsageRow,
	WeeklyUsageRun,
} from "@tedix/api-contract/schemas/billing-weekly-usage";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { ListEmpty } from "@/components/list-state";
import {
	formatCount,
	formatCredits,
	useOsFormattingPreferences,
} from "@/lib/format";
import { orpcErrorCode } from "@/lib/orpc-error";
import { weeklyUsageQueryOptions } from "@/lib/query-options/billing";
import { absoluteDate } from "@/lib/time";
import { UsageTable } from "./usage-table";

const DAY_MS = 86_400_000;

function shiftWeek(monday: string, weeks: number) {
	return new Date(Date.parse(monday) + weeks * 7 * DAY_MS)
		.toISOString()
		.slice(0, 10);
}

/** The week's days, which are UTC days like every usage figure. */
function weekLabel(from: string) {
	const sunday = new Date(Date.parse(from) + 6 * DAY_MS).toISOString();
	return `${absoluteDate(from)} – ${absoluteDate(sunday)}`;
}

const RUN_KINDS: Record<WeeklyUsageRun["kind"], string> = {
	work: "Work run",
	chat: "Chat reply",
	home: "Home run",
	skill: "Skill run",
	tedi: "Tedi run",
	other: "Run",
};

function RunList({ label, runs }: { label: string; runs: WeeklyUsageRun[] }) {
	return (
		<ul aria-label={label} className="grid gap-2">
			{runs.map((run) => {
				const name = run.title ?? RUN_KINDS[run.kind];
				return (
					<li key={run.runId} className="grid gap-1 [overflow-wrap:anywhere]">
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
							{run.href ? (
								<Link variant="record" href={run.href}>
									{name}
								</Link>
							) : (
								<Text>{name}</Text>
							)}
							{run.status === "failed" && <Badge variant="error">Failed</Badge>}
							{run.status === "stopped" && (
								<Badge variant="warning">Stopped</Badge>
							)}
							{run.status === "running" && (
								<Badge variant="secondary">Still running</Badge>
							)}
						</div>
						<Text tone="secondary">
							{[
								`${formatCredits(run.credits)}`,
								run.title ? RUN_KINDS[run.kind] : null,
								run.person,
								run.tedi,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
					</li>
				);
			})}
		</ul>
	);
}

function Breakdown({
	label,
	nameHeader,
	rows,
	unnamed,
}: {
	label: string;
	nameHeader: string;
	rows: WeeklyUsageRow[];
	unnamed: string;
}) {
	return (
		<PageSection>
			<SectionTitle>{label}</SectionTitle>
			<UsageTable
				label={label}
				emptyTitle="No credits recorded"
				rows={rows}
				rowKey={(row) => row.id ?? ""}
				nameHeader={nameHeader}
				name={(row) => row.name ?? unnamed}
				metrics={[
					{ label: "Credits", value: (row) => formatCount(row.credits) },
					{ label: "Tasks finished", value: (row) => formatCount(row.tasks) },
					{ label: "Files", value: (row) => formatCount(row.files) },
					{ label: "Replies", value: (row) => formatCount(row.messages) },
				]}
			/>
		</PageSection>
	);
}

function ResultList({
	title,
	total,
	results,
}: {
	title: string;
	total: number;
	results: WeeklyUsageData["tasks"];
}) {
	if (!results.length) return null;
	return (
		<PageSection>
			<SectionTitle>{title}</SectionTitle>
			<ul aria-label={title} className="grid gap-1 [overflow-wrap:anywhere]">
				{results.map((result) => (
					<li key={result.id}>
						<Link variant="record" href={result.href}>
							{result.title}
						</Link>
					</li>
				))}
			</ul>
			{total > results.length && (
				<Text tone="secondary">
					Showing {results.length} of {formatCount(total)}.
				</Text>
			)}
		</PageSection>
	);
}

function Week({ data }: { data: WeeklyUsageData }) {
	if (!data.recorded)
		return (
			<ListEmpty
				title="No usage was recorded in this week"
				description="Choose another week."
			/>
		);
	const { totals, unsuccessful } = data;
	return (
		<>
			<dl className="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-4">
				{[
					["Credits", data.totalCredits],
					["Tasks finished", totals.tasks],
					["Files", totals.files],
					["Replies", totals.messages],
				].map(([label, value]) => (
					<div key={label}>
						<dt className="type-tedix-label text-kumo-subtle">{label}</dt>
						<dd className="type-tedix-title">{formatCount(Number(value))}</dd>
					</div>
				))}
			</dl>
			{data.scope === "organization" && (
				<Breakdown
					label="Credits by person"
					nameHeader="Person"
					rows={data.people}
					unnamed="No person (automatic work)"
				/>
			)}
			<Breakdown
				label="Credits by tedi"
				nameHeader="Tedi"
				rows={data.tedis}
				unnamed="No tedi"
			/>
			<Breakdown
				label="Credits by project"
				nameHeader="Project"
				rows={data.projects}
				unnamed="Not linked to a project"
			/>
			{data.topRuns.length > 0 && (
				<PageSection>
					<SectionTitle>Most expensive runs</SectionTitle>
					<RunList label="Most expensive runs" runs={data.topRuns} />
				</PageSection>
			)}
			<PageSection>
				<SectionTitle>Failed and stopped runs</SectionTitle>
				<Text tone="secondary">
					{unsuccessful.count === 0
						? "No recorded run failed or was stopped."
						: `${formatCount(unsuccessful.count)} ${unsuccessful.count === 1 ? "run" : "runs"}, ${formatCredits(unsuccessful.credits)}.`}
					{data.unknownRuns > 0 &&
						` The outcome of ${formatCount(data.unknownRuns)} ${data.unknownRuns === 1 ? "run" : "runs"} is not recorded.`}
				</Text>
				{unsuccessful.runs.length > 0 && (
					<RunList label="Failed and stopped runs" runs={unsuccessful.runs} />
				)}
			</PageSection>
			<ResultList
				title="Finished tasks"
				total={totals.tasks}
				results={data.tasks}
			/>
			<ResultList
				title="Files made"
				total={totals.files}
				results={data.files}
			/>
		</>
	);
}

/**
 * What one week's credits paid for. Billing access shows the organization;
 * everyone else sees their own use, which the API decides.
 */
export function WeeklyUsage() {
	useOsFormattingPreferences();
	const [week, setWeek] = useState<string>();
	const query = useQuery({
		...weeklyUsageQueryOptions(week),
		staleTime: 30_000,
	});
	// Accounts without Tedix credits have no weeks to show.
	if (query.isError && orpcErrorCode(query.error) === "NOT_FOUND") return null;
	const data = query.data;
	const isLatest = data !== undefined && Date.parse(data.to) > Date.now();
	return (
		<PageSection className="mt-8">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>What credits paid for</SectionTitle>
					<SectionDescription>
						{data?.scope === "own"
							? "Your own use, one week at a time. Weeks are Monday to Sunday, UTC."
							: "One week at a time. Weeks are Monday to Sunday, UTC."}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{data && (
				<div className="flex flex-wrap items-center gap-2">
					<div className="w-full sm:w-auto">
						<Text>{weekLabel(data.from)}</Text>
					</div>
					<Button
						variant="secondary"
						onClick={() => setWeek(shiftWeek(data.week, -1))}
					>
						Previous week
					</Button>
					<Button
						variant="secondary"
						disabled={isLatest}
						onClick={() => setWeek(shiftWeek(data.week, 1))}
					>
						Next week
					</Button>
				</div>
			)}
			{query.isPending ? (
				<div role="status" aria-busy="true" aria-label="Loading weekly usage">
					<ListSkeleton />
				</div>
			) : query.isError ? (
				<LoadError
					title="The week could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			) : (
				<Week data={query.data} />
			)}
		</PageSection>
	);
}
