import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionDescription,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function plainValue(value: unknown): string {
	if (value === null || value === undefined) return "none";
	if (typeof value === "number") return String(Math.round(value * 100) / 100);
	if (typeof value === "string" || typeof value === "boolean")
		return String(value);
	if (Array.isArray(value))
		return `${value.length} ${value.length === 1 ? "item" : "items"}`;
	const fieldCount = Object.keys(value as object).length;
	return `${fieldCount} ${fieldCount === 1 ? "field" : "fields"}`;
}

function words(key: string): string {
	const spaced = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
	return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function facts(value: unknown): Array<[string, string]> {
	if (value === undefined || value === null) return [];
	if (!isRecord(value)) return [["Value", plainValue(value)]];
	return Object.entries(value).map(([k, v]) => [words(k), plainValue(v)]);
}

function Group({ title, value }: { title: string; value: unknown }) {
	const rows = facts(value);
	return (
		<div className="grid gap-1">
			<Text as="h3" role="label">
				{title}
			</Text>
			{rows.length === 0 ? (
				<Text role="body" tone="secondary">
					Nothing was reported for {title.toLowerCase()}.
				</Text>
			) : (
				<dl className="flex flex-wrap gap-x-8 gap-y-2">
					{rows.map(([label, text]) => (
						<div key={label}>
							<dt className="type-tedix-label text-kumo-subtle">{label}</dt>
							<dd className="type-tedix-body [overflow-wrap:anywhere]">
								{text}
							</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}

export function TediRuntimeStability({ tediId }: { tediId: string }) {
	const query = useQuery(
		osQuery.cognitiveRuntime.getStability.queryOptions({
			input: { tediId },
		}),
	);
	const stability = query.data?.stability;
	const eventLoop = stability?.eventLoop
		? {
				"Longest pause (ms)": stability.eventLoop.delayMaxMs,
				"Pause that 99 in 100 stay under (ms)": stability.eventLoop.delayP99Ms,
				"Share of time busy":
					stability.eventLoop.elu === undefined
						? undefined
						: `${Math.round(stability.eventLoop.elu * 100)}%`,
			}
		: undefined;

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
					<Group title="Speed of response" value={eventLoop} />
					<Group title="Add-ons" value={stability.pluginHooks} />
					<Group title="Startup" value={stability.startup} />
					<Group title="Background jobs" value={stability.tasks} />
				</>
			)}
		</PageSection>
	);
}
