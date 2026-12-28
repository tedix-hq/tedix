import { migratedCoreFixture } from "../../../../test/core-postgres";
import { describe, expect, it } from "vite-plus/test";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { createTediOrSlugConflict } from "./create";

const newTedi = (id: string, organizationId: string) => ({
	id,
	organizationId,
	name: "Assistant",
	slug: "assistant",
});

describe("createTediOrSlugConflict", () => {
	it("returns CONFLICT when another organization holds the slug", async () => {
		const { db } = await migratedCoreFixture();
		await db.insert(organizations).values([
			{ id: "org-1", name: "One", slug: "one" },
			{ id: "org-2", name: "Two", slug: "two" },
		]);
		await createTediOrSlugConflict(db, newTedi("t1", "org-1"));

		await expect(
			createTediOrSlugConflict(db, newTedi("t2", "org-2")),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("returns CONFLICT for a Postgres 23505 wrapped in a query error", async () => {
		const pgDb = {
			insert: () => ({
				values: () => ({
					returning: async () => {
						throw new Error("Failed query: insert into tedis", {
							cause: Object.assign(new Error("duplicate key"), {
								code: "23505",
							}),
						});
					},
				}),
			}),
		} as never;

		await expect(
			createTediOrSlugConflict(pgDb, newTedi("t2", "org-2")),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("does not mask other failures", async () => {
		const failing = {
			insert: () => ({
				values: () => ({
					returning: async () => {
						throw new Error("connection reset");
					},
				}),
			}),
		} as never;

		await expect(
			createTediOrSlugConflict(failing, newTedi("t3", "org-1")),
		).rejects.toThrow("connection reset");
	});
});
