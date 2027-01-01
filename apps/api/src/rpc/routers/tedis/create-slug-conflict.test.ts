import { migratedCoreFixture } from "../../../../test/core-postgres";
import { describe, expect, it } from "vite-plus/test";
import { apps, organizations } from "@tedix/db/schema-pg/tables/access";
import { createTediOrSlugConflict } from "./create";

const newTedi = (id: string, organizationId: string) => ({
	id,
	organizationId,
	name: "Assistant",
	slug: "assistant",
});

describe("createTediOrSlugConflict", () => {
	it("commits a new shared agent and its gateway entry together", async () => {
		const { db, engine } = await migratedCoreFixture();
		await db
			.insert(organizations)
			.values({ id: "org-1", name: "One", slug: "one" });
		await db.insert(apps).values({
			id: "gateway",
			organizationId: "org-1",
			name: "Shared Gateway",
			slug: "one-unified",
			metadata: { mcpConfig: { authMode: "authenticated", codeMode: true } },
		});
		const agent = newTedi("t1", "org-1");
		await expect(
			createTediOrSlugConflict(db, agent, "removed-gateway"),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringContaining("check the shared gateway"),
		});
		await expect(
			createTediOrSlugConflict(db, agent, "gateway"),
		).resolves.toMatchObject(agent);
		await expect(
			createTediOrSlugConflict(db, { ...agent, slug: "different" }, "gateway"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const { rows } = await engine.query(
			"SELECT metadata #> '{mcpConfig,aggregateTedis}' AS entries FROM apps WHERE id = 'gateway'",
		);
		expect(rows).toEqual([
			{ entries: [{ slug: "assistant", surface: "full" }] },
		]);
	});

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
