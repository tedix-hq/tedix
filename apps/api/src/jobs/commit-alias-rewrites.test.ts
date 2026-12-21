import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import type { CommitAliasRewriteInput } from "@tedix/api-contract/schemas/commit-alias-counts";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../test/core-postgres";
import { rewriteCommitAliasPage } from "./commit-alias-rewrites";
import { readCommitAliasReplacements } from "@tedix/db/queries/commit-alias-rewrites";

const old = "a".repeat(40),
	canonical = "b".repeat(40),
	dropped = "c".repeat(40);
const repository = "example/project";
const actor = { actorId: "operator", actorType: "external_agent" };
const input = { repository, quietHoursUtc: { start: 1, end: 5 } };
// Observer Work stores the flag as 1; Postgres reads only that numeric form.
const observer = { repositoryObserver: 1, event: { sha: old } };
type Cursor = CommitAliasRewriteInput["cursor"];

async function fixture() {
	// Statement count of each send: 1 for a single query, more for a batch.
	const sent: number[] = [];
	const core = await migratedCoreFixture({
		onBatch: (statements) => sent.push(statements.length),
		onBuilderQuery: () => sent.push(1),
	});
	const { db, engine } = core;
	await seedCoreOrganizations(db, "org");
	const alias = (oldSha: string, newSha: string, repo: string) =>
		engine.query(
			"INSERT INTO git_commit_aliases(old_sha,new_sha,repository) VALUES ($1, $2, $3)",
			[oldSha, newSha, repo],
		);
	await alias(old, "d".repeat(40), repository);
	await alias("d".repeat(40), canonical, repository);
	return {
		engine,
		alias,
		db,
		sent,
		batches: () => sent.filter((statements) => statements > 1),
		addWork: (id: string, metadata: unknown = observer) =>
			engine.query(
				"INSERT INTO work_items(id,org_id,title,metadata,created_at,admission_spec_revision) VALUES ($1,'org','Example',$2,'2026-01-01','test')",
				[id, JSON.stringify(metadata)],
			),
		auditCount: async () =>
			(await engine.query("SELECT id FROM audit_events")).rows.length,
	};
}
async function rewrite(db: DbClient, cursor?: Cursor, dryRun = false) {
	return rewriteCommitAliasPage(db, { ...input, cursor, dryRun }, actor);
}
async function rewriteAll(db: DbClient, dryRun = false) {
	let cursor: Cursor;
	const totals = { changed: 0, wouldChange: 0 };
	do {
		const page = await rewrite(db, cursor, dryRun);
		totals.changed += page.changed;
		totals.wouldChange += page.wouldChange;
		cursor = page.cursor ?? undefined;
	} while (cursor);
	return totals;
}
beforeEach(() => {
	// Skip only the job's 2 s pacing wait; the Postgres client keeps real timers.
	const wait = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		run: () => void,
		ms?: number,
		...args: unknown[]
	) =>
		wait(run, ms === 2_000 ? 0 : ms, ...args)) as unknown as typeof setTimeout);
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

it("previews and rewrites across pages in bounded batches, auditing each changed row once across replays", async () => {
	const f = await fixture();
	await f.alias(dropped, "e".repeat(40), repository);
	await f.alias("e".repeat(40), "0".repeat(40), repository);
	// The observers span two pages; only one needs all the field variations.
	await f.addWork("000", {
		...observer,
		event: { sha: old, beforeSha: dropped, commitShas: [old.toUpperCase()] },
		note: old,
	});
	for (let i = 1; i < 201; i++) await f.addWork(String(i).padStart(3, "0"));
	await f.addWork("ordinary", { event: { sha: old } });
	await f.addWork("dropped", { ...observer, event: { sha: dropped } });

	await f.engine.exec(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Example','example')",
	);
	const attemptMetadata = { settlement: { commitSha: old } };
	const attemptJson = JSON.stringify(attemptMetadata);
	// Seed running and finished Attempts directly; admission is outside this suite.
	await seedUnchecked(
		f.engine,
		`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at,metadata)
			VALUES ('active','org','000','tedi','tedi','running',NULL,1,'2026-01-01','2026-01-01','2099-01-01',NULL,'${attemptJson}'),
			       ('finished','org','000','tedi','tedi','finished','succeeded',2,'2026-01-01','2026-01-01',NULL,'2026-01-01','${attemptJson}')`,
	);
	await f.engine.query(
		"INSERT INTO kernel_requests(id,organization_id,owner_user_id,source_kind,source_id,snapshot,next_owner,next_action,last_event_id,created_at,updated_at) VALUES ('kernel','org','person','home','source',$1,'person','review','event','2026-01-01','2026-01-01')",
		[JSON.stringify({ checks: [{ commitSha: old }] })],
	);

	expect(await rewriteAll(f.db, true)).toEqual({
		changed: 0,
		wouldChange: 203,
	});
	expect(f.batches()).toEqual([]);
	expect((await rewriteAll(f.db)).changed).toBe(203);
	expect(f.batches().length).toBeGreaterThan(0);
	expect(Math.max(...f.batches())).toBeLessThanOrEqual(8);

	const work = async (id: string) =>
		(
			await f.engine.query<{ metadata: unknown; version: string }>(
				"SELECT metadata,version FROM work_items WHERE id=$1",
				[id],
			)
		).rows[0]!;
	const rewritten = await work("000");
	expect(Number(rewritten.version)).toBe(2);
	expect(rewritten.metadata).toEqual({
		...observer,
		event: { sha: canonical, beforeSha: dropped, commitShas: [canonical] },
		note: old,
	});
	expect(Number((await work("ordinary")).version)).toBe(1);
	expect(Number((await work("dropped")).version)).toBe(1);
	const storedAttempt = async (id: string) =>
		(
			await f.engine.query<{ metadata: unknown }>(
				"SELECT metadata FROM work_attempts WHERE id=$1",
				[id],
			)
		).rows[0]?.metadata;
	expect(await storedAttempt("active")).toEqual({
		settlement: { commitSha: canonical },
	});
	expect(await storedAttempt("finished")).toEqual(attemptMetadata);
	expect(
		(await f.engine.query("SELECT snapshot FROM kernel_requests")).rows,
	).toEqual([{ snapshot: { checks: [{ commitSha: canonical }] } }]);

	const audits = (
		await f.engine.query<{ n: number }>(
			"SELECT count(*)::int AS n FROM audit_events GROUP BY resource_type, resource_id",
		)
	).rows;
	expect(audits).toHaveLength(203);
	expect(audits.every(({ n }) => n === 1)).toBe(true);
	const audit = (
		await f.engine.query<{
			actor_id: string;
			actor_type: string;
			metadata: unknown;
		}>(
			"SELECT actor_id,actor_type,metadata FROM audit_events WHERE resource_type='work_items.metadata' AND resource_id='000'",
		)
	).rows[0]!;
	expect(audit).toMatchObject({
		actor_id: "operator",
		actor_type: "external_agent",
	});
	expect(audit.metadata).toMatchObject({
		repository,
		changes: expect.arrayContaining([{ from: old, to: canonical }]),
	});
	f.sent.length = 0;
	expect((await rewriteAll(f.db)).changed).toBe(0);
	expect(f.batches()).toEqual([]);
});

it("stops at a refused update and rolls back its audit and update together", async () => {
	const f = await fixture();
	await f.addWork("observer");
	await f.engine.exec(
		`CREATE FUNCTION refuse_rewrite_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'rewrite refused'; END $$;
		CREATE TRIGGER refuse_rewrite BEFORE UPDATE ON work_items FOR EACH ROW EXECUTE FUNCTION refuse_rewrite_fn()`,
	);
	const first = await rewrite(f.db);
	f.sent.length = 0;
	await expect(rewrite(f.db, first.cursor!)).rejects.toThrow(/rewrite refused/);
	expect(f.batches()).toEqual([2]);
	expect(await f.auditCount()).toBe(0);
	expect(
		(await f.engine.query("SELECT version::int FROM work_items")).rows,
	).toEqual([{ version: 1 }]);
});

// D1 only: an overloaded D1 batch is not retried, and D1 rolls the batch back.
it("stops at a D1 refusal and rolls back its audit and update together", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		`INSERT INTO git_commit_aliases(old_sha,new_sha,repository) VALUES ('${old}','${canonical}','${repository}');
		INSERT INTO work_items(id,org_id,title,metadata,created_at,admission_spec_revision) VALUES ('observer','org','Example','${JSON.stringify({ ...observer, repositoryObserver: true })}','2026-01-01','test')`,
	);
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	const batch = vi.spyOn(facade, "batch");
	sqlite.exec(
		"CREATE TRIGGER refuse_rewrite BEFORE UPDATE ON work_items BEGIN SELECT RAISE(ABORT,'D1_ERROR: overloaded'); END",
	);
	const first = await rewrite(db);
	await expect(rewrite(db, first.cursor!)).rejects.toThrow(/overloaded/);
	expect(batch).toHaveBeenCalledTimes(1);
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM audit_events").get()?.n,
	).toBe(0);
	expect(sqlite.prepare("SELECT version FROM work_items").get()).toEqual({
		version: 1,
	});
});

it("stops on a concurrent metadata change without overwriting or auditing it", async () => {
	const f = await fixture();
	await f.addWork("observer");
	const first = await rewrite(f.db);
	const batch = f.db.batch.bind(f.db);
	vi.spyOn(f.db, "batch").mockImplementationOnce((async (
		...statements: Parameters<typeof batch>
	) => {
		await f.engine.query(
			"UPDATE work_items SET metadata=$1,version=version+1 WHERE id='observer'",
			[JSON.stringify({ ...observer, note: "concurrent edit" })],
		);
		return batch(...statements);
	}) as typeof batch);
	await expect(rewrite(f.db, first.cursor!)).rejects.toThrow(/CAS conflict/);
	expect(await f.auditCount()).toBe(0);
	const resumed = await rewrite(f.db, first.cursor!);
	expect(resumed.changed).toBe(1);
	const row = (
		await f.engine.query<{ metadata: unknown; version: number }>(
			"SELECT metadata,version::int FROM work_items WHERE id='observer'",
		)
	).rows[0]!;
	expect(row.metadata).toMatchObject({
		event: { sha: canonical },
		note: "concurrent edit",
	});
	expect(row.version).toBe(3);
});

it("stops at the hop limit and never follows another repository's aliases", async () => {
	const f = await fixture();
	const ids = ["1", "2", "3", "4", "5", "6"].map((id) => id.repeat(40));
	for (let i = 0; i < ids.length - 1; i++)
		await f.alias(ids[i]!, ids[i + 1]!, repository);
	await f.alias(canonical, "f".repeat(40), "example/other");
	f.sent.length = 0;
	expect(
		await readCommitAliasReplacements(f.db, repository, [ids[0]!, old]),
	).toEqual([
		{ oldSha: ids[0], newSha: ids[4] },
		{ oldSha: old, newSha: canonical },
	]);
	// Four lookups, even with multiple starting SHAs.
	expect(f.sent).toEqual([1, 1, 1, 1]);
});
