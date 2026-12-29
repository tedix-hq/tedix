import { EVERYONE_READER } from "../rationale-records/readable-by";
import { describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	listPortableTediEdgesPage,
	listPortableTediDomainsPage,
	listPortableTediFactsPage,
	listPortableTediRationalePage,
	listPortableTediSkillsPage,
} from "./snapshot";

describe("portable tedi snapshot reads", () => {
	it("paginates exact tedi ownership and keeps graph edges closed", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.exec(`
				INSERT INTO organizations (id, name, slug)
				VALUES ('org-a', 'Example', 'example'), ('org-b', 'Other', 'other');
				INSERT INTO tedis (id, organization_id, name, slug)
				VALUES ('tedi-a', 'org-a', 'A', 'a'), ('tedi-b', 'org-a', 'B', 'b');
				INSERT INTO memory_domains (id, organization_id, name, parent_id)
				VALUES ('parent-domain', 'org-a', 'Engineering', NULL),
				       ('fact-domain', 'org-a', 'Facts', 'parent-domain'),
				       ('skill-domain', 'org-a', 'Skills', NULL),
				       ('other-domain', 'org-a', 'Unrelated', NULL),
				       ('foreign-domain', 'org-b', 'Foreign', NULL);
				INSERT INTO memory_facts (id, organization_id, tedi_id, domain_id, content, fact_type)
				VALUES ('a', 'org-a', 'tedi-a', 'fact-domain', 'Fact a', 'fact'),
				       ('b', 'org-a', 'tedi-a', NULL, 'Fact b', 'fact'),
				       ('c', 'org-a', 'tedi-b', NULL, 'Fact c', 'fact'),
				       ('d', 'org-a', NULL, NULL, 'Fact d', 'fact'),
				       ('e', 'org-b', 'tedi-a', NULL, 'Fact e', 'fact');
				INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
				VALUES ('owned', 'a', 'b', 'related_to'),
				       ('other-tedi', 'a', 'c', 'related_to'),
				       ('org-wide', 'a', 'd', 'related_to');
				INSERT INTO skill_entries (id, organization_id, tedi_id, domain_id, title, content)
				VALUES ('skill-a', 'org-a', 'tedi-a', 'skill-domain', 'A', 'Procedure A'),
				       ('skill-shared', 'org-a', NULL, 'other-domain', 'Shared', 'Procedure shared');
				INSERT INTO tedi_rationale_records (id, tedi_id, org_id, action, rationale, run_id, created_at)
				VALUES ('reason-a', 'tedi-a', 'org-a', 'decide', 'Because', 'run-a', '2026-09-28');
			`);

			await expect(
				engine.exec(
					`INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
				 VALUES ('other-org', 'a', 'e', 'related_to')`,
				),
			).rejects.toThrow(
				"memory edge endpoints must belong to the same organization",
			);

			const first = await listPortableTediFactsPage(db, "org-a", "tedi-a", {
				limit: 1,
			});
			expect(first.map((row) => row.id)).toEqual(["a"]);
			expect(
				(
					await listPortableTediFactsPage(db, "org-a", "tedi-a", {
						afterId: first[0]!.id,
					})
				).map((row) => row.id),
			).toEqual(["b"]);
			expect(
				(await listPortableTediDomainsPage(db, "org-a", "tedi-a")).map(
					(row) => row.id,
				),
			).toEqual(["fact-domain", "parent-domain", "skill-domain"]);
			expect(
				(await listPortableTediEdgesPage(db, "org-a", "tedi-a")).map(
					(row) => row.id,
				),
			).toEqual(["owned"]);
			expect(
				(await listPortableTediSkillsPage(db, "org-a", "tedi-a")).map(
					(row) => row.id,
				),
			).toEqual(["skill-a"]);
			expect(
				(
					await listPortableTediRationalePage(
						db,
						"org-a",
						"tedi-a",
						{},
						EVERYONE_READER,
					)
				).map((row) => row.id),
			).toEqual(["reason-a"]);
		} finally {
			await close();
		}
	});
});
