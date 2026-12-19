import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import type { CommitAliasRewriteInput } from "@tedix/api-contract/schemas/commit-alias-counts";
import { rewriteCommitAliasPage } from "./commit-alias-rewrites";
import { readCommitAliasReplacements } from "@tedix/db/queries/commit-alias-rewrites";

const old = "a".repeat(40),
	canonical = "b".repeat(40),
	dropped = "c".repeat(40);
const repository = "example/project";
const actor = { actorId: "operator", actorType: "external_agent" };
const input = { repository, quietHoursUtc: { start: 1, end: 5 } };
const observer = { repositoryObserver: true, event: { sha: old } };
type Cursor = CommitAliasRewriteInput["cursor"];

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const alias = sqlite.prepare(
		"INSERT INTO git_commit_aliases(old_sha,new_sha,repository) VALUES (?, ?, ?)",
	);
	alias.run(old, "d".repeat(40), repository);
	alias.run("d".repeat(40), canonical, repository);
	const work = sqlite.prepare(
		"INSERT INTO work_items(id,org_id,title,metadata,created_at,admission_spec_revision) VALUES (?,'org','Example',?,'2026-01-01','test')",
	);
	const facade = createD1Facade(sqlite);
	return {
		sqlite,
		alias,
		facade,
		db: createDbClient(facade),
		addWork: (id: string, metadata: unknown = observer) =>
			work.run(id, JSON.stringify(metadata)),
		auditCount: () =>
			sqlite.prepare("SELECT count(*) AS n FROM audit_events").get()?.n,
	};
}
async function rewrite(
	db: ReturnType<typeof createDbClient>,
	cursor?: Cursor,
	dryRun = false,
) {
	const pending = rewriteCommitAliasPage(
		db,
		{ ...input, cursor, dryRun },
		actor,
	);
	const assertion = pending.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);
	await vi.runAllTimersAsync();
	const result = await assertion;
	if ("error" in result) throw result.error;
	return result.value;
}
async function rewriteAll(
	db: ReturnType<typeof createDbClient>,
	dryRun = false,
) {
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
	vi.useFakeTimers();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("previews and rewrites across pages in bounded batches, auditing each changed row once across replays", async () => {
	const f = fixture();
	const batch = vi.spyOn(f.facade, "batch");
	f.alias.run(dropped, "e".repeat(40), repository);
	f.alias.run("e".repeat(40), "0".repeat(40), repository);
	// The observers span two pages; only one needs all the field variations.
	f.addWork("000", {
		...observer,
		event: { sha: old, beforeSha: dropped, commitShas: [old.toUpperCase()] },
		note: old,
	});
	for (let i = 1; i < 201; i++) f.addWork(String(i).padStart(3, "0"));
	f.addWork("ordinary", { event: { sha: old } });
	f.addWork("dropped", { ...observer, event: { sha: dropped } });

	// Seed running and finished Attempts directly; admission is outside this suite.
	f.sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Example','example');`);
	const attemptMetadata = JSON.stringify({ settlement: { commitSha: old } });
	f.sqlite
		.prepare(
			`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at,metadata)
			VALUES ('active','org','000','tedi','tedi','running',NULL,1,'2026-01-01','2026-01-01','2099-01-01',NULL,?),
			       ('finished','org','000','tedi','tedi','finished','succeeded',2,'2026-01-01','2026-01-01',NULL,'2026-01-01',?)`,
		)
		.run(attemptMetadata, attemptMetadata);
	f.sqlite
		.prepare(
			"INSERT INTO kernel_requests(id,organization_id,owner_user_id,source_kind,source_id,snapshot,next_owner,next_action,last_event_id,created_at,updated_at) VALUES ('kernel','org','person','home','source',?,'person','review','event','2026-01-01','2026-01-01')",
		)
		.run(JSON.stringify({ checks: [{ commitSha: old }] }));

	expect(await rewriteAll(f.db, true)).toEqual({
		changed: 0,
		wouldChange: 203,
	});
	expect(batch).not.toHaveBeenCalled();
	expect((await rewriteAll(f.db)).changed).toBe(203);
	expect(
		Math.max(...batch.mock.calls.map(([statements]) => statements.length)),
	).toBeLessThanOrEqual(8);

	const work = f.sqlite.prepare(
		"SELECT metadata,version FROM work_items WHERE id=?",
	);
	const rewritten = work.get("000") as { metadata: string; version: number };
	expect(rewritten.version).toBe(2);
	expect(JSON.parse(rewritten.metadata)).toEqual({
		...observer,
		event: { sha: canonical, beforeSha: dropped, commitShas: [canonical] },
		note: old,
	});
	expect(work.get("ordinary")?.version).toBe(1);
	expect(work.get("dropped")?.version).toBe(1);
	const storedAttempt = f.sqlite.prepare(
		"SELECT metadata FROM work_attempts WHERE id=?",
	);
	expect(storedAttempt.get("active")?.metadata).toBe(
		JSON.stringify({ settlement: { commitSha: canonical } }),
	);
	expect(storedAttempt.get("finished")?.metadata).toBe(attemptMetadata);
	expect(
		f.sqlite.prepare("SELECT snapshot FROM kernel_requests").get()?.snapshot,
	).toBe(JSON.stringify({ checks: [{ commitSha: canonical }] }));

	const auditGroups = f.sqlite.prepare(
		"SELECT count(*) AS n FROM audit_events GROUP BY resource_type, resource_id",
	);
	const audits = auditGroups.all();
	expect(audits).toHaveLength(203);
	expect(audits.every(({ n }) => n === 1)).toBe(true);
	const audit = f.sqlite
		.prepare(
			"SELECT actor_id,actor_type,metadata FROM audit_events WHERE resource_type='work_items.metadata' AND resource_id='000'",
		)
		.get() as { actor_id: string; actor_type: string; metadata: string };
	expect(audit).toMatchObject({
		actor_id: "operator",
		actor_type: "external_agent",
	});
	expect(JSON.parse(audit.metadata)).toMatchObject({
		repository,
		changes: expect.arrayContaining([{ from: old, to: canonical }]),
	});
	batch.mockClear();
	expect((await rewriteAll(f.db)).changed).toBe(0);
	expect(batch).not.toHaveBeenCalled();
});

it("stops at a D1 refusal and rolls back its audit and update together", async () => {
	const f = fixture();
	f.addWork("observer");
	const batch = vi.spyOn(f.facade, "batch");
	f.sqlite.exec(
		"CREATE TRIGGER refuse_rewrite BEFORE UPDATE ON work_items BEGIN SELECT RAISE(ABORT,'D1_ERROR: overloaded'); END",
	);
	const first = await rewrite(f.db);
	await expect(rewrite(f.db, first.cursor!)).rejects.toThrow(/overloaded/);
	expect(batch).toHaveBeenCalledTimes(1);
	expect(f.auditCount()).toBe(0);
	expect(f.sqlite.prepare("SELECT version FROM work_items").get()).toEqual({
		version: 1,
	});
});

it("stops on a concurrent metadata change without overwriting or auditing it", async () => {
	const f = fixture();
	f.addWork("observer");
	const first = await rewrite(f.db);
	const batch = f.facade.batch.bind(f.facade);
	vi.spyOn(f.facade, "batch").mockImplementationOnce((statements) => {
		f.sqlite
			.prepare(
				"UPDATE work_items SET metadata=?,version=version+1 WHERE id='observer'",
			)
			.run(JSON.stringify({ ...observer, note: "concurrent edit" }));
		return batch(statements);
	});
	await expect(rewrite(f.db, first.cursor!)).rejects.toThrow(/CAS conflict/);
	expect(f.auditCount()).toBe(0);
	const resumed = await rewrite(f.db, first.cursor!);
	expect(resumed.changed).toBe(1);
	const row = f.sqlite
		.prepare("SELECT metadata,version FROM work_items WHERE id='observer'")
		.get() as { metadata: string; version: number };
	expect(JSON.parse(row.metadata)).toMatchObject({
		event: { sha: canonical },
		note: "concurrent edit",
	});
	expect(row.version).toBe(3);
});

it("stops at the hop limit and never follows another repository's aliases", async () => {
	const f = fixture();
	const ids = ["1", "2", "3", "4", "5", "6"].map((id) => id.repeat(40));
	for (let i = 0; i < ids.length - 1; i++)
		f.alias.run(ids[i]!, ids[i + 1]!, repository);
	f.alias.run(canonical, "f".repeat(40), "example/other");
	const queries = vi.spyOn(f.facade, "prepare");
	expect(
		await readCommitAliasReplacements(f.db, repository, [ids[0]!, old]),
	).toEqual([
		{ oldSha: ids[0], newSha: ids[4] },
		{ oldSha: old, newSha: canonical },
	]);
	// Four lookups plus their query plans, even with multiple starting SHAs.
	expect(queries.mock.calls.length).toBeLessThanOrEqual(8);
});
