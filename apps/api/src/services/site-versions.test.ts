import { expect, it, vi } from "vite-plus/test";

const projects = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/site-versions", () => ({
	listSiteVersionProjects: projects,
	saveSiteVersionReport: vi.fn(),
	findSiteUpgradeWork: vi.fn(),
}));
import { siteVersionAlerts } from "./site-versions";

it("never reads alerts for an ordinary user and scopes admin reads to their organization", async () => {
	const db = {} as Parameters<typeof siteVersionAlerts>[0];
	projects.mockResolvedValue([]);
	expect(await siteVersionAlerts(db, "other-org", false)).toEqual([]);
	expect(projects).not.toHaveBeenCalled();
	await siteVersionAlerts(db, "other-org", true);
	expect(projects).toHaveBeenCalledWith(db, "other-org");
});
