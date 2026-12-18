import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { EntityAvatar } from "@/shared/entity-avatar";
import { myWorkspacesDirectoryPagesQueryOptions } from "@/lib/query-options/admin";
import { resolveOsTenant } from "@/shared/os-tenant";

/**
 * The caller's workspace directory, resolved against the tenant this OS host
 * serves. One query backs both the sidebar identity and the switcher menu.
 */
export function useOsWorkspaceDirectory() {
	const tenant = resolveOsTenant(window.location.hostname);
	const slug = tenant.kind === "tenant" ? tenant.slug : undefined;
	const query = useInfiniteQuery({
		...myWorkspacesDirectoryPagesQueryOptions(),
		enabled: Boolean(slug),
	});
	const { data, fetchNextPage, hasNextPage, isError, isFetching } = query;
	const workspaces = useMemo(
		() => data?.pages.flatMap((page) => page.data) ?? [],
		[data],
	);
	const current =
		workspaces.find((workspace) => workspace.org.slug === slug) ?? null;

	useEffect(() => {
		if (slug && !current && hasNextPage && !isFetching && !isError) {
			// The header and menu both observe this query; share the in-flight page.
			void fetchNextPage({ cancelRefetch: false });
		}
	}, [slug, current, hasNextPage, isFetching, isError, fetchNextPage]);

	return { current, query, tenant, workspaces };
}

/**
 * Sidebar header identity: the current organization's logo and display name
 * over the app label. Until the directory answers (or off a tenant host) it
 * shows the letter tile and `fallbackLabel`.
 */
export function OsOrganizationIdentity({
	fallbackLabel,
}: {
	fallbackLabel: string;
}) {
	const { current } = useOsWorkspaceDirectory();
	const name = current?.org.name || fallbackLabel;

	return (
		<>
			<EntityAvatar
				id={current?.org.organizationId ?? "organization"}
				name={name}
				image={current?.org.logoUrl}
				kind="workspace"
				className="size-6 rounded-md"
			/>
			<div className="flex min-w-0 flex-col text-left group-data-[state=collapsed]/sidebar:hidden">
				<strong className="max-w-[160px] truncate type-tedix-body font-semibold">
					{name}
				</strong>
				<span className="whitespace-nowrap text-kumo-subtle type-tedix-caption">
					OS
				</span>
			</div>
		</>
	);
}
