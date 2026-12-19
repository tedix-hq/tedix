import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedStore } from "../../test/migrated-stores";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";
import {
	addWorkItemComment,
	deleteWorkItemComment,
	editWorkItemComment,
} from "./comments";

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

	it.each(["d1", "postgres"] as const)(
		"edits only as the author and updates the activity record on %s",
		async (store) => {
			const { db, close } = await createMigratedStore(store);
			const createdAt = "2026-10-17T10:00:00.000Z";
			const editedAt = "2026-10-17T11:00:00.000Z";
			try {
				await db.insert(coreTable(db, organizations)).values({
					id: scope.orgId,
					name: "Harbor",
					slug: "harbor",
				});
				await db.insert(coreTable(db, workItems)).values({
					id: scope.workItemId,
					orgId: scope.orgId,
					title: "Comment thread",
					admissionSpecRevision: "rev-comment",
					createdAt,
				});
				await addWorkItemComment(db, {
					...scope,
					...ada,
					id: scope.commentId,
					body: "First",
					recordActivity: true,
					createdAt,
					metadata: { activityKind: "reply" },
				});
				const edit = (authorId: string) =>
					editWorkItemComment(db, {
						...scope,
						...ada,
						authorId,
						body: "Second",
						editedAt,
					});
				expect(await edit("grace")).toBeNull();
				const activity = coreTable(db, workEvents);
				expect(
					await db.select({ payload: activity.payload }).from(activity),
				).toEqual([
					{
						payload: {
							summary: "First",
							commentId: scope.commentId,
							activityKind: "reply",
						},
					},
				]);
				expect(await edit(ada.authorId)).toMatchObject({
					body: "Second",
					metadata: { activityKind: "reply", editedAt },
				});
				expect(
					await db.select({ payload: activity.payload }).from(activity),
				).toEqual([
					{
						payload: {
							summary: "Second",
							commentId: scope.commentId,
							activityKind: "reply",
							editedAt,
						},
					},
				]);
			} finally {
				await close();
			}
		},
		120_000,
	);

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
