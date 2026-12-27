import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionDescription,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Stability = Awaited<
	ReturnType<typeof osApi.cognitiveRuntime.getStability>
>["stability"];

function countOf(value: unknown, key: string): number | null {
	const count = isRecord(value) ? value[key] : undefined;
	return typeof count === "number" ? count : null;
}

/** The parts of a check a person can read; the rest stays under Advanced. */
function readableFacts(stability: Stability): Array<[string, string]> {
	const { eventLoop } = stability;
	const tasks = isRecord(stability.tasks) ? stability.tasks : {};
	const milliseconds = (value: number | undefined) =>
		value === undefined ? null : `${formatCount(Math.round(value))} ms`;
	const count = (value: number | null) =>
		value === null ? null : formatCount(value);
	const facts: Array<[string, string | null]> = [
		["Longest pause", milliseconds(eventLoop?.delayMaxMs)],
		["99 in 100 pauses are under", milliseconds(eventLoop?.delayP99Ms)],
		[
			"Share of time busy",
			eventLoop?.elu === undefined ? null : formatPercent(eventLoop.elu, 0),
		],
		["Jobs waiting", count(countOf(tasks.queue, "depth"))],
		["Scheduled jobs", count(countOf(tasks.schedules, "count"))],
		["Chat turns kept", count(countOf(tasks.state, "recentTurns"))],
	];
	return facts.filter((fact): fact is [string, string] => fact[1] !== null);
}

export function TediRuntimeStability({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const query = useQuery(
		osQuery.cognitiveRuntime.getStability.queryOptions({
			input: { tediId },
		}),
	);
	const stability = query.data?.stability;
	const facts = stability ? readableFacts(stability) : [];

	return (
		<PageSection aria-labelledby="tedi-runtime-title">
			<SectionTitle id="tedi-runtime-title">How it is running</SectionTitle>
			<SectionDescription>
				Technical checks on the program that runs this tedi. They help when it
				is slow or stops answering.
			</SectionDescription>
			{query.isPending && (
				<div
					role="status"
					aria-label="Loading the checks"
					className="grid gap-3"
				>
					<Skeleton className="h-4 w-48 max-w-full" aria-hidden="true" />
					<Skeleton className="h-10" aria-hidden="true" />
					<Skeleton className="h-10" aria-hidden="true" />
				</div>
			)}
			{query.isError && (
				<LoadError
					title="The checks could not be loaded"
					error={query.error}
					retryLabel="Try again"
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{stability && (
				<>
					<Text role="caption" tone="secondary">
						Last checked{" "}
						<time dateTime={stability.checkedAt}>
							{formatDateTime(stability.checkedAt)}
						</time>
					</Text>
					{facts.length === 0 ? (
						<Text role="body" tone="secondary">
							This tedi answered the check but reported no numbers.
						</Text>
					) : (
						<dl className="flex flex-wrap gap-x-8 gap-y-2">
							{facts.map(([label, value]) => (
								<div key={label}>
									<dt className="type-tedix-label text-kumo-subtle">{label}</dt>
									<dd className="type-tedix-body">{value}</dd>
								</div>
							))}
						</dl>
					)}
					<Collapsible>
						<CollapsibleDefaultTrigger>
							Advanced: full report
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words type-tedix-caption">
								{JSON.stringify(
									{
										eventLoop: stability.eventLoop,
										pluginHooks: stability.pluginHooks,
										startup: stability.startup,
										tasks: stability.tasks,
									},
									null,
									2,
								)}
							</pre>
						</CollapsibleDefaultContent>
					</Collapsible>
				</>
			)}
		</PageSection>
	);
}
