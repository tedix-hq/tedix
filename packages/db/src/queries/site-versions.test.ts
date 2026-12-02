import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	findSiteUpgradeWork,
	listSiteVersionProjects,
	saveSiteVersionReport,
} from "./site-versions";

it("scopes version reports to configured projects and preserves unrelated metadata", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO work_items (id, org_id, project_id, title, created_at, admission_spec_revision) VALUES
		('other-upgrade', 'org-b', 'site-project', 'Upgrade emdash to 2.0.0', '2026-01-01', 'test'),
		('own-upgrade', 'org-a', 'site-project', 'Upgrade emdash to 2.0.0', '2026-01-02', 'test');`);
	const insert = sqlite.prepare(
		"INSERT INTO projects (id, org_id, key, name, metadata, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01')",
	);
	const project = (
		id: string,
		org: string,
		metadata: string,
		archivedAt: string | null = null,
	) => insert.run(id, org, id, id, metadata, archivedAt);
	project(
		"site-project",
		"org-a",
		JSON.stringify({
			siteVersionCheck: { enabled: true },
			other: { keep: true },
		}),
	);
	project(
		"other-project",
		"org-b",
		JSON.stringify({ siteVersionCheck: { enabled: true } }),
	);
	project("disabled", "org-a", "{}");
	project(
		"archived",
		"org-a",
		JSON.stringify({ siteVersionCheck: { enabled: true } }),
		"2026-01-01",
	);
	const db = createDbClient(createD1Facade(sqlite));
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
	await saveSiteVersionReport(db, "site-project", "org-b", report);
	expect(
		JSON.parse(
			sqlite
				.prepare("SELECT metadata FROM projects WHERE id = ?")
				.get("site-project")!.metadata as string,
		),
	).not.toHaveProperty("siteVersionReport");
	await saveSiteVersionReport(db, "site-project", "org-a", report);
	expect(
		JSON.parse(
			sqlite
				.prepare("SELECT metadata FROM projects WHERE id = ?")
				.get("site-project")!.metadata as string,
		),
	).toEqual({
		siteVersionCheck: { enabled: true },
		other: { keep: true },
		siteVersionReport: report,
	});
});
