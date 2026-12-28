import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
	deleteThinnedOutputIndex,
	getOutputIndexMaxRowid,
	listObjectOutputThinningCandidates,
} from "../queries/os-workspaces/output-revision-thinning";
import { organizations } from "../schema-pg/tables/access";
import { workspaceOutputIndex } from "../schema-pg/tables/workspaces";
import {
	corePostgresMigrations,
	createMigratedPostgres,
	createTestPostgres,
} from "../test/test-postgres";

const BASE_TIME = "2026-10-20T10:00:00.000Z";
const AUTOSAVE_NOTE = "Auto-saved";
const org = { id: "org", name: "Org", slug: "org" };

function outputRevision(
	revision: number,
	isCurrent = 0,
): typeof workspaceOutputIndex.$inferInsert {
	return {
		id: `doc:${revision}`,
		organizationId: org.id,
		workspaceId: "ws",
		outputId: "doc",
		revision,
		revisionId: `rev-${revision}`,
		isCurrent,
		outputKind: "document",
		title: "Doc",
		status: "active",
		note: AUTOSAVE_NOTE,
		outputCreatedByKind: "user",
		outputCreatedById: "user-1",
		outputCreatedAt: BASE_TIME,
		revisionCreatedByKind: "user",
		revisionCreatedById: "user-1",
		revisionCreatedAt: BASE_TIME,
		updatedAt: BASE_TIME,
	};
}

it("backfills and enforces immutable, unique Postgres cursors", async () => {
	const { engine, db, close } = await createTestPostgres();
	try {
		const migrations = corePostgresMigrations().flatMap(
			(migration) => migration.sql,
		);
		const sequenceStart = migrations.findIndex((ddl) =>
			ddl.includes(
				'ALTER TABLE "workspace_output_index" ADD COLUMN "sequence"',
			),
		);
		expect(sequenceStart).toBeGreaterThan(0);
		for (const ddl of migrations.slice(0, sequenceStart))
			await engine.exec(ddl);

		await db.insert(organizations).values(org);
		// The current Drizzle table includes sequence, which these legacy rows predate.
		await engine.query(
			`INSERT INTO workspace_output_index (
				id, organization_id, workspace_id, output_id, revision, revision_id,
				output_kind, title, status, output_created_by_kind, output_created_by_id,
				output_created_at, revision_created_by_kind, revision_created_by_id,
				revision_created_at, updated_at
			) SELECT 'doc:' || revision, $1, 'ws', 'doc', revision, 'rev-' || revision,
				'document', 'Doc', 'active', 'user', 'user-1', $2, 'user', 'user-1', $2, $2
			FROM generate_series(1, 2) AS legacy(revision) ORDER BY revision`,
			[org.id, BASE_TIME],
		);

		for (const ddl of migrations.slice(sequenceStart)) await engine.exec(ddl);
		await db.insert(workspaceOutputIndex).values(outputRevision(3, 1));
		const rows = await db
			.select({
				revisionId: workspaceOutputIndex.revisionId,
				sequence: workspaceOutputIndex.sequence,
			})
			.from(workspaceOutputIndex)
			.orderBy(workspaceOutputIndex.sequence);
		expect(rows.map((row) => row.revisionId)).toEqual([
			"rev-1",
			"rev-2",
			"rev-3",
		]);
		expect(rows[0]!.sequence).toBeGreaterThan(0);

		const { revisionId, sequence } = rows[2]!;
		await expect(
			db
				.insert(workspaceOutputIndex)
				.values({ ...outputRevision(4), sequence }),
		).rejects.toMatchObject({ cause: { code: "23505" } });
		expect(
			await db
				.update(workspaceOutputIndex)
				.set({ title: "Renamed", isCurrent: 0 })
				.where(eq(workspaceOutputIndex.revisionId, revisionId))
				.returning({ sequence: workspaceOutputIndex.sequence }),
		).toEqual([{ sequence }]);
		await expect(
			engine.query(
				"UPDATE workspace_output_index SET sequence = sequence + 100 WHERE revision_id = $1",
				[revisionId],
			),
		).rejects.toThrow("workspace_output_index.sequence is immutable");
	} finally {
		await close();
	}
}, 30000);

it("keeps thinning pages ordered and bounded across deletions and inserts", async () => {
	const { db, close } = await createMigratedPostgres();
	try {
		await db.insert(organizations).values(org);
		// Interleaved projection writes distinguish cursor order from revision order.
		for (const revision of [1, 3, 2, 4, 5, 6]) {
			await db
				.insert(workspaceOutputIndex)
				.values(outputRevision(revision, Number(revision === 6)));
		}

		const scan = {
			limit: 2,
			olderThan: "2026-10-22T00:00:00.000Z",
			autosaveNote: AUTOSAVE_NOTE,
			exportOrigin: "https://api.example.test",
		};
		const through = await getOutputIndexMaxRowid(db);
		const firstPage = await listObjectOutputThinningCandidates(db, {
			...scan,
			after: 0,
			through,
		});
		expect(firstPage.map((row) => row.revisionId)).toEqual(["rev-3", "rev-2"]);

		// Leave the boundary row in place to exercise the exclusive lower bound.
		await deleteThinnedOutputIndex(db, ["rev-3", "rev-4"]);
		await db.insert(workspaceOutputIndex).values(outputRevision(7));
		const nextThrough = await getOutputIndexMaxRowid(db);
		await db.insert(workspaceOutputIndex).values(outputRevision(8, 1));

		const nextPage = await listObjectOutputThinningCandidates(db, {
			...scan,
			after: firstPage[1]!.rowid,
			through,
		});
		expect(nextPage.map((row) => row.revisionId)).toEqual(["rev-5"]);

		const nextPass = await listObjectOutputThinningCandidates(db, {
			...scan,
			after: through,
			through: nextThrough,
		});
		expect(nextPass.map((row) => row.revisionId)).toEqual(["rev-7"]);
	} finally {
		await close();
	}
}, 30000);
