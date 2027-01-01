import { matchOsPage } from "@/lib/os-navigation";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useQuery } from "@tanstack/react-query";
import { Breadcrumbs } from "@/components/kumo/breadcrumbs";
import { Skeleton } from "@/components/kumo/skeleton";
import { resolveOsShellRouteContext } from "@/lib/os-shell-navigation";
import {
	appDetailQueryOptions,
	catalogAppDetailQueryOptions,
} from "@/lib/query-options/apps";
import {
	outputDetailQueryOptions,
	workspaceDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { sitesQueryOptions } from "@/lib/query-options/sites";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";

function OutputBreadcrumbs({ pathname, id }: { pathname: string; id: string }) {
	const { data, error } = useQuery(outputDetailQueryOptions(id));
	const context = resolveOsShellRouteContext(pathname, {
		output: isWorkspaceAccessDenied(error) ? undefined : data?.output.title,
	});
	return <RouteBreadcrumbs context={context} pathname={pathname} />;
}

function SkillBreadcrumbs({ pathname, id }: { pathname: string; id: string }) {
	const { data } = useQuery(skillDetailQueryOptions(id));
	const context = resolveOsShellRouteContext(pathname, {
		skill: data?.entry?.title,
	});
	return <RouteBreadcrumbs context={context} pathname={pathname} />;
}

function AppBreadcrumbs({ pathname, id }: { pathname: string; id: string }) {
	const { data } = useQuery(appDetailQueryOptions(id));
	const context = resolveOsShellRouteContext(pathname, {
		app: data?.app?.name,
	});
	return <RouteBreadcrumbs context={context} pathname={pathname} />;
}

function CatalogAppBreadcrumbs({
	pathname,
	slug,
}: {
	pathname: string;
	slug: string;
}) {
	const { data } = useQuery(catalogAppDetailQueryOptions(slug));
	const context = resolveOsShellRouteContext(pathname, {
		catalogApp: data?.name,
	});
	return <RouteBreadcrumbs context={context} pathname={pathname} />;
}

function SiteBreadcrumbs({ pathname, id }: { pathname: string; id: string }) {
	const { data } = useQuery(sitesQueryOptions());
	const context = resolveOsShellRouteContext(pathname, {
		site: data?.sites.find((site) => site.id === id)?.name,
	});
	return <RouteBreadcrumbs context={context} pathname={pathname} />;
}

function WorkspaceBreadcrumbs({ id }: { id: string }) {
	const { data, isPending } = useQuery(workspaceDetailQueryOptions(id));
	return (
		<Breadcrumbs
			items={[
				{ label: "Workspaces", href: "/workspaces" },
				{
					label: data?.workspace.name ?? "Workspace",
					content: isPending ? (
						<Skeleton className="h-4 w-24 max-w-full" />
					) : undefined,
				},
			]}
		/>
	);
}

export function OsShellBreadcrumbs({ pathname }: { pathname: string }) {
	const workspaceId = /^\/workspace\/([^/]+)$/.exec(pathname)?.[1];
	if (workspaceId) return <WorkspaceBreadcrumbs id={workspaceId} />;
	const outputId = /^\/outputs\/([^/]+)/.exec(pathname)?.[1];
	if (outputId) return <OutputBreadcrumbs pathname={pathname} id={outputId} />;
	const skillId = /^\/skills\/([^/]+)/.exec(pathname)?.[1];
	if (skillId) return <SkillBreadcrumbs pathname={pathname} id={skillId} />;
	const appId = /^\/apps\/([^/]+)/.exec(pathname)?.[1];
	if (appId) return <AppBreadcrumbs pathname={pathname} id={appId} />;
	const catalogSlug = /^\/explore\/apps\/([^/]+)$/.exec(pathname)?.[1];
	if (catalogSlug)
		return (
			<CatalogAppBreadcrumbs
				pathname={pathname}
				slug={decodeURIComponent(catalogSlug)}
			/>
		);
	const siteId = /^\/sites\/([^/]+)/.exec(pathname)?.[1];
	if (siteId) return <SiteBreadcrumbs pathname={pathname} id={siteId} />;
	const context = resolveOsShellRouteContext(pathname);
	return <RouteBreadcrumbs context={context} pathname={pathname} />;
}

function RouteBreadcrumbs({
	context,
	pathname,
}: {
	context: ReturnType<typeof resolveOsShellRouteContext>;
	pathname: string;
}) {
	const page = matchOsPage(pathname)?.page;
	const labels = context.crumbs.map((crumb) => crumb.label);
	if (page?.breadcrumb === "parent") labels.push(page.label);
	// Settings pages name their area in the tab title too, so a tab reads
	// "Settings · Routing" rather than a bare "Routing".
	if (page?.settings && context.section) labels.unshift(context.section);
	useDocumentTitle(`${labels.join(" · ")} · Tedix`);
	return <Breadcrumbs items={context.crumbs} section={context.section} />;
}
