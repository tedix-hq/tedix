import { sha256Hex } from "@tedix/worker-kit/crypto";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	addWorkItemComment,
	deleteWorkItemComment,
	editWorkItemComment,
} from "./comments";
import {
	organizations,
	workEvents,
	workItemComments,
	workItems,
} from "../../schema-pg/core";

const scope = { orgId: "harbor", workItemId: "reply", commentId: "c1" };
const ada = { authorType: "user", authorId: "ada" } as const;
const createdAt = "2026-10-17T10:00:00.000Z";

async function seedComment(db: DbClient, recordActivity: boolean) {
	await db.insert(organizations).values({
		id: scope.orgId,
		name: "Harbor",
		slug: "harbor",
	});
	await db.insert(workItems).values({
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
	it("edits only as the author and updates the activity JSON", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		const editedAt = "2026-10-17T11:00:00.000Z";
		// A comment watch matches the first posted text, so an edit keeps its hash.
		const postedTextHash = await sha256Hex("First");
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
		expect(
			await db.select({ payload: workEvents.payload }).from(workEvents),
		).toEqual([
			{
				payload: {
					summary: "First",
					commentId: scope.commentId,
					activityKind: "reply",
					postedTextHash,
				},
			},
		]);
		expect(await edit(ada.authorId)).toMatchObject({
			body: "Second",
			metadata: { activityKind: "reply", editedAt },
		});
		expect(
			await db.select({ payload: workEvents.payload }).from(workEvents),
		).toEqual([
			{
				payload: {
					summary: "Second",
					commentId: scope.commentId,
					activityKind: "reply",
					postedTextHash,
					editedAt,
				},
			},
		]);
	}, 120_000);

	it("lets only the author delete on Postgres", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await seedComment(db, false);
		const persisted = () =>
			db.select({ id: workItemComments.id }).from(workItemComments);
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
