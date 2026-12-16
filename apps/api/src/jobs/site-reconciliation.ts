/// <reference path="../../worker-configuration.d.ts" />

const PAGE_SIZE = 100;

export async function runSiteReconciliationTick(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const { coreDb } = await import("@tedix/db/core-store/scope");
	const { listSiteReconciliationOrganizations } =
		await import("@tedix/db/queries/site-reconciliation");
	const { reconcileOrganizationSites } =
		await import("../services/site-reconciliation");
	const { inspectCmsMediaResource } =
		await import("../services/cms-media-resources");
	const db = coreDb(env);
	let organizations = 0;
	let sites = 0;
	let findings = 0;
	let afterId: string | undefined;
	for (;;) {
		const page = await listSiteReconciliationOrganizations(
			db,
			PAGE_SIZE,
			afterId,
		);
		for (const organization of page) {
			const result = await reconcileOrganizationSites({
				db,
				organizationId: organization.id,
				source: "scheduled",
				inspectCmsMedia: async (slug) =>
					(await inspectCmsMediaResource(env, slug)).state,
			});
			if (result) {
				sites += result.sitesChecked;
				findings += result.issues.length;
			}
		}
		organizations += page.length;
		if (page.length < PAGE_SIZE) break;
		afterId = page[page.length - 1]?.id;
	}
	return {
		organizations,
		sites,
		findings,
	};
}
