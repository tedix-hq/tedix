import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { generatePgSchemaSource } from "../../scripts/generate-pg-schema";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../schema/workspace-feed";
import { createD1Facade } from "../test/d1-facade";
import { createPGliteFacade } from "../test/pglite-facade";
import { tableDdl } from "../test/schema-ddl";
import { coreTable } from "./client";
import { insertionSequence } from "./dialect";

const MIGRATIONS_DIR = fileURLToPath(
	new URL("../../drizzle-pg", import.meta.url),
);
const BASE_TIME = "2026-10-20T10:00:00.000Z";
const AUTOSAVE_NOTE = "Auto-saved";

interface OutputRowInput {
	outputId: string;
	revision: number;
	revisionId: string;
	isCurrent?: number;
	note?: string | null;
	createdAt?: string;
}

async function insertOutputRevision(db: DbQueryClient, row: OutputRowInput) {
	const table = coreTable(db, d1WorkspaceOutputIndex);
	const at = row.createdAt ?? BASE_TIME;
	await db.insert(table).values({
		id: `${row.outputId}:${row.revision}`,
		organizationId: "org",
		workspaceId: "ws",
		outputId: row.outputId,
		revision: row.revision,
		revisionId: row.revisionId,
		isCurrent: row.isCurrent ?? 0,
		outputKind: "document",
		title: `Doc ${row.outputId}`,
		status: "active",
		searchText: "",
		note: row.note === undefined ? AUTOSAVE_NOTE : row.note,
		outputCreatedByKind: "user",
		outputCreatedById: "user-1",
		outputCreatedAt: BASE_TIME,
		revisionCreatedByKind: "user",
		revisionCreatedById: "user-1",
		revisionCreatedAt: at,
		updatedAt: at,
	});
}

async function getMaxCursor(db: DbQueryClient): Promise<number> {
	const table = coreTable(db, d1WorkspaceOutputIndex);
	const cursor = insertionSequence(db, table);
	const [row] = await db
		.select({
			maxCursor: sql<number>`coalesce(max(${cursor}), 0)`
				.mapWith(Number)
				.as("max_cursor"),
		})
		.from(table);
	return row?.maxCursor ?? 0;
}

async function scanBoundedAutosaveCandidates(
	db: DbQueryClient,
	params: { after: number; through: number; limit: number },
): Promise<Array<{ cursor: number; revisionId: string; revision: number }>> {
	const table = coreTable(db, d1WorkspaceOutputIndex);
	const cursor = insertionSequence(db, table);
	return db
		.select({
			cursor: cursor.as("index_cursor"),
			revisionId: table.revisionId,
			revision: table.revision,
		})
		.from(table)
		.where(
			and(
				gt(cursor, params.after),
				lte(cursor, params.through),
				eq(table.isCurrent, 0),
				eq(table.note, AUTOSAVE_NOTE),
			),
		)
		.orderBy(asc(cursor))
		.limit(params.limit);
}

describe("workspace_output_index thinning cursor contract", () => {
	it("is preserved by generate-pg-schema.ts", async () => {
		const { source } = await generatePgSchemaSource();
		const start = source.indexOf("export const workspaceOutputIndex =");
		expect(start).toBeGreaterThan(-1);
		const end = source.indexOf("]);", start);
		const tableDef = source.slice(start, end + 3);
		expect(tableDef).toContain(
			'"sequence": bigint("sequence", { mode: "number" }).generatedByDefaultAsIdentity()',
		);
		expect(tableDef).toContain(
			'uniqueIndex("workspace_output_index_sequence_unique").on(t["sequence"])',
		);
	});

	it("backfills pre-existing rows, indexes sequence uniquely, and rejects sequence updates on Postgres", async () => {
		const fixture = await createPGliteFacade();
		try {
			const migrations = readMigrationFiles({
				migrationsFolder: MIGRATIONS_DIR,
			});
			const splitIndex = migrations.findIndex((migration) =>
				migration.sql.some((statement) =>
					statement.includes("workspace_output_index_sequence_unique"),
				),
			);
			expect(splitIndex).toBeGreaterThan(0);

			for (const migration of migrations.slice(0, splitIndex)) {
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await fixture.engine.exec(
				`INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org')`,
			);
			// Seed two rows before the sequence migration runs.
			for (const [id, rev] of [
				["out-pre:1", 1],
				["out-pre:2", 2],
			] as const) {
				await fixture.engine.query(
					`INSERT INTO workspace_output_index (
						id, organization_id, workspace_id, output_id, revision, revision_id,
						is_current, output_kind, title, status, search_text, note,
						output_created_by_kind, output_created_by_id, output_created_at,
						revision_created_by_kind, revision_created_by_id, revision_created_at,
						updated_at
					) VALUES (
						$1, 'org', 'ws', 'out-pre', $2, $3,
						0, 'document', 'Pre', 'active', '', $4,
						'user', 'user-1', $5, 'user', 'user-1', $5, $5
					)`,
					[id, rev, `rev-pre-${rev}`, AUTOSAVE_NOTE, BASE_TIME],
				);
			}

			for (const migration of migrations.slice(splitIndex)) {
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}

			// Insert a post-migration row; identity sequence must continue above backfilled rows.
			await insertOutputRevision(fixture.db, {
				outputId: "out-pre",
				revision: 3,
				revisionId: "rev-pre-3",
				isCurrent: 1,
			});

			const rows = (
				await fixture.engine.query<{ revision_id: string; sequence: string }>(
					"SELECT revision_id, sequence FROM workspace_output_index ORDER BY sequence",
				)
			).rows;
			const seqs = rows.map((row) => Number(row.sequence));
			expect(rows.map((row) => row.revision_id)).toEqual([
				"rev-pre-1",
				"rev-pre-2",
				"rev-pre-3",
			]);
			expect(seqs[0]).toBeGreaterThan(0);
			expect(seqs[1]).toBeGreaterThan(seqs[0]!);
			expect(seqs[2]).toBeGreaterThan(seqs[1]!);

			// Confirm unique B-tree index exists on (sequence).
			const indexes = (
				await fixture.engine.query<{ indexname: string; indexdef: string }>(
					`SELECT indexname, indexdef FROM pg_indexes
					 WHERE tablename = 'workspace_output_index'
					   AND indexname = 'workspace_output_index_sequence_unique'`,
				)
			).rows;
			expect(indexes).toHaveLength(1);
			expect(indexes[0]?.indexdef).toContain("CREATE UNIQUE INDEX");
			expect(indexes[0]?.indexdef).toContain("(sequence)");

			// Ordinary metadata updates succeed and keep sequence unchanged.
			await fixture.engine.query(
				"UPDATE workspace_output_index SET title = 'Renamed', is_current = 0 WHERE revision_id = 'rev-pre-3'",
			);
			const afterMetaUpdate = (
				await fixture.engine.query<{ sequence: string }>(
					"SELECT sequence FROM workspace_output_index WHERE revision_id = 'rev-pre-3'",
				)
			).rows;
			expect(Number(afterMetaUpdate[0]?.sequence)).toBe(seqs[2]);

			// Direct sequence mutation is rejected by the immutability trigger.
			await expect(
				fixture.engine.query(
					"UPDATE workspace_output_index SET sequence = sequence + 100 WHERE revision_id = 'rev-pre-1'",
				),
			).rejects.toThrow("workspace_output_index.sequence is immutable");
		} finally {
			await fixture.close();
		}
	}, 30000);

	for (const store of ["d1", "postgres"] as const) {
		describe(store, () => {
			let db: DbQueryClient;
			let close: () => void | Promise<void>;

			beforeAll(async () => {
				if (store === "d1") {
					const sqlite = new DatabaseSync(":memory:");
					sqlite.exec(
						"CREATE TABLE organizations(id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org');",
					);
					for (const ddl of tableDdl(d1WorkspaceOutputIndex)) sqlite.exec(ddl);
					db = createDbQueryClient(createD1Facade(sqlite));
					close = () => sqlite.close();
				} else {
					const fixture = await createPGliteFacade();
					db = fixture.db;
					close = fixture.close;
					for (const migration of readMigrationFiles({
						migrationsFolder: MIGRATIONS_DIR,
					})) {
						for (const ddl of migration.sql) await fixture.engine.exec(ddl);
					}
					await fixture.engine.exec(
						"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org')",
					);
				}
			}, 30000);

			afterAll(async () => {
				await close?.();
			});

			it("preserves bounded (after, through] scan progress across deletions and concurrent inserts", async () => {
				expect(await getMaxCursor(db)).toBe(0);

				// Seed 6 revisions: rev 1 (first, manual), rev 2..5 (autosaves), rev 6 (current).
				await insertOutputRevision(db, {
					outputId: "doc-a",
					revision: 1,
					revisionId: "rev-1",
					note: "Initial",
				});
				for (const rev of [2, 3, 4, 5]) {
					await insertOutputRevision(db, {
						outputId: "doc-a",
						revision: rev,
						revisionId: `rev-${rev}`,
					});
				}
				await insertOutputRevision(db, {
					outputId: "doc-a",
					revision: 6,
					revisionId: "rev-6",
					isCurrent: 1,
				});

				const passHighWatermark = await getMaxCursor(db);
				expect(typeof passHighWatermark).toBe("number");
				expect(Number.isSafeInteger(passHighWatermark)).toBe(true);
				expect(passHighWatermark).toBeGreaterThanOrEqual(6);

				// Page 1: limit 2 within (0, passHighWatermark].
				const page1 = await scanBoundedAutosaveCandidates(db, {
					after: 0,
					through: passHighWatermark,
					limit: 2,
				});
				expect(page1.map((row) => row.revisionId)).toEqual(["rev-2", "rev-3"]);
				expect(typeof page1[0]?.cursor).toBe("number");
				expect(page1[1]!.cursor).toBeGreaterThan(page1[0]!.cursor);
				const page1Cursor = page1[page1.length - 1]!.cursor;

				// Between page 1 and page 2:
				// 1) Delete page 1's thinned rows AND delete an untouched row (rev-4) ahead of cursor.
				const table = coreTable(db, d1WorkspaceOutputIndex);
				await db
					.delete(table)
					.where(inArray(table.revisionId, ["rev-2", "rev-3", "rev-4"]));

				// 2) Concurrently insert new revisions (e.g. live editor activity during thinning).
				await insertOutputRevision(db, {
					outputId: "doc-a",
					revision: 7,
					revisionId: "rev-7",
				});
				await insertOutputRevision(db, {
					outputId: "doc-a",
					revision: 8,
					revisionId: "rev-8",
					isCurrent: 1,
				});

				// Page 2: continues from (page1Cursor, passHighWatermark] without skipping rev-5
				// or leaking concurrently inserted rev-7 into the current pass window.
				const page2 = await scanBoundedAutosaveCandidates(db, {
					after: page1Cursor,
					through: passHighWatermark,
					limit: 2,
				});
				expect(page2.map((row) => row.revisionId)).toEqual(["rev-5"]);
				expect(page2[0]!.cursor).toBeGreaterThan(page1Cursor);
				expect(page2[0]!.cursor).toBeLessThanOrEqual(passHighWatermark);

				// Page 3: nothing left in (page2Cursor, passHighWatermark].
				const page3 = await scanBoundedAutosaveCandidates(db, {
					after: page2[0]!.cursor,
					through: passHighWatermark,
					limit: 2,
				});
				expect(page3).toEqual([]);

				// Next pass refreshes the high watermark and picks up concurrent inserts
				// monotonically above passHighWatermark (deleted cursors were never reused).
				const nextHighWatermark = await getMaxCursor(db);
				expect(nextHighWatermark).toBeGreaterThan(passHighWatermark);
				const nextPass = await scanBoundedAutosaveCandidates(db, {
					after: passHighWatermark,
					through: nextHighWatermark,
					limit: 10,
				});
				expect(nextPass.map((row) => row.revisionId)).toEqual(["rev-7"]);
				expect(nextPass[0]!.cursor).toBeGreaterThan(passHighWatermark);

				// Verify tight sub-window bounds (after, after + 1] respect both endpoints.
				const rev7Cursor = nextPass[0]!.cursor;
				expect(
					await scanBoundedAutosaveCandidates(db, {
						after: rev7Cursor - 1,
						through: rev7Cursor - 1,
						limit: 10,
					}),
				).toEqual([]);
				expect(
					(
						await scanBoundedAutosaveCandidates(db, {
							after: rev7Cursor - 1,
							through: rev7Cursor,
							limit: 10,
						})
					).map((row) => row.revisionId),
				).toEqual(["rev-7"]);
				expect(
					await scanBoundedAutosaveCandidates(db, {
						after: rev7Cursor,
						through: nextHighWatermark,
						limit: 10,
					}),
				).toEqual([]);
			});
		});
	}
});
