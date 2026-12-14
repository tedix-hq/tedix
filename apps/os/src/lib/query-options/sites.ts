import { osQuery } from "@/lib/os-query-options";

export const sitesQueryOptions = () =>
	osQuery.sites.list.queryOptions({ input: {} });

export const siteRecoveryManifestQueryOptions = (siteId: string) =>
	osQuery.sites.getRecoveryManifest.queryOptions({ input: { siteId } });

export const siteDeprovisionPlanQueryOptions = (siteId: string) =>
	osQuery.sites.getDeprovisionPlan.queryOptions({ input: { siteId } });

export const siteDeprovisionStatusQueryOptions = (siteId: string) =>
	osQuery.sites.getDeprovisionStatus.queryOptions({ input: { siteId } });

export const docsSiteWorkspaceQueryOptions = (siteId: string) =>
	osQuery.docs.getWorkspace.queryOptions({ input: { siteId } });

export const docsChangeDiffQueryOptions = (changeId: string) =>
	osQuery.docs.getDiff.queryOptions({ input: { changeId } });

export const sitesReconciliationQueryOptions = () =>
	osQuery.sites.getReconciliation.queryOptions({ input: {} });
