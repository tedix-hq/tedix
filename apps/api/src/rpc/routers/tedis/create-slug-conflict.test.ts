import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "@tedix/db/schema/control-plane";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { createTediOrSlugConflict } from "./create";

function setup() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			organizations,
			runtimeProfiles,
			policyPacks,
			workspaceTemplateSets,
			tedis,
		),
	);
	const db = createDbClient(createD1Facade(sqlite));
	return { db, sqlite };
}

const newTedi = (id: string, organizationId: string) => ({
	id,
	organizationId,
	name: "Assistant",
	slug: "assistant",
});

describe("createTediOrSlugConflict", () => {
	it("returns CONFLICT when another organization holds the slug (D1)", async () => {
		const { db } = setup();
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
