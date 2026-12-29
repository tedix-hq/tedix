import { EVERYONE_READER } from "./rationale-records/readable-by";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { listRationaleRecords } from "./rationale-records/list";

const seed = `INSERT INTO tedi_rationale_records
	(id,tedi_id,org_id,action,rationale,category,run_id,created_at)
	VALUES ('existing','tedi','org-a','action','why','custom','run','2026-01-01')`;
const parents = `
	INSERT INTO organizations (id,name,slug) VALUES ('org-a','Example','example'), ('org-b','Other','other');
	INSERT INTO tedis (id,organization_id,name,slug) VALUES ('tedi','org-a','Example','example');
`;

it("counts filtered Postgres records before pagination and after writes", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(parents + seed);
	const total = async (orgId: string, category?: string) =>
		(
			await listRationaleRecords(db, {
				orgId,
				category,
				reader: EVERYONE_READER,
			})
		).total;
	expect(await total("org-a")).toBe(1);
	expect(await total("org-b")).toBe(0);
	await engine.exec(seed.replace("'existing'", "'new'"));
	await engine.exec(seed + " ON CONFLICT DO NOTHING");
	const [first, second] = await Promise.all([
		listRationaleRecords(db, {
			orgId: "org-a",
			limit: 1,
			reader: EVERYONE_READER,
		}),
		listRationaleRecords(db, {
			orgId: "org-a",
			limit: 1,
			offset: 1,
			reader: EVERYONE_READER,
		}),
	]);
	expect(first.total).toBe(2);
	expect(first.data.map((row) => row.id)).toEqual(["new"]);
	expect(second.data.map((row) => row.id)).toEqual(["existing"]);
	expect(await total("org-a", "custom")).toBe(2);
	expect(await total("org-a", "other")).toBe(0);
	await expect(
		engine.exec(
			"UPDATE tedi_rationale_records SET org_id='org-b' WHERE id='new'",
		),
	).rejects.toThrow("rationale organization is immutable");
	expect(await total("org-a")).toBe(2);
	expect(await total("org-b")).toBe(0);
	await engine.exec(
		"UPDATE tedi_rationale_records SET outcome='done' WHERE id='existing'",
	);
	expect(await total("org-a")).toBe(2);
	await engine.exec("DELETE FROM tedi_rationale_records");
	expect(await total("org-a")).toBe(0);
	await engine.exec(seed + "; DELETE FROM tedis WHERE id='tedi'");
	expect(await total("org-a")).toBe(0);
});
