import {
	AdminOrganizationBody,
	OrganizationPagePending,
} from "@/components/admin-organization-body";
import { LoadError } from "@/components/kumo/alert";
import { PageShell } from "@/components/kumo/page-shell";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { isLocalSession } from "@/lib/local-inference";

// The organization and authority come from the current session context.
// The API checks permissions independently on every read and write.
export function AdminOrganizationPage() {
	const context = useOsOperationalContext();

	return (
		<PageShell
			width="md"
			title="Organization profile"
			description={
				isLocalSession()
					? "Your organization’s name, address, look and how people sign in."
					: "Your organization’s name, address, look, plan and how people sign in."
			}
		>
			{context.isPending ? (
				<OrganizationPagePending />
			) : context.isError || !context.data ? (
				<LoadError
					title="Organization settings are unavailable"
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
				/>
			) : (
				<AdminOrganizationBody
					organizationId={context.data.organization.id}
					isOwner={context.data.authority.role === "owner"}
					canManageBilling={context.data.authority.permissions.includes(
						"billing:manage",
					)}
				/>
			)}
		</PageShell>
	);
}
