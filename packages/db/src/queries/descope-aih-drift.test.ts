import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { loadDescopeAihD1SnapshotRows } from "./descope-aih-drift";

describe("Descope AIH drift snapshot", () => {
	it("applies the organization boundary and excludes retired tedis", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
 INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'a'), ('org-b', 'B', 'b');
 INSERT INTO apps (id, organization_id, slug, name, metadata) VALUES ('app-a','org-a','a','A','{}'), ('app-b','org-b','b','B','{}');
 INSERT INTO tedis (id, organization_id, slug, name, retired_at) VALUES
 ('tedi-a','org-a','a','A',NULL), ('tedi-retired','org-a','retired','Retired','2026-01-01'), ('tedi-b','org-b','b','B',NULL);
 `);

		const snapshot = await loadDescopeAihD1SnapshotRows(db, "org-a");

		expect(snapshot.appRows.map((row) => row.id)).toEqual(["app-a"]);
		expect(snapshot.tediRows.map((row) => row.id)).toEqual(["tedi-a"]);
	});
});
