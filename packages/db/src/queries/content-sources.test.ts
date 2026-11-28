import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import {
	contentSourceDocuments,
	contentSources,
} from "../schema/content-sources";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	createContentSource,
	deleteContentSource,
	getContentSource,
	listContentSourceDocumentsByObjectKeys,
	listContentSources,
	updateContentSourceDocumentProjection,
	updateContentSourceIngestStatus,
	upsertContentSourceDocument,
} from "./content-sources";

describe.each(["d1", "postgres"] as const)("content sources (%s)", (store) => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		if (store === "d1") {
			const sqlite = createMigratedSqlite();
			db = createDbClient(createD1Facade(sqlite));
			close = () => sqlite.close();
		} else {
			const fixture = await createPGliteFacade();
			db = fixture.db;
			close = fixture.close;
			for (const migration of readMigrationFiles({
				migrationsFolder: fileURLToPath(
					new URL("../../drizzle-pg", import.meta.url),
				),
			}))
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		}
		await db
			.insert(coreTable(db, organizations))
			.values([{ id: "org-1", name: "Org 1", slug: "org-1" }]);
		await db.insert(coreTable(db, apps)).values([
			{
				id: "app-1",
				organizationId: "org-1",
				name: "App 1",
				slug: "app-1",
			},
			{
				id: "app-2",
				organizationId: "org-1",
				name: "App 2",
				slug: "app-2",
			},
		]);
	}, 30_000);

	beforeEach(async () => {
		await db.delete(coreTable(db, contentSourceDocuments));
		await db.delete(coreTable(db, contentSources));
	});

	afterAll(async () => {
		await close?.();
	});

	it("creates, lists, updates ingest status, and deletes content sources", async () => {
		const created = await createContentSource(db, {
			id: "src-1",
			appId: "app-1",
			sourceType: "website",
			sourceUrl: "https://example.com/docs",
			title: "Docs",
			config: { maxItems: 25 },
		});
		expect(created.id).toBe("src-1");
		expect(created.config).toEqual({ maxItems: 25 });

		expect((await getContentSource(db, "src-1"))?.title).toBe("Docs");
		expect(await listContentSources(db, "app-1")).toHaveLength(1);
		expect(await listContentSources(db, "app-2")).toEqual([]);

		await updateContentSourceIngestStatus(db, "src-1", {
			lastIngestStatus: "success",
			documentCount: 12,
			lastError: null,
		});
		const updated = await getContentSource(db, "src-1");
		expect(updated).toMatchObject({
			lastIngestStatus: "success",
			documentCount: 12,
			lastError: null,
		});
		expect(updated?.lastIngestedAt).toBeTruthy();

		expect(await deleteContentSource(db, "src-1", "app-2")).toBe(false);
		expect(await deleteContentSource(db, "src-1", "app-1")).toBe(true);
		expect(await deleteContentSource(db, "src-1", "app-1")).toBe(false);
	});

	it("upserts canonical state and resets a changed document for projection", async () => {
		const base = {
			id: "doc-1",
			appId: "app-1",
			sourceId: null,
			canonicalUrl: "https://example.com/exact-page",
			sourceRevision: "sha256:first",
			visibility: "private" as const,
			objectKey: "app/sources/ingest/one.md",
			digest: "first",
			title: "First",
			contentType: "docs",
		};

		const inserted = await upsertContentSourceDocument(db, base);
		await updateContentSourceDocumentProjection(db, inserted.id, {
			aiSearchItemId: "item-1",
			aiSearchStatus: "completed",
		});
		const updated = await upsertContentSourceDocument(db, {
			...base,
			id: "ignored-on-conflict",
			sourceRevision: "sha256:second",
			digest: "second",
			title: "Second",
		});

		expect(updated).toMatchObject({
			id: "doc-1",
			digest: "second",
			title: "Second",
			aiSearchItemId: null,
			aiSearchStatus: "pending",
			aiSearchError: null,
		});

		await upsertContentSourceDocument(db, {
			...base,
			id: "doc-other-app",
			appId: "app-2",
		});
		await expect(
			listContentSourceDocumentsByObjectKeys(db, "app-1", [
				"app/sources/ingest/one.md",
				"app/sources/ingest/one.md",
			]),
		).resolves.toHaveLength(1);
		await expect(
			listContentSourceDocumentsByObjectKeys(db, "app-1", []),
		).resolves.toEqual([]);
	});
});
