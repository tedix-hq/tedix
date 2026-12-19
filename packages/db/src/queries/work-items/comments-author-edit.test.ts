import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { createMigratedStore } from "../../test/migrated-stores";
import { createMigratedPostgres } from "../../test/test-postgres";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { workEvents } from "../../schema/work-events";
import { workItemComments, workItems } from "../../schema/work-items";
import {
	addWorkItemComment,
	deleteWorkItemComment,
	editWorkItemComment,
} from "./comments";

const scope = { orgId: "harbor", workItemId: "reply", commentId: "c1" };
const ada = { authorType: "user", authorId: "ada" } as const;
const createdAt = "2026-10-17T10:00:00.000Z";

async function seedComment(db: DbClient, recordActivity: boolean) {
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
		recordActivity,
		createdAt,
		metadata: { activityKind: "reply" },
	});
}

describe("author edits and deletes", () => {
	it.each(["d1", "postgres"] as const)(
		"edits only as the author and updates the activity JSON on %s",
		async (store) => {
			const { db, close } = await createMigratedStore(store);
			onTestFinished(close);
			const editedAt = "2026-10-17T11:00:00.000Z";
			await seedComment(db, true);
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
		},
		120_000,
	);

	it("lets only the author delete on Postgres", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await seedComment(db, false);
		const comments = coreTable(db, workItemComments);
		const persisted = () => db.select({ id: comments.id }).from(comments);
		expect(
			await deleteWorkItemComment(db, {
				...scope,
				authorType: "user",
				authorId: "grace",
			}),
		).toBe(false);
		expect(await persisted()).toEqual([{ id: scope.commentId }]);
		expect(await deleteWorkItemComment(db, { ...scope, ...ada })).toBe(true);
		expect(await persisted()).toEqual([]);
	});
});
