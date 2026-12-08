import type { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { listWorkItemsPage } from "./crud";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const OBJECTIVE = "objective-1";
const PROJECT = "project-1";

let sqlite: DatabaseSync;
let db: ReturnType<typeof createDbQueryClient>;

function insert(row: {
	id: string;
	orgId?: string;
	title?: string;
	disposition?: string;
	workKind?: string;
	workClass?: string | null;
	objectiveId?: string | null;
	projectId?: string | null;
	accountableOwnerId?: string | null;
	priority?: string;
	dueDate?: string | null;
	deadline?: string | null;
	createdAt?: string;
}) {
	sqlite
		.prepare(
			`INSERT INTO work_items
			 (id,org_id,title,disposition,work_kind,work_class,objective_id,project_id,accountable_owner_type,accountable_owner_id,priority_level,due_date,deadline,created_at,admission_spec_revision)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'test')`,
		)
		.run(
			row.id,
			row.orgId ?? ORG,
			row.title ?? "Seed",
			row.disposition ?? "proposed",
			row.workKind ?? "other",
			row.workClass ?? null,
			row.objectiveId ?? null,
			row.projectId ?? null,
			row.accountableOwnerId ? "tedi" : null,
			row.accountableOwnerId ?? null,
			row.priority ?? "normal",
			row.dueDate ?? null,
			row.deadline ?? null,
			row.createdAt ?? "2026-08-20T00:00:00.000Z",
		);
}

/**
 * A hex id whose lexical order matches its insertion order, so "oldest" and
 * "lowest id" coincide and a prefix lookup for row 0 is the hardest case for a
 * newest-first window to satisfy.
 */
function idFor(index: number): string {
	const hex = index.toString(16).padStart(8, "0");
	return `${hex}-0000-4000-8000-000000000000`;
}

/**
 * 1,200 rows: more than the 1,000-row window the old in-memory implementation
 * prefetched, so anything it could not see is provably a defect, not a limit.
 */
const SCALE = 1_200;
const WINDOW = 1_000;

beforeEach(() => {
	sqlite = createMigratedSqlite({ foreignKeys: false });
	db = createDbQueryClient(createD1Facade(sqlite));
});

describe("listWorkItemsPage filters and counts in SQL", () => {
	it("distinguishes the local tedi runner from cloud tedi assignments", async () => {
		insert({ id: idFor(1) });
		insert({ id: idFor(2) });
		sqlite
			.prepare(
				"UPDATE work_items SET executor_type = ?, executor_id = ? WHERE id = ?",
			)
			.run("external_agent", "tedi", idFor(1));
		sqlite
			.prepare(
				"UPDATE work_items SET executor_type = ?, executor_id = ? WHERE id = ?",
			)
			.run("tedi", "cloud-agent", idFor(2));
		const local = await listWorkItemsPage(db, {
			orgId: ORG,
			executor: ["codex", "tedi"],
			executorType: "external_agent",
		});
		expect(local.data.map((row) => row.id)).toEqual([idFor(1)]);
		const cloud = await listWorkItemsPage(db, { orgId: ORG, executor: "tedi" });
		expect(cloud.data.map((row) => row.id)).toEqual([idFor(2)]);
	});
	it("keeps substring candidates current after backfill, title edits, moves and deletion", async () => {
		sqlite.exec(`DROP TRIGGER work_item_title_search_insert;
			DROP TRIGGER work_item_title_search_update;
			DROP TRIGGER work_item_title_search_delete;
			DROP TABLE work_item_title_search;`);
		insert({
			id: "match",
			title: 'Before "quoted" 100% café',
			projectId: PROJECT,
		});
		insert({
			id: "other",
			orgId: OTHER_ORG,
			title: 'Before "quoted" 100% café',
		});
		// Found by name: a migration's timestamp changes when it is restamped.
		const migrations = new URL("../../../drizzle/", import.meta.url);
		const migration = readdirSync(migrations).find((name) =>
			name.endsWith("_work_title_search"),
		);
		sqlite.exec(
			readFileSync(new URL(`${migration}/migration.sql`, migrations), "utf8"),
		);
		const search = (titleContains: string) =>
			listWorkItemsPage(db, {
				orgId: ORG,
				projectId: PROJECT,
				titleContains,
			});
		expect(
			(await search('"QUOTED" 100% café')).data.map((row) => row.id),
		).toEqual(["match"]);
		sqlite.exec(
			"UPDATE work_items SET title='After replacement' WHERE id='match'",
		);
		expect((await search('"quoted"')).total).toBe(0);
		expect((await search("replacement")).total).toBe(1);
		sqlite.exec(
			"UPDATE work_items SET project_id=NULL, admission_spec_revision='moved', version=version+1 WHERE id='match'",
		);
		expect((await search("replacement")).total).toBe(0);
		sqlite.exec(
			"UPDATE work_items SET org_id='org-2', project_id='project-1', admission_spec_revision='moved-again', version=version+1 WHERE id='match'",
		);
		expect((await search("replacement")).total).toBe(0);
		sqlite.exec("DELETE FROM work_items WHERE id='match'");
		expect(
			sqlite
				.prepare(
					"SELECT rowid FROM work_item_title_search WHERE work_item_title_search MATCH ?",
				)
				.all('"replacement"'),
		).toEqual([]);
	});

	it("does not dispatch a settled result again until the Work is revised", async () => {
		insert({ id: "work", disposition: "accepted" });
		sqlite.exec(`
			UPDATE work_items SET executor_type='external_agent', executor_id='codex', dispatch_state='ready' WHERE id='work';
			INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('tedi','org-1','Runner','runner','active');
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('admission','org-1','work',1,'test','tedi','tedi','admitted','2026-11-19T00:00:00.000Z','2026-11-21T00:00:00.000Z','2026-11-19T00:00:00.000Z');
			INSERT INTO work_attempts (id,org_id,work_item_id,admission_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at)
			VALUES ('attempt','org-1','work','admission','tedi','tedi','finished','succeeded',1,'2026-11-19T00:00:00.000Z','2026-11-19T00:00:00.000Z','2026-11-21T00:00:00.000Z','2026-11-20T00:00:00.000Z');
		`);
		// Rewrite the settled outcome in place; the terminal-state guard would refuse it.
		sqlite.exec("DROP TRIGGER work_attempt_admission_update_guard");
		const list = () =>
			listWorkItemsPage(db, {
				orgId: ORG,
				executor: "codex",
				dispatchReadyOnly: true,
				now: "2026-11-24T00:00:00.000Z",
			});
		expect((await list()).data).toEqual([]);
		sqlite.exec("UPDATE work_attempts SET outcome='failed' WHERE id='attempt'");
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);
		sqlite.exec(
			"UPDATE work_attempts SET outcome='landed_unverified' WHERE id='attempt'",
		);
		expect((await list()).data).toEqual([]);
		sqlite.exec(
			`UPDATE work_items SET metadata=json_set(metadata,'$.decisionContinuation.at','2026-11-21T00:00:00.000Z') WHERE id='work'`,
		);
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);
		sqlite.exec("UPDATE work_items SET metadata='{}' WHERE id='work'");
		sqlite.exec("UPDATE work_items SET version=2 WHERE id='work'");
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);

		// Admission still waits on main settlement across Work revisions.
		sqlite.exec(
			`UPDATE work_attempts SET metadata='{"settlement":{"mode":"commit"}}' WHERE id='attempt'`,
		);
		expect((await list()).total).toBe(0);

		sqlite.exec(`
			UPDATE work_attempts SET metadata='{}' WHERE id='attempt';
			INSERT INTO external_agent_principals (id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('agent','org-1','codex','Codex','active','owner_user','owner','user','owner');
			INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
			VALUES ('session','org-1','agent','session-key','codex','1','test','test','1','explicit','2026-11-22T00:00:00.000Z','2026-11-22T00:00:00.000Z');
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			VALUES ('retry-admission','org-1','work',2,'test','external_agent','agent','session','session-key','admitted','2026-11-22T00:00:00.000Z','2026-11-23T00:00:00.000Z','2026-11-22T00:00:00.000Z');
			INSERT INTO work_attempts (id,org_id,work_item_id,admission_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at,metadata)
			VALUES ('retry','org-1','work','retry-admission','external_agent','agent','session','session-key','finished','failed',2,'2026-11-22T00:00:00.000Z','2026-11-22T00:00:00.000Z','2026-11-23T00:00:00.000Z','2026-11-22T00:00:00.000Z','{"dispatchVersion":2,"failureSource":"agent"}');
		`);
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);
		sqlite.exec("UPDATE work_items SET max_attempts=1 WHERE id='work'");
		expect((await list()).total).toBe(0);
	});

	it("leaves out Work held by an unexpired Attempt until its lease ends", async () => {
		sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		insert({ id: "work", disposition: "accepted" });
		sqlite.exec(`
			UPDATE work_items SET executor_type='external_agent', executor_id='codex', dispatch_state='ready' WHERE id='work';
			INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('tedi','org-1','Runner','runner','active');
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('admission','org-1','work',1,'test','tedi','tedi','admitted','2026-12-04T00:00:00.000Z','2026-12-05T00:00:00.000Z','2026-12-04T00:00:00.000Z');
			INSERT INTO work_attempts (id,org_id,work_item_id,admission_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ('attempt','org-1','work','admission','tedi','tedi','running',1,'2026-12-04T00:00:00.000Z','2026-12-04T00:00:00.000Z','2026-12-04T01:00:00.000Z');
		`);
		const list = (now: string) =>
			listWorkItemsPage(db, {
				orgId: ORG,
				executor: "codex",
				dispatchReadyOnly: true,
				now,
			});
		expect((await list("2026-12-04T00:30:00.000Z")).data).toEqual([]);
		expect(
			(await list("2026-12-04T01:30:00.000Z")).data.map((i) => i.id),
		).toEqual(["work"]);
	});

	it("counts and matches rows past the old 1,000-row prefetch window", async () => {
		for (let index = 0; index < SCALE; index += 1) {
			insert({
				id: idFor(index),
				// Newest first, so index 0 is the OLDEST row and index 1,199 the newest.
				createdAt: new Date(
					Date.UTC(2020, 0, 1) + index * 86_400_000,
				).toISOString(),
				workClass: index < 40 ? "maintenance" : "delivery",
				objectiveId: index < 40 ? OBJECTIVE : null,
				title: index < 40 ? `Ancient remediation ${index}` : `Recent ${index}`,
			});
		}
		insert({
			id: idFor(9_000),
			orgId: OTHER_ORG,
			title: "Ancient remediation x",
		});

		const all = await listWorkItemsPage(db, { orgId: ORG, limit: 1 });
		expect(all.total).toBe(SCALE);
		expect(all.total).toBeGreaterThan(WINDOW);

		// The 40 oldest rows all sort below the window; the old read saw none.
		for (const filter of [
			{ workClass: "maintenance" as const },
			{ objectiveId: OBJECTIVE },
			{ titleContains: "Ancient remediation" },
		]) {
			const page = await listWorkItemsPage(db, {
				orgId: ORG,
				limit: 100,
				...filter,
			});
			expect(page.total, JSON.stringify(filter)).toBe(40);
			expect(page.data, JSON.stringify(filter)).toHaveLength(40);
		}
	});

	it("resolves an id prefix for the oldest row in the org", async () => {
		for (let index = 0; index < SCALE; index += 1) {
			insert({
				id: idFor(index),
				createdAt: new Date(
					Date.UTC(2020, 0, 1) + index * 86_400_000,
				).toISOString(),
			});
		}
		const oldest = idFor(0);

		const byPrefix = await listWorkItemsPage(db, {
			orgId: ORG,
			idPrefix: oldest.slice(0, 8),
		});
		expect(byPrefix.total).toBe(1);
		expect(byPrefix.data.map((row) => row.id)).toEqual([oldest]);

		// The exact-id fast path resolves the same row.
		const byId = await listWorkItemsPage(db, { orgId: ORG, idPrefix: oldest });
		expect(byId.total).toBe(1);
		expect(byId.data[0]?.id).toBe(oldest);

		// A hyphenated fragment is still a pure prefix range, not a substring.
		const hyphenated = await listWorkItemsPage(db, {
			orgId: ORG,
			idPrefix: `${oldest.slice(0, 8)}-0000`,
		});
		expect(hyphenated.data.map((row) => row.id)).toEqual([oldest]);

		const missing = await listWorkItemsPage(db, {
			orgId: ORG,
			idPrefix: "ffffffff",
		});
		expect(missing.total).toBe(0);
		expect(missing.data).toEqual([]);
	});

	it("reports total over the filtered set, not the page or the table", async () => {
		for (let index = 0; index < 30; index += 1) {
			insert({
				id: idFor(index),
				disposition: index < 12 ? "completed" : "proposed",
				projectId: index < 12 ? PROJECT : null,
			});
		}
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			disposition: "completed",
			projectId: PROJECT,
			limit: 5,
		});
		expect(page.data).toHaveLength(5);
		expect(page.total).toBe(12);

		const unfiltered = await listWorkItemsPage(db, { orgId: ORG, limit: 5 });
		expect(unfiltered.total).toBe(30);
	});

	it("leaves out one disposition before paging and counts the rest", async () => {
		const dispositions = ["proposed", "accepted", "completed", "cancelled"];
		for (let index = 0; index < 20; index += 1)
			insert({ id: idFor(index), disposition: dispositions[index % 4] });
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			excludeDisposition: "proposed",
			limit: 5,
		});
		expect(page.total).toBe(15);
		expect(page.data).toHaveLength(5);
		expect(page.data.map((row) => row.disposition)).not.toContain("proposed");
	});

	it("keeps offset pages disjoint when every created_at is identical", async () => {
		for (let index = 0; index < 25; index += 1) {
			insert({ id: idFor(index), createdAt: "2026-08-20T12:00:00.000Z" });
		}
		const seen: string[] = [];
		for (let offset = 0; offset < 25; offset += 10) {
			const page = await listWorkItemsPage(db, {
				orgId: ORG,
				limit: 10,
				offset,
			});
			expect(page.total).toBe(25);
			seen.push(...page.data.map((row) => row.id));
		}
		expect(new Set(seen).size).toBe(25);
		// Deterministic tie-break: created_at DESC then id DESC.
		expect(seen).toEqual(
			[...Array(25).keys()].map((index) => idFor(24 - index)),
		);
	});

	it("reports the exact filtered total for an out-of-range page", async () => {
		for (let index = 0; index < 7; index += 1) {
			insert({ id: idFor(index), title: "Sparse anchor" });
		}
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			titleContains: "sparse anchor",
			limit: 5,
			offset: 20,
		});
		expect(page.data).toEqual([]);
		expect(page.total).toBe(7);
	});

	it("treats LIKE wildcards in titleContains as literal characters", async () => {
		insert({ id: idFor(1), title: "100% coverage" });
		insert({ id: idFor(2), title: "100 percent coverage" });

		const literal = await listWorkItemsPage(db, {
			orgId: ORG,
			titleContains: "100%",
		});
		expect(literal.total).toBe(1);
		expect(literal.data[0]?.title).toBe("100% coverage");

		const caseInsensitive = await listWorkItemsPage(db, {
			orgId: ORG,
			titleContains: "PERCENT",
		});
		expect(caseInsensitive.total).toBe(1);
	});

	it("matches a title substring longer than D1's 50-byte LIKE pattern cap", async () => {
		// A delegation title is searched for verbatim before it is created; the
		// LIKE this replaced turned any 48+ character search into a D1_ERROR.
		const title =
			"Harden the embedded widget turn pipeline against sponsored-capacity exhaustion";
		insert({ id: idFor(1), title });
		insert({ id: idFor(2), title: "Harden something shorter" });

		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			titleContains: title.toUpperCase().slice(0, 200),
		});
		expect(page.total).toBe(1);
		expect(page.data[0]?.id).toBe(idFor(1));
	});

	it("filters by the last change instant, falling back to created_at", async () => {
		insert({ id: idFor(1), createdAt: "2026-11-28T00:00:00.000Z" });
		insert({ id: idFor(2), createdAt: "2026-11-28T00:00:00.000Z" });
		insert({ id: idFor(3), createdAt: "2026-11-30T00:00:00.000Z" });
		insert({
			id: idFor(9_000),
			orgId: OTHER_ORG,
			createdAt: "2026-11-30T00:00:00.000Z",
		});
		// Row 2 was created before the window but changed inside it.
		sqlite
			.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?")
			.run("2026-11-30T12:00:00.000Z", idFor(2));

		const since = await listWorkItemsPage(db, {
			orgId: ORG,
			changedSince: "2026-11-29T00:00:00.000Z",
		});
		expect(since.total).toBe(2);
		expect(since.data.map((row) => row.id).sort()).toEqual([
			idFor(2),
			idFor(3),
		]);

		const range = await listWorkItemsPage(db, {
			orgId: ORG,
			changedSince: "2026-11-28T00:00:00.000Z",
			changedUntil: "2026-11-29T00:00:00.000Z",
		});
		// Row 1 last changed at creation; rows 2 and 3 changed after the range.
		expect(range.total).toBe(1);
		expect(range.data.map((row) => row.id)).toEqual([idFor(1)]);
	});

	it("pages old open and recently finished Work within the requested project", async () => {
		insert({ id: idFor(1), projectId: PROJECT });
		insert({ id: idFor(2), projectId: PROJECT, disposition: "accepted" });
		insert({ id: idFor(3), projectId: PROJECT, disposition: "completed" });
		insert({ id: idFor(4), projectId: PROJECT, disposition: "completed" });
		insert({ id: idFor(5), projectId: PROJECT, disposition: "completed" });
		insert({ id: idFor(6), projectId: "elsewhere" });
		sqlite
			.prepare("UPDATE work_items SET completed_at = ? WHERE id = ?")
			.run("2026-11-01T00:00:00.000Z", idFor(3));
		sqlite
			.prepare("UPDATE work_items SET landed_at = ? WHERE id = ?")
			.run("2026-11-15T00:00:00.000Z", idFor(4));
		sqlite
			.prepare(
				"UPDATE work_items SET completed_at = ?, updated_at = ? WHERE id = ?",
			)
			.run("2026-10-25T00:00:00.000Z", "2026-11-20T00:00:00.000Z", idFor(5));

		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			projectId: PROJECT,
			openOrFinishedSince: "2026-11-01T00:00:00.000Z",
			limit: 2,
			offset: 2,
		});
		expect(page.total).toBe(4);
		expect(page.data.map((item) => item.id)).toEqual([idFor(2), idFor(1)]);
	});

	it("never leaks another organization's rows into a filtered count", async () => {
		insert({ id: idFor(1), title: "Shared title" });
		insert({ id: idFor(2), orgId: OTHER_ORG, title: "Shared title" });

		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			titleContains: "Shared title",
		});
		expect(page.total).toBe(1);
		expect(page.data[0]?.orgId).toBe(ORG);
	});
});

describe("accountableOwnerId and objectiveLinked", () => {
	/**
	 * One owner holds most of an org's accepted work. A page read and then
	 * filtered by owner client-side never reaches anyone else's items, so the
	 * owner filter must select rows before the page is cut.
	 */
	function seedOwners() {
		// 150 newer CTO items fill the first page completely.
		for (let index = 0; index < 150; index += 1) {
			insert({
				id: idFor(1_000 + index),
				disposition: "accepted",
				accountableOwnerId: "tedi-cto",
				objectiveId: OBJECTIVE,
				createdAt: new Date(
					Date.UTC(2026, 5, 1) + index * 60_000,
				).toISOString(),
			});
		}
		// Three older CEO items, one linked to an objective.
		for (let index = 0; index < 3; index += 1) {
			insert({
				id: idFor(index),
				disposition: "accepted",
				accountableOwnerId: "tedi-ceo",
				objectiveId: index === 0 ? OBJECTIVE : null,
				createdAt: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
			});
		}
		insert({
			id: idFor(9_000),
			orgId: OTHER_ORG,
			disposition: "accepted",
			accountableOwnerId: "tedi-ceo",
		});
	}

	it("returns only the owner's items even when 100+ other items come first", async () => {
		seedOwners();
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			disposition: "accepted",
			accountableOwnerId: "tedi-ceo",
			limit: 100,
		});
		expect(page.total).toBe(3);
		expect(page.data.map((row) => row.id)).toEqual([
			idFor(2),
			idFor(1),
			idFor(0),
		]);
	});

	it("composes the owner filter with objectiveLinked", async () => {
		seedOwners();
		const linked = await listWorkItemsPage(db, {
			orgId: ORG,
			accountableOwnerId: "tedi-ceo",
			objectiveLinked: true,
		});
		expect(linked.data.map((row) => row.id)).toEqual([idFor(0)]);
		const unlinked = await listWorkItemsPage(db, {
			orgId: ORG,
			accountableOwnerId: "tedi-ceo",
			objectiveLinked: false,
		});
		expect(unlinked.total).toBe(2);
	});

	it("leaves the first page unchanged when both filters are omitted", async () => {
		seedOwners();
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			disposition: "accepted",
			limit: 100,
		});
		expect(page.total).toBe(153);
		expect(page.data).toHaveLength(100);
		expect(
			page.data.every((row) => row.accountableOwnerId === "tedi-cto"),
		).toBe(true);
	});
});

describe("customerVisiblePreFilter", () => {
	function seedWithMetadata(id: string, metadata: Record<string, unknown>) {
		sqlite
			.prepare(
				`INSERT INTO work_items (id,org_id,title,disposition,work_kind,created_at,metadata,admission_spec_revision)
				 VALUES (?,?,?,?,?,?,?,'test')`,
			)
			.run(
				id,
				ORG,
				"Seed",
				"proposed",
				"other",
				"2026-08-20T00:00:00.000Z",
				JSON.stringify(metadata),
			);
	}

	/**
	 * The filter exists so a customer board is not paging through factory
	 * records — at low visible density a bounded window finds nothing and
	 * renders "no open work".
	 */
	it("hides agent sessions and exact internal purposes only when requested", async () => {
		seedWithMetadata(idFor(1), { agentSession: "claude-code:abc" });
		seedWithMetadata(idFor(2), {
			purposeContext: "transitional_home_exception",
		});
		seedWithMetadata(idFor(7), {
			purposeContext: "transitional_task_intent_exception",
		});
		seedWithMetadata(idFor(3), {});
		seedWithMetadata(idFor(4), { purposeContext: "customer_request" });
		seedWithMetadata(idFor(5), { purposeContext: "transitional_customer" });

		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			customerVisiblePreFilter: true,
		});
		expect(page.data.map((row) => row.id).sort()).toEqual([
			idFor(3),
			idFor(4),
			idFor(5),
		]);
		expect(page.total).toBe(3);

		const unfiltered = await listWorkItemsPage(db, { orgId: ORG });
		expect(unfiltered.data.map((row) => row.id)).toContain(idFor(1));
	});
});

it("filters the executor before pagination and keeps organization scope", async () => {
	for (let n = 0; n < 30; n++)
		insert({ id: idFor(n), disposition: "accepted", projectId: PROJECT });
	sqlite
		.prepare(
			"UPDATE work_items SET metadata = ?, executor_type = 'external_agent', executor_id = 'codex' WHERE id = ?",
		)
		.run(JSON.stringify({ executor: "codex", retained: true }), idFor(0));
	insert({
		id: idFor(100),
		orgId: OTHER_ORG,
		disposition: "accepted",
		projectId: PROJECT,
	});
	sqlite
		.prepare(
			"UPDATE work_items SET metadata = ?, executor_type = 'external_agent', executor_id = 'codex' WHERE id = ?",
		)
		.run(JSON.stringify({ executor: "codex" }), idFor(100));
	const page = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: "codex",
		disposition: "accepted",
		projectId: PROJECT,
		limit: 1,
	});
	expect(page.total).toBe(1);
	expect(page.data.map((row) => row.id)).toEqual([idFor(0)]);
	expect(page.data[0]!.metadata).toMatchObject({ retained: true });
});

it("pages server-selected lanes and keeps held or malformed plans out of dispatch", async () => {
	const plans = [
		undefined,
		{ state: "ready", score: 90 },
		{ state: "held" },
		null,
		{ state: "unknown" },
	];
	for (let n = 0; n < plans.length; n++) {
		insert({ id: idFor(n), disposition: "accepted" });
		sqlite.prepare("UPDATE work_items SET metadata = ? WHERE id = ?").run(
			JSON.stringify({
				executor: "codex",
				...(n === 0 ? {} : { laneDispatch: plans[n] }),
			}),
			idFor(n),
		);
		sqlite
			.prepare(
				"UPDATE work_items SET executor_type = 'external_agent', executor_id = 'codex', dispatch_state = ? WHERE id = ?",
			)
			.run(
				plans[n]?.state === "ready" || plans[n]?.state === "held"
					? plans[n]!.state
					: null,
				idFor(n),
			);
	}
	insert({ id: idFor(100), orgId: OTHER_ORG });
	sqlite
		.prepare(
			"UPDATE work_items SET metadata = ?, executor_type = 'external_agent', executor_id = 'codex', dispatch_state = 'ready' WHERE id = ?",
		)
		.run(
			JSON.stringify({ executor: "codex", laneDispatch: { state: "ready" } }),
			idFor(100),
		);
	const page = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: "codex",
		dispatchReadyOnly: true,
		limit: 1,
	});
	// A missing plan is not ready; only the explicit ready state is.
	expect(page.total).toBe(1);
	expect(page.data.map((r) => r.id)).toEqual([idFor(1)]);
	const second = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: "codex",
		dispatchReadyOnly: true,
		limit: 1,
		offset: 1,
	});
	expect(second.data).toEqual([]);
	expect(
		(await listWorkItemsPage(db, { orgId: ORG, executor: "codex" })).total,
	).toBe(5);
});

it("lists accepted Work with no executor for the any-local lane, never held Work", async () => {
	insert({ id: idFor(0), disposition: "accepted" });
	insert({ id: idFor(1), disposition: "accepted" });
	insert({ id: idFor(2), disposition: "proposed" });
	sqlite
		.prepare("UPDATE work_items SET dispatch_state = 'held' WHERE id = ?")
		.run(idFor(1));
	const open = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: ["codex", "any-local"],
		dispatchReadyOnly: true,
	});
	expect(open.data.map((r) => [r.id, r.executorId])).toEqual([
		[idFor(0), "any-local"],
	]);
	expect(
		(
			await listWorkItemsPage(db, {
				orgId: ORG,
				executor: "codex",
				dispatchReadyOnly: true,
			})
		).data,
	).toEqual([]);
});

it.each(["drizzle", "drizzle-pg"])(
	"backfills the stored lane default without releasing Work in %s",
	async (directory) => {
		insert({ id: "open", disposition: "accepted", workKind: "operations" });
		insert({ id: "held", disposition: "accepted", workKind: "coding" });
		insert({ id: "blocked", disposition: "accepted", workKind: "coding" });
		insert({ id: "assigned", disposition: "accepted" });
		insert({ id: "predecessor" });
		sqlite.exec(`
			UPDATE work_items SET dispatch_state = 'held' WHERE id = 'held';
			UPDATE work_items SET executor_type = 'external_agent', executor_id = 'codex' WHERE id = 'assigned';
			INSERT INTO work_item_relations
				(id, org_id, from_work_item_id, to_work_item_id, relation_type, created_at)
			VALUES ('dependency', 'org-1', 'predecessor', 'blocked', 'blocks', '2026-08-20');
		`);
		const migrations = new URL(`../../../${directory}/`, import.meta.url);
		const migration = readdirSync(migrations).find((name) =>
			name.endsWith("_backfill-accepted-work-executor"),
		);
		const sql = readFileSync(
			new URL(`${migration}/migration.sql`, migrations),
			"utf8",
		);
		sqlite.exec(sql);
		sqlite.exec(sql);

		const assignments = await listWorkItemsPage(db, {
			orgId: ORG,
			limit: 10,
		});
		expect(
			Object.fromEntries(
				assignments.data.map((item) => [
					item.id,
					[item.executorId, item.dispatchState, item.admissionSpecRevision],
				]),
			),
		).toEqual({
			assigned: ["codex", null, "test"],
			blocked: ["any-local", "ready", "test"],
			held: ["any-local", "held", "test"],
			open: ["any-local", "ready", "test"],
			predecessor: [null, null, "test"],
		});

		const ready = () =>
			listWorkItemsPage(db, {
				orgId: ORG,
				executor: "any-local",
				executorType: "external_agent",
				dispatchReadyOnly: true,
			});
		expect((await ready()).data.map((item) => item.id)).toEqual(["open"]);
		sqlite.exec(
			"UPDATE work_items SET disposition = 'completed' WHERE id = 'predecessor'",
		);
		expect((await ready()).data.map((item) => item.id).sort()).toEqual([
			"blocked",
			"open",
		]);
	},
);

it("filters an executor set before pagination and count, preserving org scope", async () => {
	for (const [n, executor] of [
		"codex",
		"claude-code",
		"devin",
		"human",
		"tedi",
	].entries()) {
		insert({ id: idFor(n) });
		sqlite
			.prepare(
				"UPDATE work_items SET metadata=?, executor_type=?, executor_id=? WHERE id=?",
			)
			.run(
				JSON.stringify({ executor }),
				executor === "human" || executor === "tedi"
					? executor
					: "external_agent",
				executor,
				idFor(n),
			);
	}
	insert({ id: idFor(99), orgId: OTHER_ORG });
	sqlite
		.prepare(
			"UPDATE work_items SET metadata=?, executor_type='external_agent', executor_id='codex' WHERE id=?",
		)
		.run(JSON.stringify({ executor: "codex" }), idFor(99));
	const first = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: ["codex", "claude-code", "devin"],
		limit: 2,
	});
	expect(first.total).toBe(3);
	expect(first.data.map((row) => row.id)).toEqual([idFor(2), idFor(1)]);
	const second = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: ["codex", "claude-code", "devin"],
		limit: 2,
		offset: 2,
	});
	expect(second.total).toBe(3);
	expect(second.data.map((row) => row.id)).toEqual([idFor(0)]);
});

it("filters legacy human and tedi categories by executor type", async () => {
	insert({ id: idFor(1) });
	insert({ id: idFor(2) });
	sqlite
		.prepare("UPDATE work_items SET executor_type=?,executor_id=? WHERE id=?")
		.run("human", "person-1", idFor(1));
	sqlite
		.prepare("UPDATE work_items SET executor_type=?,executor_id=? WHERE id=?")
		.run("tedi", "worker-1", idFor(2));
	expect(
		(await listWorkItemsPage(db, { orgId: ORG, executor: "human" })).data.map(
			(row) => row.id,
		),
	).toEqual([idFor(1)]);
	expect(
		(await listWorkItemsPage(db, { orgId: ORG, executor: "tedi" })).data.map(
			(row) => row.id,
		),
	).toEqual([idFor(2)]);
});

it.each([{ executor: [] }, { executor: Array(11).fill("codex") }])(
	"rejects an invalid executor filter size",
	async ({ executor }) => {
		await expect(
			listWorkItemsPage(db, { orgId: ORG, executor }),
		).rejects.toThrow("between 1 and 10");
	},
);

it("selects high-priority and due Work before paging", async () => {
	insert({ id: idFor(1), disposition: "accepted", priority: "high" });
	insert({
		id: idFor(2),
		disposition: "accepted",
		dueDate: "2026-11-20T12:00:00.000Z",
	});
	insert({ id: idFor(3), disposition: "accepted", projectId: PROJECT });
	insert({
		id: idFor(4),
		disposition: "accepted",
		deadline: "2026-12-01T12:00:00.000Z",
	});
	insert({ id: idFor(5), disposition: "completed", priority: "urgent" });

	const page = await listWorkItemsPage(db, {
		orgId: ORG,
		disposition: "accepted",
		mattersThrough: "2026-11-22T23:59:59.999Z",
		limit: 1,
	});
	expect(page.total).toBe(2);
	expect(page.data).toHaveLength(1);
	const all = await listWorkItemsPage(db, {
		orgId: ORG,
		disposition: "accepted",
		mattersThrough: "2026-11-22T23:59:59.999Z",
		limit: 10,
	});
	expect(all.data.map((row) => row.id).sort()).toEqual(
		[idFor(1), idFor(2)].sort(),
	);
});
