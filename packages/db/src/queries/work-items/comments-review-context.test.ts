import { describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listRecentWorkItemComments } from "./comments";

describe("recent Work review observations", () => {
	it("scopes the latest comments before limiting and retains their authors", async ({
		onTestFinished,
	}) => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
			INSERT INTO organizations(id, name, slug)
			VALUES ('harbor', 'Harbor', 'harbor'), ('other', 'Other', 'other');
			INSERT INTO work_items(id, org_id, title, admission_spec_revision, created_at)
			VALUES ('reply', 'harbor', 'Reply', 'test', '2026-10-17'),
			       ('different', 'harbor', 'Different', 'test', '2026-10-17');
		`);
		const insert = (
			id: string,
			orgId: string,
			workId: string,
			body: string,
			at: string,
		) =>
			engine.query(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES($1,$2,$3,'external_agent','fictional-source-lane',$4,$5)",
				[id, orgId, workId, body, at],
			);
		for (let n = 0; n < 8; n++)
			await insert(
				`comment-${n}`,
				"harbor",
				"reply",
				`Source ${n}`,
				`2026-10-17T10:00:0${n}.000Z`,
			);
		await insert(
			"foreign",
			"other",
			"reply",
			"Foreign secret",
			"2026-10-17T11:00:00.000Z",
		);
		await insert(
			"other-work",
			"harbor",
			"different",
			"Other Work secret",
			"2026-10-17T11:00:00.000Z",
		);
		await insert(
			"tie-a",
			"harbor",
			"reply",
			"Tie A",
			"2026-10-17T10:00:08.000Z",
		);
		await insert(
			"tie-b",
			"harbor",
			"reply",
			"Tie B",
			"2026-10-17T10:00:08.000Z",
		);
		const result = await listRecentWorkItemComments(db, {
			orgId: "harbor",
			workItemId: "reply",
			limit: 3,
		});
		expect(result.map((row) => row.id)).toEqual([
			"tie-b",
			"tie-a",
			"comment-7",
		]);
		expect(result[0]).toMatchObject({
			authorType: "external_agent",
			authorId: "fictional-source-lane",
			body: "Tie B",
			createdAt: "2026-10-17T10:00:08.000Z",
		});
	});
});
