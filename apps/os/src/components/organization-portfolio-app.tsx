import { useQuery } from "@tanstack/react-query";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { PortfolioApp } from "@/components/work-portfolio-page";
import { OrganizationPortfolioForm } from "@/components/organization-portfolio-form";
import { organizationDetailQueryOptions } from "@/lib/query-options/admin";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OS_COPY } from "@/shared/os-copy";

function OrganizationPortfolio({
	settings = false,
	lead,
}: {
	settings?: boolean;
	lead?: "goals" | "projects";
}) {
	const context = useOsOperationalContext();
	const id = context.data?.organization.id ?? "";
	const detail = useQuery({
		...organizationDetailQueryOptions(id),
		enabled: Boolean(id),
	});
	if (context.isError || detail.isError)
		return (
			<LoadError
				title="Project sections unavailable"
				error={context.error ?? detail.error}
				onRetry={() => {
					void context.refetch();
					void detail.refetch();
				}}
				retrying={context.isFetching || detail.isFetching}
			/>
		);
	if (!context.data || !detail.data) return <LoadingArea className="h-24" />;
	const isOwner = context.data.authority.role === "owner";
	const canAssignGoalOwner =
		context.data.authority.authType === "user" &&
		(isOwner || context.data.authority.role === "admin");
	const buckets =
		detail.data.metadata?.portfolioBuckets ?? OS_COPY.portfolio.defaults;
	if (settings)
		return isOwner ? (
			<OrganizationPortfolioForm
				key={id}
				organizationId={id}
				initialBuckets={buckets}
			/>
		) : (
			<p>Only the organization owner can edit project sections.</p>
		);
	return (
		<PortfolioApp
			buckets={buckets}
			isOwner={isOwner}
			canRestore={isOwner || context.data.authority.role === "admin"}
			canAssignGoalOwner={canAssignGoalOwner}
			lead={lead}
			goalsOrganizationId={
				context.data.authority.permissions.includes("tedis:update")
					? id
					: undefined
			}
		/>
	);
}

export function OrganizationPortfolioApp({
	lead,
}: {
	lead?: "goals" | "projects";
}) {
	return <OrganizationPortfolio lead={lead} />;
}
export function PortfolioSettingsApp() {
	return <OrganizationPortfolio settings />;
}
