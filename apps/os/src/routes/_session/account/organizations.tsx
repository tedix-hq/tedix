import { Plus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { resolveOsPlatformDomain, resolveOsTenant } from "@/shared/os-tenant";
import { useEffect, useMemo } from "react";
import {
	buildLauncherWorkspacesFromDirectory,
	buildLocalLauncherWorkspaces,
	buildTenantOsHandoffUrl,
	collectAuthorizedReturnOrigins,
	getLauncherNextPath,
	getLauncherReturnTarget,
	isReturnTargetAuthorized,
	withLauncherNextPath,
} from "@/account/launcher-routing";
import { OrganizationLauncherContent } from "@/account/organization-launcher-content";
import { useOsOnboardingState } from "@/account/use-os-onboarding-state";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListSkeleton } from "@/components/list-skeleton";
import { myWorkspacesDirectoryQueryOptions } from "@/lib/query-options/admin";
import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";
import { AccountFrame } from "@/account/account-frame";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOsIdentity } from "@/lib/use-os-identity";

// Canonical full-page ORGANIZATION destination. Reachable from the apex (which
// redirects `/` here) and, later, from a tenant OsShell "switch organization"
// affordance. First-run naming is no longer muxed into this component — when the
// caller still needs onboarding it hands off to `/account/onboarding`.
export const Route = createFileRoute("/_session/account/organizations")({
	component: AccountOrganizationsRoute,
});

function AccountOrganizationsRoute() {
	useDocumentTitle(IDENTITY_JOURNEY_COPY.workspaceSelection.title);
	const tenant = resolveOsTenant(window.location.hostname);
	const osPlatformDomain = resolveOsPlatformDomain(window.location.hostname);
	const localEvaluation = tenant.kind === "local";
	const identity = useOsIdentity();
	const returnTarget = useMemo(
		() => getLauncherReturnTarget(window.location.search),
		[],
	);
	// First-run detection stays on the OS-membership projection (listOsMine +
	// bootstrap): it decides whether the caller still needs onboarding.
	const {
		organizations,
		items,
		onboardingOwner,
		isLoading,
		error,
		refetch: refetchOnboardingState,
	} = useOsOnboardingState();
	// The cross-surface picker and the returnTo trust root come from the
	// directory. It is the authority for which member surfaces are provisioned
	// and where each one lives. The local lane has no directory.
	const directory = useQuery({
		...myWorkspacesDirectoryQueryOptions(),
		enabled: !localEvaluation,
	});
	const records = directory.data?.data ?? [];
	const authorizedOrigins = useMemo(
		() => collectAuthorizedReturnOrigins(records, osPlatformDomain),
		[osPlatformDomain, records],
	);
	const directoryReady = localEvaluation || directory.isSuccess;
	const returnAuthorized = returnTarget
		? isReturnTargetAuthorized(returnTarget, authorizedOrigins)
		: false;

	useEffect(() => {
		if (directoryReady && returnTarget && returnAuthorized) {
			window.location.replace(buildTenantOsHandoffUrl(returnTarget));
		}
	}, [directoryReady, returnAuthorized, returnTarget]);

	const nextPath = useMemo(
		() => getLauncherNextPath(window.location.search),
		[],
	);
	const workspaces = useMemo(
		() =>
			withLauncherNextPath(
				localEvaluation
					? buildLocalLauncherWorkspaces(items, window.location.port)
					: buildLauncherWorkspacesFromDirectory(records, osPlatformDomain),
				nextPath,
			),
		[localEvaluation, items, nextPath, osPlatformDomain, records],
	);

	// One organization on this computer is nothing to choose from.
	const onlyLocalOs =
		localEvaluation && !returnTarget && workspaces.length === 1
			? workspaces[0]?.surfaces[0]?.href
			: undefined;
	useEffect(() => {
		if (onlyLocalOs) window.location.replace(onlyLocalOs);
	}, [onlyLocalOs]);

	const isOpening =
		(directoryReady && returnTarget && returnAuthorized) || onlyLocalOs;
	const isPending =
		isLoading || (!localEvaluation && directory.isLoading) || isOpening;
	const directoryFailed = organizations.isError || directory.isError;
	const preparationError = items.length === 0 ? error : null;

	if (
		!isPending &&
		!directoryFailed &&
		!preparationError &&
		items.length === 0 &&
		onboardingOwner
	) {
		return (
			<Navigate to="/account/onboarding" search={{ new: undefined }} replace />
		);
	}

	return (
		<AccountFrame
			activePath="/account/organizations"
			email={identity.email}
			signOut={!localEvaluation}
			title={localEvaluation ? "Open your local OS" : "Organizations"}
			description={
				localEvaluation
					? "Your local OS data stays on this machine."
					: "Open an organization or use its connected services."
			}
			actions={
				localEvaluation ? null : (
					<Button render={<a href="/account/onboarding?new=1" />} size="sm">
						<Plus size={15} aria-hidden="true" />
						New organization
					</Button>
				)
			}
		>
			{isPending ? (
				<div
					role="status"
					aria-busy="true"
					aria-label={
						isOpening ? "Opening your organization" : "Loading organizations"
					}
				>
					<ListSkeleton rowClassName="h-15 max-[460px]:h-17" />
				</div>
			) : directoryFailed ? (
				<LoadError
					title="Could not load your organizations"
					error={organizations.error ?? directory.error}
					onRetry={() => {
						refetchOnboardingState();
						if (!localEvaluation) void directory.refetch();
					}}
					retrying={organizations.isFetching || directory.isFetching}
				/>
			) : preparationError ? (
				<LoadError
					title="Could not prepare your organization"
					error={preparationError}
					onRetry={refetchOnboardingState}
				/>
			) : (
				<OrganizationLauncherContent
					workspaces={workspaces}
					blockedReturnTarget={Boolean(returnTarget && !returnAuthorized)}
					localEvaluation={localEvaluation}
					onLeft={
						localEvaluation
							? undefined
							: () => {
									void directory.refetch();
									void organizations.refetch();
								}
					}
				/>
			)}
		</AccountFrame>
	);
}
