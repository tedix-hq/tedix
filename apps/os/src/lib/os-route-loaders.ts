type Loaders = typeof import("./os-route-loaders-impl");
type LoaderName = {
	[K in keyof Loaders]: K extends `prefetch${string}Route` ? K : never;
}[keyof Loaders];

const loadRouteLoaders = () => import("./os-route-loaders-impl");

function demandLoaded<K extends LoaderName>(name: K): Loaders[K] {
	return ((...args: unknown[]) =>
		loadRouteLoaders().then((loaders) => {
			const loader = loaders[name] as (...values: unknown[]) => unknown;
			return loader(...args);
		})) as Loaders[K];
}

export const prefetchAdminApiKeysRoute = demandLoaded(
	"prefetchAdminApiKeysRoute",
);
export const prefetchAdminConnectionsRoute = demandLoaded(
	"prefetchAdminConnectionsRoute",
);
export const prefetchAdminOrganizationRoute = demandLoaded(
	"prefetchAdminOrganizationRoute",
);
export const prefetchAdminBillingRoute = demandLoaded(
	"prefetchAdminBillingRoute",
);
export const prefetchAdminPaymentsRoute = demandLoaded(
	"prefetchAdminPaymentsRoute",
);
export const prefetchAuditRoute = demandLoaded("prefetchAuditRoute");
export const prefetchSkillsRoute = demandLoaded("prefetchSkillsRoute");
export const prefetchSkillDetailRoute = demandLoaded(
	"prefetchSkillDetailRoute",
);
export const prefetchSkillOverviewRoute = demandLoaded(
	"prefetchSkillOverviewRoute",
);
export const prefetchSkillRunsRoute = demandLoaded("prefetchSkillRunsRoute");
export const prefetchSkillVersionsRoute = demandLoaded(
	"prefetchSkillVersionsRoute",
);
export const prefetchSkillSettingsRoute = demandLoaded(
	"prefetchSkillSettingsRoute",
);
export const prefetchSkillSourceRoute = demandLoaded(
	"prefetchSkillSourceRoute",
);
export const prefetchSidebarAppRoute = demandLoaded("prefetchSidebarAppRoute");
export const prefetchCatalogRoute = demandLoaded("prefetchCatalogRoute");
export const prefetchCatalogDetailRoute = demandLoaded(
	"prefetchCatalogDetailRoute",
);
