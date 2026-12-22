import { afterEach, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createMigratedPostgres } from "../test/test-postgres";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	appendTediMemoryDocumentVersion,
	getCurrentTediMemoryDocument,
	listCurrentTediMemoryNotes,
} from "./tedi-memory/documents";
import { listTediMemoryDocumentVersions } from "./tedi-memory/history";
import {
	moveTediMemoryStoreRoute,
	TEDI_MEMORY_MOVING_MESSAGE,
} from "./tedi-memory/routes";

let close: (() => void | Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});
async function fixture(store: "d1" | "postgres") {
	let db: DbQueryClient;
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		db = createDbQueryClient(createD1Facade(sqlite));
		close = () => sqlite.close();
	} else {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
	}
	await db.insert(coreTable(db, organizations)).values([
		{ id: "org", name: "Example", slug: "example" },
		{ id: "other-org", name: "Other", slug: "other" },
	]);
	await db.insert(coreTable(db, tedis)).values([
		{ id: "tedi", organizationId: "org", name: "Example", slug: "example" },
		{
			id: "other-tedi",
			organizationId: "other-org",
			name: "Other",
			slug: "other",
		},
	]);
	let next = 0;
	const append = (
		over: Partial<Parameters<typeof appendTediMemoryDocumentVersion>[1]>,
		options?: { fenced: boolean },
	) =>
		appendTediMemoryDocumentVersion(
			db,
			{
				id: `row-${++next}`,
				organizationId: "org",
				tediId: "tedi",
				kind: "core",
				name: "core",
				baseVersion: 0,
				sections: { project: "one" },
				charCount: 3,
				authorType: "tedi",
				authorId: "tedi",
				changeSummary: "Replaced a section",
				createdAt: "2026-11-19T10:00:00.000Z",
				keepVersions: 3,
				...over,
			},
			options,
		);
	return { db, append };
}

for (const store of ["d1", "postgres"] as const)
	describe(`tedi memory documents (${store})`, () => {
		it("rejects competing writes and prunes only the changed document's history", async () => {
			const { db, append } = await fixture(store);
			await append({});
			expect(await append({ sections: { project: "late" } })).toBe(false);
			const neighbors = [
				{ tediId: "other-tedi" },
				{ organizationId: "other-org" },
			];
			for (const neighbor of neighbors) await append(neighbor);

			const scope = {
				organizationId: "org",
				tediId: "tedi",
				kind: "core" as const,
				name: "core",
			};
			expect(await getCurrentTediMemoryDocument(db, scope)).toMatchObject({
				version: 1,
				sections: { project: "one" },
			});
			expect(
				await getCurrentTediMemoryDocument(db, { ...scope, tediId: "nobody" }),
			).toBeNull();
			expect(
				await listTediMemoryDocumentVersions(db, { ...scope, limit: 10 }),
			).toHaveLength(1);

			for (let baseVersion = 1; baseVersion < 5; baseVersion++)
				await append({ baseVersion });
			const versions = await listTediMemoryDocumentVersions(db, {
				...scope,
				limit: 10,
			});
			expect(versions.map((row) => row.version)).toEqual([5, 4, 3]);
			for (const neighbor of neighbors)
				expect(
					await getCurrentTediMemoryDocument(db, { ...scope, ...neighbor }),
				).toMatchObject({ version: 1 });
		});

		it("refuses and undoes a shared write once the organization's memory moves", async () => {
			const { db, append } = await fixture(store);
			const fenced = { fenced: true };
			expect(await append({}, fenced)).toBe(true);
			const route = {
				organizationId: "org",
				updatedBy: "operator:test",
				updatedAt: "2026-12-12T09:00:00.000Z",
			};
			expect(
				await moveTediMemoryStoreRoute(db, {
					...route,
					from: "owner",
					fromClaim: route.updatedAt,
					to: "shared",
				}),
			).toBe(false);
			expect(
				await moveTediMemoryStoreRoute(db, {
					...route,
					from: "shared",
					fromClaim: null,
					to: "importing",
				}),
			).toBe(true);
			await expect(append({ baseVersion: 1 }, fenced)).rejects.toThrow(
				TEDI_MEMORY_MOVING_MESSAGE,
			);
			const scope = {
				organizationId: "org",
				tediId: "tedi",
				kind: "core" as const,
				name: "core",
				limit: 10,
			};
			// The batch undid the new version.
			expect(
				(await listTediMemoryDocumentVersions(db, scope)).map(
					(row) => row.version,
				),
			).toEqual([1]);
			expect(
				await append(
					{ organizationId: "other-org", tediId: "other-tedi" },
					fenced,
				),
			).toBe(true);
			expect(
				await moveTediMemoryStoreRoute(db, {
					...route,
					from: "importing",
					fromClaim: "2026-12-12T08:00:00.000Z",
					to: "shared",
				}),
			).toBe(false);
			expect(
				await moveTediMemoryStoreRoute(db, {
					...route,
					from: "importing",
					fromClaim: route.updatedAt,
					to: "shared",
				}),
			).toBe(true);
			expect(await append({ baseVersion: 1 }, fenced)).toBe(true);
		});

		it("lists each note once at its newest version and leaves removed notes out", async () => {
			const { db, append } = await fixture(store);
			const note = { kind: "note" as const, sections: null };
			await append({
				...note,
				name: "deploys",
				description: "old",
				content: "a",
			});
			await append({
				...note,
				name: "deploys",
				baseVersion: 1,
				description: "How deploys go",
				content: "ab",
				charCount: 2,
			});
			await append({ ...note, name: "gone", description: "x", content: "x" });
			await append({ ...note, name: "gone", baseVersion: 1, removed: true });
			await append({ ...note, name: "theirs", tediId: "other-tedi" });

			expect(
				await listCurrentTediMemoryNotes(db, {
					organizationId: "org",
					tediId: "tedi",
				}),
			).toEqual([
				{
					name: "deploys",
					description: "How deploys go",
					version: 2,
					charCount: 2,
					updatedAt: "2026-11-19T10:00:00.000Z",
				},
			]);
		});
	});
