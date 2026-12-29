import { WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { sitesReconciliationQueryOptions } from "@/lib/query-options/sites";

export function SiteHealthMenu() {
	const queryClient = useQueryClient();
	const check = useMutation({
		mutationFn: () => osApi.sites.runReconciliation({}),
		onSuccess: () => {
			void queryClient.invalidateQueries(sitesReconciliationQueryOptions());
			toast.success("Health check finished");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "The site health check failed.")),
	});

	return (
		<RowActionsMenu label="Site actions">
			<DropdownMenuItem
				disabled={check.isPending}
				onClick={() => check.mutate()}
			>
				Check now
			</DropdownMenuItem>
		</RowActionsMenu>
	);
}

export function SiteHealthAlerts() {
	const reconciliation = useQuery(sitesReconciliationQueryOptions());

	return (
		<>
			{reconciliation.isError ? (
				<LoadError
					title="Could not load site health."
					error={reconciliation.error}
					retrying={reconciliation.isFetching}
					onRetry={() => void reconciliation.refetch()}
				/>
			) : null}
			{reconciliation.data?.issues.length ? (
				<Alert variant="warning" icon={<WarningCircle aria-hidden size={20} />}>
					<AlertTitle>Some sites need attention</AlertTitle>
					<AlertDescription>
						<ul>
							{reconciliation.data.issues.map((issue) => (
								<li key={`${issue.siteId}:${issue.code}`}>
									<Link to="/sites/$siteId" params={{ siteId: issue.siteId }}>
										{issue.slug}
									</Link>
									: {issue.detail}
								</li>
							))}
						</ul>
					</AlertDescription>
				</Alert>
			) : null}
		</>
	);
}
