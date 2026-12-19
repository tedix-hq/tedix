import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { workspaceInspectionQuery } from "@/lib/os-query-options";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function InspectedApps({ workspaceId }: { workspaceId: string }) {
	const inspection = workspaceInspectionQuery(workspaceId);
	const apps = useQuery(
		inspection.osWorkspaces.gadgets.list.queryOptions({
			input: { workspaceId, limit: 100 },
		}),
	);
	if (apps.isPending) return <ListSkeleton />;
	if (apps.isError)
		return (
			<LoadError
				title="Apps could not be loaded"
				error={apps.error}
				onRetry={() => void apps.refetch()}
				retrying={apps.isFetching}
			/>
		);
	if (apps.data.items.length === 0)
		return (
			<Text role="label" tone="secondary">
				This workspace has no apps.
			</Text>
		);
	return (
		<div className="grid gap-2">
			<Text role="label" tone="secondary">
				Apps are listed, not run: running one would act as the workspace's
				members.
			</Text>
			<Collection aria-label="Apps">
				{apps.data.items.map((app) => (
					<li key={app.id} className="grid gap-0.5 px-4 py-3">
						<Text weight="medium">{sanitizeUntrustedText(app.name)}</Text>
						{app.description ? (
							<Text role="label" tone="secondary">
								{sanitizeUntrustedText(app.description)}
							</Text>
						) : null}
					</li>
				))}
			</Collection>
		</div>
	);
}
