import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

export function AgentRequestApprovalSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const cache = useQueryClient();
	const organization = useQuery(
		osQuery.organizations.get.queryOptions({ input: { organizationId } }),
	);
	const save = useMutation({
		mutationFn: (enabled: boolean) =>
			osApi.organizations.update({
				organizationId,
				metadata: {
					agentRequestApprovals: enabled ? { approver: "org_admin" } : null,
				},
			}),
		onSettled: () =>
			cache.invalidateQueries({ queryKey: osQuery.organizations.key() }),
	});
	return (
		<SettingsSection
			aria-label="Agent request approvals"
			heading="Agent request approvals"
			description="Let agents submit requests for an independent owner or admin to approve."
		>
			{organization.isPending ? (
				<div aria-busy="true" aria-label="Loading agent request approvals">
					<Skeleton className="h-6 w-64" />
				</div>
			) : organization.isError ? (
				<LoadError
					title="Agent request approvals could not be loaded"
					error={organization.error}
					onRetry={() => void organization.refetch()}
					retrying={organization.isFetching}
				/>
			) : (
				<SettingsRows>
					<SettingsRow title="Allow agent request approvals">
						<Switch
							aria-label="Allow agent request approvals"
							checked={
								save.isPending
									? save.variables
									: organization.data.metadata?.agentRequestApprovals
											?.approver === "org_admin"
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
