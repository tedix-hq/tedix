import { EVERYONE_READER } from "../rationale-records/readable-by";
import { createMigratedPostgres } from "../../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import { tediRationaleRecords } from "../../schema-pg/tables/tedis";
import { getDecisionEpisodeProjections } from "./decision-episodes";

it("caps oversized episode requests before querying their links", async () => {
	const parameters: number[] = [];
	const { db, pg, engine, close } = await createMigratedPostgres(
		(_query, values) => parameters.push(values.length),
	);
	onTestFinished(close);
	const access = { orgId: "example-org", tediId: "example-tedi" };
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('example-org', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('example-tedi', 'example-org', 'Example', 'example');
		INSERT INTO work_items (id, org_id, title, created_at, admission_spec_revision, metadata, provenance) VALUES
			('via-metadata', 'example-org', 'Metadata link', '2026-01-02T00:00:00Z', 'test', '{"decisionId":"decision-49"}', NULL),
			('via-provenance', 'example-org', 'Provenance link', '2026-01-02T00:00:00Z', 'test', NULL, '{"decisionId":"decision-49"}');
	`);
	for (let index = 0; index < 50; index++) {
		await pg.insert(tediRationaleRecords).values({
			...access,
			id: `decision-${index}`,
			action: "Review plan",
			rationale: "Checked the proposal",
			createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
			objectiveId: `objective-${index}`,
			workItemId: `work-${index}`,
			runId: `run-${index}`,
		});
	}

	parameters.length = 0;
	const episodes = await getDecisionEpisodeProjections(
		db,
		access,
		500,
		EVERYONE_READER,
	);

	expect(episodes).toHaveLength(25);
	expect(episodes[0]).toMatchObject({ decisionId: "decision-49" });
	expect(episodes[0]?.workItemIds.toSorted()).toEqual([
		"via-metadata",
		"via-provenance",
		"work-49",
	]);
	expect(Math.max(...parameters)).toBeLessThanOrEqual(100);
});
