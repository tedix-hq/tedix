import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getSkillPortfolioBalance,
	getSkillPortfolioBalanceByTedi,
} from "./skill-portfolio";

it("excludes foreign and out-of-scope skills from each tedi's portfolio", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
			INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-1', 'org-1', 'First', 'first'), ('tedi-2', 'org-2', 'Second', 'second');
			INSERT INTO apps (id, organization_id, name, slug) VALUES ('app-1', 'org-1', 'App', 'app');
			INSERT INTO skill_entries(id, organization_id, tedi_id, title, content, lifecycle_state, pace_layer, app_id) VALUES
				('owned', 'org-1', 'tedi-1', 'Owned', '', 'active', 'differentiation', NULL),
				('org-wide', 'org-1', NULL, 'Org-wide', '', 'active', 'innovation', NULL),
				('app-only', 'org-1', 'tedi-1', 'App-only', '', 'active', 'innovation', 'app-1'),
				('archived', 'org-1', 'tedi-1', 'Archived', '', 'archived', 'innovation', NULL),
				('foreign', 'org-2', 'tedi-2', 'Foreign', '', 'active', 'innovation', NULL)
		`);
		const byTedi = await getSkillPortfolioBalanceByTedi(db, "org-1");
		const owned = await getSkillPortfolioBalance(db, "org-1", {
			tediId: "tedi-1",
		});
		expect(owned.totalSkills).toBe(1);
		expect([...byTedi]).toEqual([["tedi-1", owned]]);
	} finally {
		await close();
	}
});
