import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	organizationIds: Array.from(
		{ length: 150 },
		(_, index) => `org-${String(index).padStart(3, "0")}`,
	),
	reconcile: vi.fn(async () => ({ sitesChecked: 1, issues: [] })),
}));
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/site-reconciliation", () => ({
	listSiteReconciliationOrganizations: async (
		_db: unknown,
		limit: number,
		afterId?: string,
	) =>
		mocks.organizationIds
			.filter((id) => !afterId || id > afterId)
			.slice(0, limit)
			.map((id) => ({ id, slug: id })),
}));
vi.mock("../services/site-reconciliation", () => ({
	reconcileOrganizationSites: mocks.reconcile,
}));
vi.mock("../services/cms-media-resources", () => ({
	inspectCmsMediaResource: async () => ({ state: "present" }),
}));
import { runSiteReconciliationTick } from "./site-reconciliation";

it("reconciles organizations past the first page of 100", async () => {
	expect(await runSiteReconciliationTick({} as CloudflareEnv)).toMatchObject({
		organizations: 150,
		sites: 150,
	});
	const reconciled = mocks.reconcile.mock.calls.map(
		([input]) => (input as { organizationId: string }).organizationId,
	);
	expect(reconciled).toEqual(mocks.organizationIds);
	expect(reconciled).toContain("org-149");
});
