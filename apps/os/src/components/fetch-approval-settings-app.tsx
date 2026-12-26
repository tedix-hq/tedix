import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

/** Owners and admins choose whether a blocked web request may ask for approval. */
export function FetchApprovalSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const cache = useQueryClient();
	const organization = useQuery(
		osQuery.organizations.get.queryOptions({ input: { organizationId } }),
	);
	const save = useMutation({
		mutationFn: (sensitiveDataEgressApproval: boolean) =>
			osApi.organizations.update({
				organizationId,
				metadata: { sensitiveDataEgressApproval },
			}),
		onSettled: () =>
			cache.invalidateQueries({ queryKey: osQuery.organizations.key() }),
	});
	return (
		<SettingsSection
			aria-label="Fetch approvals"
			heading="Fetch approvals"
			description="After an agent reads sensitive data, Tedix blocks its requests to public websites. With this on, an owner or admin can approve one exact web address at a time."
		>
			{organization.isPending ? (
				<div aria-busy="true" aria-label="Loading fetch approvals">
					<Skeleton className="h-6 w-64" />
				</div>
			) : organization.isError ? (
				<LoadError
					title="Fetch approvals could not be loaded"
					error={organization.error}
					onRetry={() => void organization.refetch()}
					retrying={organization.isFetching}
				/>
			) : (
				<SettingsRows>
					<SettingsRow
						title="Allow fetch approvals"
						description="Only a person can change this. Turning it off cancels requests that are waiting."
					>
						<Switch
							aria-label="Allow fetch approvals"
							checked={
								save.isPending
									? save.variables
									: organization.data.metadata?.sensitiveDataEgressApproval ===
										true
							}
							onCheckedChange={(enabled) => save.mutate(enabled)}
							disabled={save.isPending}
						/>
					</SettingsRow>
				</SettingsRows>
			)}
			{save.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						The setting could not be saved:{" "}
						{errorMessage(save.error, "Try again.")}
					</AlertDescription>
				</Alert>
			)}
		</SettingsSection>
	);
}
