import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	findSiteUpgradeWork,
	listSiteVersionProjects,
	saveSiteVersionReport,
} from "./site-versions";

it("scopes version reports to configured projects and preserves unrelated metadata", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'org-a'), ('org-b', 'B', 'org-b')",
	);
	const project = (
		id: string,
		org: string,
		metadata: string,
		archivedAt: string | null = null,
	) =>
		engine.query(
			"INSERT INTO projects (id, org_id, key, name, metadata, archived_at, created_at) VALUES ($1, $2, $1, $1, $3::jsonb, $4, '2026-01-01')",
			[id, org, metadata, archivedAt],
		);
	await project(
		"site-project",
		"org-a",
		JSON.stringify({
			siteVersionCheck: { enabled: true },
			other: { keep: true },
		}),
	);
	await project(
		"other-project",
		"org-b",
		JSON.stringify({ siteVersionCheck: { enabled: true } }),
	);
	await project("disabled", "org-a", "{}");
	await project(
		"archived",
		"org-a",
		JSON.stringify({ siteVersionCheck: { enabled: true } }),
		"2026-01-01",
	);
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
	).toEqual(["site-project"]);
	const report = {
		checkedAt: "2026-01-01T00:00:00Z",
		productRevision: "a".repeat(40),
		sites: [],
		alerts: [],
	};
	const metadata = async () =>
		(
			await engine.query<{ metadata: unknown }>(
				"SELECT metadata FROM projects WHERE id = $1",
				["site-project"],
			)
		).rows[0]!.metadata;
	await saveSiteVersionReport(db, "site-project", "org-b", report);
	expect(await metadata()).not.toHaveProperty("siteVersionReport");
	await saveSiteVersionReport(db, "site-project", "org-a", report);
	expect(await metadata()).toEqual({
		siteVersionCheck: { enabled: true },
		other: { keep: true },
		siteVersionReport: report,
	});
});
