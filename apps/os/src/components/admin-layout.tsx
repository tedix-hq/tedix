import { LoadError } from "@/components/kumo/alert";
import { RestrictedNotice } from "@/components/restricted-notice";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { resolveOsTenant } from "@/shared/os-tenant";
import { Outlet, useRouterState } from "@tanstack/react-router";
import { useContext } from "react";
import { PageShell } from "@/components/kumo/page-shell";
import { OsRoutePending } from "@/components/os-route-boundaries";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * The /admin section gate. One gate in the LAYOUT, so a page added under
 * /admin later cannot ship ungated. This is a UI-truthfulness boundary —
 * apps/api re-checks authority on every mutation; hiding the surface here
 * only keeps the product honest about what the credential can do.
 */
const ADMIN_SECTION_PERMISSIONS: readonly Permission[] = [
	"settings:manage",
	"os:admin",
];
const ADMIN_SECTION_ROLES: readonly string[] = ["owner", "admin"];

export function canAccessAdminSection(authority: {
	role: string | null;
	permissions: readonly string[];
}): boolean {
	if (ADMIN_SECTION_PERMISSIONS.some((p) => authority.permissions.includes(p)))
		return true;
	return (
		authority.role !== null && ADMIN_SECTION_ROLES.includes(authority.role)
	);
}

function AdminRestricted() {
	return (
		<PageShell
			width="md"
			title="Settings"
			description="Manage your organization and its settings."
		>
			<RestrictedNotice
				title="Only organization owners and admins can open these settings"
				description="Ask an owner or admin if you need access to these settings."
			/>
		</PageShell>
	);
}

export function AdminSectionLayout() {
	// The zero-account local lane has a synthetic identity with no Descope
	// authority; gating it would lock /admin out of local development.
	const localEvaluation =
		resolveOsTenant(window.location.hostname).kind === "local";
	const context = useOsOperationalContext();
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const routeId = useRouterState({
		select: (state) => state.matches.at(-1)?.routeId,
	});

	if (localEvaluation) return <Outlet />;
	// The OS Worker verifies each read-only agent page through the gateway.
	if (
		agent &&
		(routeId === "/_session/_tenant/admin/payments" ||
			routeId === "/_session/_tenant/admin/billing")
	)
		return <Outlet />;
	if (context.isPending) return <OsRoutePending />;
	// A failed read says nothing about authority; offer Retry, not "restricted".
	// A failed background refetch keeps the authority it already read.
	if (context.isError && !context.data)
		return (
			<PageShell
				width="md"
				title="Settings"
				description="Manage your organization and its settings."
			>
				<LoadError
					title="Your access to these settings couldn't be checked"
					error={context.error}
					onRetry={() => void context.refetch()}
					retrying={context.isFetching}
				/>
			</PageShell>
		);

	const authority = context.data?.authority;
	if (!authority || !canAccessAdminSection(authority)) {
		return <AdminRestricted />;
	}
	return <Outlet />;
}
