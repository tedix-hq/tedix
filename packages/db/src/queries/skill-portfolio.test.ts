import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	getSkillPortfolioBalance,
	getSkillPortfolioBalanceByTedi,
} from "./skill-portfolio";

it("excludes foreign and out-of-scope skills from each tedi's portfolio", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		sqlite.exec(`
			INSERT INTO skill_entries(id, organization_id, tedi_id, title, content, lifecycle_state, pace_layer, app_id) VALUES
				('owned', 'org-1', 'tedi-1', 'Owned', '', 'active', 'differentiation', NULL),
				('org-wide', 'org-1', NULL, 'Org-wide', '', 'active', 'innovation', NULL),
				('app-only', 'org-1', 'tedi-1', 'App-only', '', 'active', 'innovation', 'app-1'),
				('archived', 'org-1', 'tedi-1', 'Archived', '', 'archived', 'innovation', NULL),
				('foreign', 'org-2', 'tedi-2', 'Foreign', '', 'active', 'innovation', NULL)
		`);
		const db = createDbClient(createD1Facade(sqlite));
		const byTedi = await getSkillPortfolioBalanceByTedi(db, "org-1");
		const owned = await getSkillPortfolioBalance(db, "org-1", {
			tediId: "tedi-1",
		});
		expect(owned.totalSkills).toBe(1);
		expect([...byTedi]).toEqual([["tedi-1", owned]]);
	} finally {
		sqlite.close();
	}
});
