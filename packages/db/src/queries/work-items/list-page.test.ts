import type { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";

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

beforeEach(() => {
	sqlite = createMigratedSqlite({ foreignKeys: false });
	db = createDbQueryClient(createD1Facade(sqlite));
});

it("reads valid Work alongside rows with malformed or non-object contracts", async () => {
	const writeContract = sqlite.prepare(
		"UPDATE work_items SET acceptance_contract = ? WHERE id = ?",
	);
	const invalidContracts = {
		malformed: "{bad",
		"encoded-malformed": JSON.stringify("{bad"),
		scalar: "5",
		array: "[1]",
	};
	for (const [id, contract] of Object.entries(invalidContracts)) {
		insert({ id });
		writeContract.run(contract, id);
	}
	const validContract = { version: 1, doneLooksLike: "Keep valid contracts" };
	insert({ id: "valid" });
	writeContract.run(JSON.stringify({ ...validContract, claims: [] }), "valid");

	const page = await listWorkItemsPage(db, { orgId: ORG });
	expect(
		Object.fromEntries(
			page.data.map(({ id, acceptanceContract }) => [id, acceptanceContract]),
		),
	).toEqual({
		malformed: null,
		"encoded-malformed": null,
		scalar: null,
		array: null,
		valid: validContract,
	});
	expect(await getWorkItemById(db, "malformed", ORG)).toMatchObject({
		acceptanceContract: null,
	});
});

describe("listWorkItemsPage filters and counts in SQL", () => {
	it("pages and counts open Work with no group in the selected scope", async () => {
		insert({ id: "proposal", projectId: PROJECT });
		insert({ id: "accepted", projectId: PROJECT, disposition: "accepted" });
		insert({ id: "done", projectId: PROJECT, disposition: "completed" });
		insert({ id: "cancelled", projectId: PROJECT, disposition: "cancelled" });
		insert({ id: "grouped", projectId: PROJECT, disposition: "accepted" });
		insert({
			id: "direct-goal",
			objectiveId: OBJECTIVE,
			disposition: "accepted",
		});
		insert({ id: "unrelated", disposition: "accepted" });
		insert({ id: "other-org", orgId: OTHER_ORG, projectId: PROJECT });
		sqlite.exec(`
			INSERT INTO projects (id, org_id, key, name, objective_id, created_at, updated_at)
			VALUES ('project-1', 'org-1', 'P', 'Project', 'objective-1', '2026-08-20', '2026-08-20');
			INSERT INTO work_cases (id, org_id, title, kind, stage, accountable_owner_type, accountable_owner_id, opened_at, created_at, updated_at)
			VALUES ('group', 'org-1', 'Group', 'delivery', 'executing', 'system', 'tedix', '2026-08-20', '2026-08-20', '2026-08-20');
			INSERT INTO work_case_items (id, org_id, case_id, work_item_id, discovered_at)
			VALUES ('link', 'org-1', 'group', 'grouped', '2026-08-20');
		`);
		const filters = { orgId: ORG, openOnly: true, withoutWorkGroup: true };
		const page = await listWorkItemsPage(db, {
			...filters,
			projectId: PROJECT,
			limit: 1,
		});
		expect(page.total).toBe(2);
		expect(page.data.map(({ id }) => id)).toEqual(["proposal"]);
		const next = await listWorkItemsPage(db, {
			...filters,
			projectId: PROJECT,
			limit: 1,
			offset: 1,
		});
		expect(next.data.map(({ id }) => id)).toEqual(["accepted"]);
		const goal = await listWorkItemsPage(db, { ...filters, goalId: OBJECTIVE });
		expect(goal.total).toBe(3);
		expect(goal.data.map(({ id }) => id).sort()).toEqual([
			"accepted",
			"direct-goal",
			"proposal",
		]);
	});

	it("leaves out one project's rows and counts without them", async () => {
		insert({ id: "private", projectId: "private-project" });
		insert({ id: "other", projectId: PROJECT });
		insert({ id: "none" });
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			excludeProjectId: "private-project",
			limit: 1,
		});
		expect(page.total).toBe(2);
		expect(page.data).toHaveLength(1);
		const rest = await listWorkItemsPage(db, {
			orgId: ORG,
			excludeProjectId: "private-project",
		});
		expect(rest.data.map(({ id }) => id).sort()).toEqual(["none", "other"]);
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
	expect(page.data[0]?.attemptGrantCount).toBe(0);
	const second = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: "codex",
		dispatchReadyOnly: true,
		limit: 1,
		offset: 1,
	});
	expect(second.data).toEqual([]);
	const ordinary = await listWorkItemsPage(db, {
		orgId: ORG,
		executor: "codex",
	});
	expect(ordinary.total).toBe(5);
	expect(ordinary.data.some((row) => "attemptGrantCount" in row)).toBe(false);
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

it("filters recent completed Work to the epic before taking the newest completion", async () => {
	const update = sqlite.prepare(
		"UPDATE work_items SET completed_at = ?, updated_at = ? WHERE id = ?",
	);
	const attach = sqlite.prepare(
		"INSERT INTO work_case_items (id, org_id, case_id, work_item_id, discovered_at) VALUES (?, ?, 'epic', ?, ?)",
	);
	const cutoff = "2026-12-01T00:00:00.000Z";
	for (const [id, completedAt, changedAt, disposition, memberOrg] of [
		["with-recent-edit", "2026-11-28", "2026-12-05", "completed", ORG],
		["newest-completion", "2026-12-03", "2026-12-03", "completed", ORG],
		["old", "2026-11-28", "2026-11-28", "completed", ORG],
		["open", "2026-12-05", "2026-12-05", "accepted", ORG],
		["wrong-epic", "2026-12-05", "2026-12-05", "completed", OTHER_ORG],
	] as const) {
		insert({ id, disposition, projectId: PROJECT });
		update.run(
			`${completedAt}T12:00:00.000Z`,
			`${changedAt}T12:00:00.000Z`,
			id,
		);
		attach.run(id, memberOrg, id, cutoff);
	}

	const result = await listWorkItemsPage(db, {
		orgId: ORG,
		projectId: PROJECT,
		epicId: "epic",
		disposition: "completed",
		changedSince: cutoff,
		sortBy: "completion",
		limit: 1,
	});

	expect(result.total).toBe(2);
	expect(result.data.map((row) => row.id)).toEqual(["newest-completion"]);
});
