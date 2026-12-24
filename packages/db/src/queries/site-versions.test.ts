import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { findSiteUpgradeWork, listSiteVersionProjects } from "./site-versions";

it("lists active configured projects and finds upgrade Work only in its organization and project", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'org-a'), ('org-b', 'B', 'org-b')",
	);
	await engine.exec(`INSERT INTO projects (id, org_id, key, name, metadata, archived_at, created_at) VALUES
		('site-project', 'org-a', 'SITE', 'Site', '{"siteVersionCheck":{"enabled":true}}', NULL, '2026-01-01'),
		('legacy-enabled', 'org-a', 'LEGACY', 'Legacy enabled', '{"siteVersionCheck":{"enabled":1}}', NULL, '2026-01-01'),
		('string-enabled', 'org-a', 'STRING', 'String enabled', '{"siteVersionCheck":{"enabled":"true"}}', NULL, '2026-01-01'),
		('disabled', 'org-a', 'OFF', 'Disabled', '{}', NULL, '2026-01-01'),
		('archived', 'org-a', 'OLD', 'Archived', '{"siteVersionCheck":{"enabled":true}}', '2026-01-01', '2026-01-01');`);
	await engine.exec(`INSERT INTO work_items (id, org_id, project_id, title, created_at, admission_spec_revision) VALUES
		('other-upgrade', 'org-b', 'site-project', 'Upgrade emdash to 2.0.0', '2026-01-01', 'test'),
		('own-upgrade', 'org-a', 'site-project', 'Upgrade emdash to 2.0.0', '2026-01-02', 'test');`);
	expect(
		await findSiteUpgradeWork(
			db,
			"org-a",
			"site-project",
			"Upgrade emdash to 2.0.0",
		),
	).toBe("own-upgrade");
	expect(
		await findSiteUpgradeWork(
			db,
			"org-a",
			"different-project",
			"Upgrade emdash to 2.0.0",
		),
	).toBeNull();
	expect(
		(await listSiteVersionProjects(db, "org-a")).map((project) => project.id),
	).toEqual(["legacy-enabled", "site-project"]);
});
