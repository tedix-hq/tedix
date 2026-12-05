import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { deleteWorkItemComment, editWorkItemComment } from "./comments";

const scope = { orgId: "harbor", workItemId: "reply", commentId: "c1" };
const ada = { authorType: "user", authorId: "ada" } as const;

describe("author edits and deletes", () => {
	const setup = () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES('c1','harbor','reply','user','ada','First','2026-10-17T10:00:00.000Z')",
			)
			.run();
		return {
			sqlite,
			db: createDbQueryClient(createD1Facade(sqlite)),
		};
	};

	it("lets only the author edit, and marks the comment edited", async () => {
		const { db } = setup();
		const edit = (
			author: typeof ada | { authorType: "user"; authorId: string },
		) =>
			editWorkItemComment(db, {
				...scope,
				...author,
				body: "Second",
				editedAt: "2026-10-17T11:00:00.000Z",
			});
		expect(await edit({ authorType: "user", authorId: "grace" })).toBeNull();
		const edited = await edit(ada);
		expect(edited).toMatchObject({
			body: "Second",
			metadata: { editedAt: "2026-10-17T11:00:00.000Z" },
		});
	});

	it("lets only the author delete", async () => {
		const { db, sqlite } = setup();
		expect(
			await deleteWorkItemComment(db, {
				...scope,
				authorType: "user",
				authorId: "grace",
			}),
		).toBe(false);
		expect(await deleteWorkItemComment(db, { ...scope, ...ada })).toBe(true);
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get(),
		).toEqual({ n: 0 });
	});
});
