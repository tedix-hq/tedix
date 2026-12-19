import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { workspaceInspectionQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workspaceActivityEntries } from "./workspace-activity-entries";
import { WorkspaceInspectionHistory } from "./workspace-inspection-history";

export function InspectedActivity({ workspaceId }: { workspaceId: string }) {
	const inspection = workspaceInspectionQuery(workspaceId);
	const activity = useQuery(
		inspection.osWorkspaces.workspaces.activity.queryOptions({
			input: { workspaceId, kinds: ["output", "run"], limit: 50 },
		}),
	);
	if (activity.isPending) return <ListSkeleton />;
	if (activity.isError)
		return (
			<LoadError
				title="Activity could not be loaded"
				error={activity.error}
				onRetry={() => void activity.refetch()}
				retrying={activity.isFetching}
			/>
		);
	const entries = workspaceActivityEntries(activity.data.items, workspaceId);
	return (
		<div className="grid gap-4">
			<WorkspaceInspectionHistory
				workspaceId={workspaceId}
				query={inspection}
			/>
			{entries.length === 0 ? (
				<Text role="label" tone="secondary">
					Nothing recent has been recorded here.
				</Text>
			) : (
				<ol className="m-0 grid list-none gap-1 p-0">
					{entries.map((entry) => (
						<li key={entry.id} className="border-b border-kumo-hairline py-2">
							<Text as="p" role="label" className="m-0 wrap-anywhere">
								{sanitizeUntrustedText(entry.lead)}
								{entry.file
									? ` ${sanitizeUntrustedText(entry.file.title)}`
									: ""}
								{entry.tail}
							</Text>
							<Text as="span" role="caption" tone="secondary">
								<time dateTime={entry.at} title={absoluteTime(entry.at)}>
									{relativeTime(entry.at)}
								</time>
							</Text>
						</li>
					))}
				</ol>
			)}
		</div>
	);
}
