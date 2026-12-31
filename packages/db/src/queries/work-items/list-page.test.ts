import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const OBJECTIVE = "objective-1";
const PROJECT = "project-1";

type InsertWork = {
	id: string;
	orgId?: string;
	title?: string;
	disposition?: string;
	workKind?: string;
	objectiveId?: string | null;
	projectId?: string | null;
	accountableOwnerId?: string | null;
	executorId?: string;
	dispatchState?: "ready" | "held";
	metadata?: Record<string, unknown>;
	priority?: string;
	dueDate?: string | null;
	deadline?: string | null;
	createdAt?: string;
};

const insertSql = `INSERT INTO work_items
			 (id,org_id,title,disposition,work_kind,objective_id,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state,metadata,priority_level,due_date,deadline,created_at,admission_spec_revision)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'test')`;
const values = (row: InsertWork) => [
	row.id,
	row.orgId ?? ORG,
	row.title ?? "Seed",
	row.disposition ?? "proposed",
	row.workKind ?? "other",
	row.objectiveId ?? null,
	row.projectId ?? null,
	row.accountableOwnerId ? "tedi" : null,
	row.accountableOwnerId ?? null,
	row.executorId ? "external_agent" : null,
	row.executorId ?? null,
	row.dispatchState ?? null,
	row.metadata ?? {},
	row.priority ?? "normal",
	row.dueDate ?? null,
	row.deadline ?? null,
	row.createdAt ?? "2026-08-20T00:00:00.000Z",
];

function d1Fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	const insert = (row: InsertWork) => {
		const args = values(row);
		args[12] = JSON.stringify(args[12]);
		sqlite.prepare(insertSql).run(...(args as (string | null)[]));
	};
	return { sqlite, insert };
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('${ORG}','Org','org'), ('${OTHER_ORG}','Other','other');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('goal-tedi','${ORG}','Goal','goal');
		INSERT INTO tedi_objectives (id,org_id,tedi_id,title,accountable_owner_type,accountable_owner_id,created_at)
		VALUES ('${OBJECTIVE}','${ORG}','goal-tedi','Goal','tedi','goal-tedi','2026-08-20');
		INSERT INTO projects (id,org_id,key,name,objective_id,created_at) VALUES
			('${PROJECT}','${ORG}','P','Project','${OBJECTIVE}','2026-08-20'),
			('private-project','${ORG}','PRIVATE','Private',NULL,'2026-08-20'),
			('foreign-project','${OTHER_ORG}','FOREIGN','Foreign',NULL,'2026-08-20');
	`);
	const insert = (row: InsertWork) =>
		engine.query(
			`INSERT INTO work_items
			 (id,org_id,title,disposition,work_kind,objective_id,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state,metadata,priority_level,due_date,deadline,created_at,admission_spec_revision)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'test')`,
			values(row),
		);
	return { db, engine, insert };
}

function readMigration(directory: string, suffix: string) {
	// Migration timestamps can change when the files are restamped.
	const migrations = new URL(`../../../${directory}/`, import.meta.url);
	const name = readdirSync(migrations).find((name) => name.endsWith(suffix));
	return readFileSync(new URL(`${name}/migration.sql`, migrations), "utf8");
}

describe("listWorkItemsPage filters and counts in SQL", () => {
	it("pages and counts open Work with no group in the selected scope", async () => {
		const { db, insert, engine } = await fixture();
		await insert({ id: "proposal", projectId: PROJECT });
		await insert({
			id: "accepted",
			projectId: PROJECT,
			disposition: "accepted",
		});
		await insert({ id: "done", projectId: PROJECT, disposition: "completed" });
		await insert({
			id: "cancelled",
			projectId: PROJECT,
			disposition: "cancelled",
		});
		await insert({
			id: "grouped",
			projectId: PROJECT,
			disposition: "accepted",
		});
		await insert({
			id: "direct-goal",
			objectiveId: OBJECTIVE,
			disposition: "accepted",
		});
		await insert({ id: "unrelated", disposition: "accepted" });
		await insert({
			id: "other-org",
			orgId: OTHER_ORG,
			projectId: "foreign-project",
		});
		await engine.exec(`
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

	it("leaves out one project's rows, or lists only the given projects", async () => {
		const { db, insert } = await fixture();
		await insert({ id: "private", projectId: "private-project" });
		await insert({ id: "other", projectId: PROJECT });
		await insert({ id: "none" });
		const page = await listWorkItemsPage(db, {
			orgId: ORG,
			excludeProjectId: "private-project",
		});
		expect(page.total).toBe(2);
		expect(page.data.map(({ id }) => id).sort()).toEqual(["none", "other"]);
		// A workspace linked to no project must not list the whole organization.
		for (const [projectIds, ids] of [
			[[], []],
			[
				[PROJECT, "private-project"],
				["other", "private"],
			],
		])
			expect(
				(await listWorkItemsPage(db, { orgId: ORG, projectIds })).data
					.map(({ id }) => id)
					.sort(),
			).toEqual(ids);
	});

	it("backfills long title matches and keeps the D1 search index current through edits and deletion", () => {
		const { sqlite, insert } = d1Fixture();
		sqlite.exec(`DROP TRIGGER work_item_title_search_insert;
			DROP TRIGGER work_item_title_search_update;
			DROP TRIGGER work_item_title_search_delete;
			DROP TABLE work_item_title_search;`);
		// Long searches previously exceeded D1's 50-byte LIKE pattern limit.
		const phrase =
			'"quoted" 100% coverage across the entire embedded widget pipeline';
		insert({ id: "match", title: `Before ${phrase}`, projectId: PROJECT });
		insert({
			id: "other",
			orgId: OTHER_ORG,
			title: phrase,
			projectId: PROJECT,
		});
		sqlite.exec(readMigration("drizzle", "_work_title_search"));
		const search = (title: string) =>
			sqlite
				.prepare(
					`SELECT item.id FROM work_item_title_search
					JOIN work_items item ON item.rowid = work_item_title_search.rowid
					WHERE item.org_id = ? AND item.project_id = ? AND work_item_title_search MATCH lower(?)`,
				)
				.all(ORG, PROJECT, `"${title.replaceAll('"', '""')}"`);
		expect(search(phrase.toUpperCase())).toEqual([{ id: "match" }]);
		sqlite.exec(
			"UPDATE work_items SET title='After replacement' WHERE id='match'",
		);
		expect(search("replacement")).toEqual([{ id: "match" }]);
		expect(search(phrase)).toEqual([]);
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
		const { db, insert, engine } = await fixture();
		await insert({
			id: "work",
			disposition: "accepted",
			executorId: "codex",
			dispatchState: "ready",
		});
		await engine.exec(`
			INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('tedi','org-1','Runner','runner','active');
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('admission','org-1','work',1,'test','tedi','tedi','admitted','2026-11-19T00:00:00.000Z','2026-11-21T00:00:00.000Z','2026-11-19T00:00:00.000Z');
			INSERT INTO work_attempts (id,org_id,work_item_id,admission_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at)
			VALUES ('attempt','org-1','work','admission','tedi','tedi','finished','succeeded',1,'2026-11-19T00:00:00.000Z','2026-11-19T00:00:00.000Z','2026-11-21T00:00:00.000Z','2026-11-20T00:00:00.000Z');
		`);
		// Rewrite the settled outcome in place; the terminal-state guard would refuse it.
		await engine.exec(
			"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_update_guard",
		);
		const list = () =>
			listWorkItemsPage(db, {
				orgId: ORG,
				executor: "codex",
				dispatchReadyOnly: true,
				now: "2026-11-24T00:00:00.000Z",
			});
		expect((await list()).data).toEqual([]);
		await engine.exec(
			"UPDATE work_attempts SET outcome='failed' WHERE id='attempt'",
		);
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);
		await engine.exec(
			"UPDATE work_attempts SET outcome='landed_unverified' WHERE id='attempt'",
		);
		expect((await list()).data).toEqual([]);
		await engine.exec(
			`UPDATE work_items SET metadata=jsonb_set(metadata,'{decisionContinuation}','{"at":"2026-11-21T00:00:00.000Z"}') WHERE id='work'`,
		);
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);
		await engine.exec("UPDATE work_items SET metadata='{}' WHERE id='work'");
		await engine.exec("UPDATE work_items SET version=2 WHERE id='work'");
		expect((await list()).data.map((item) => item.id)).toEqual(["work"]);

		// Admission still waits on main settlement across Work revisions.
		await engine.exec(
			`UPDATE work_attempts SET metadata='{"settlement":{"mode":"commit"}}' WHERE id='attempt'`,
		);
		expect((await list()).total).toBe(0);

		await engine.exec(`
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
		await engine.exec("UPDATE work_items SET max_attempts=1 WHERE id='work'");
		expect((await list()).total).toBe(0);
	});

	it("leaves out Work held by an unexpired Attempt until its lease ends", async () => {
		const { db, insert, engine } = await fixture();
		await insert({
			id: "work",
			disposition: "accepted",
			executorId: "codex",
			dispatchState: "ready",
		});
		await engine.exec(`
			INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('tedi','org-1','Runner','runner','active');
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('admission','org-1','work',1,'test','tedi','tedi','admitted','2026-12-04T00:00:00.000Z','2026-12-04T01:00:00.000Z','2026-12-04T00:00:00.000Z');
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
});

it("finds an owner's Work beyond a full page of someone else's Work", async () => {
	const { db, insert } = await fixture();
	for (let index = 0; index < 100; index += 1) {
		await insert({
			id: `cto-${index}`,
			disposition: "accepted",
			accountableOwnerId: "tedi-cto",
		});
	}
	await insert({
		id: "ceo-work",
		disposition: "accepted",
		accountableOwnerId: "tedi-ceo",
		createdAt: "2026-08-01T00:00:00.000Z",
	});
	insert({
		id: "other-org-ceo",
		orgId: OTHER_ORG,
		disposition: "accepted",
		accountableOwnerId: "tedi-ceo",
	});
	const page = await listWorkItemsPage(db, {
		orgId: ORG,
		disposition: "accepted",
		accountableOwnerId: "tedi-ceo",
		limit: 100,
	});
	expect(page).toMatchObject({
		total: 1,
		data: [{ id: "ceo-work" }],
	});
});

it("excludes agent sessions and internal purposes from the customer page", async () => {
	const { db, insert } = await fixture();
	await insert({
		id: "session",
		metadata: { agentSession: "claude-code:abc" },
	});
	await insert({
		id: "internal",
		metadata: { purposeContext: "transitional_home_exception" },
	});
	insert({ id: "ordinary" });
	insert({
		id: "customer",
		metadata: { purposeContext: "transitional_customer" },
	});
	const page = await listWorkItemsPage(db, {
		orgId: ORG,
		customerVisiblePreFilter: true,
		limit: 2,
	});
	expect(page).toMatchObject({
		total: 2,
		data: [
			{ id: "ordinary" },
			{ id: "customer", metadata: { purposeContext: "transitional_customer" } },
		],
	});
	expect((await listWorkItemsPage(db, { orgId: ORG })).total).toBe(4);
});

it("pages and counts both single and multiple executor matches in the organization", async () => {
	const { db, insert } = await fixture();
	await insert({ id: "a-codex", executorId: "codex" });
	await insert({ id: "b-claude", executorId: "claude-code" });
	await insert({ id: "c-devin", executorId: "devin" });
	await insert({ id: "d-unassigned" });
	await insert({ id: "e-other-org", orgId: OTHER_ORG, executorId: "codex" });
	const list = (executor: string | string[], offset = 0) =>
		listWorkItemsPage(db, {
			orgId: ORG,
			executor,
			limit: 2,
			offset,
		});
	expect(await list("codex")).toMatchObject({
		total: 1,
		data: [{ id: "a-codex" }],
	});
	const executors = ["codex", "claude-code", "devin"];
	expect(await list(executors)).toMatchObject({
		total: 3,
		data: [{ id: "c-devin" }, { id: "b-claude" }],
	});
	expect(await list(executors, 2)).toMatchObject({ data: [{ id: "a-codex" }] });
	expect(await list(executors, 3)).toEqual({ total: 3, data: [] });
});

it("dispatches only Work marked ready in the organization and returns grant counts", async () => {
	const { db, insert } = await fixture();
	const lane = { executorId: "codex", disposition: "accepted" };
	await insert({ ...lane, id: "ready", dispatchState: "ready" });
	await insert({ ...lane, id: "held", dispatchState: "held" });
	await insert({
		...lane,
		id: "old-plan",
		metadata: { laneDispatch: { state: "ready" } },
	});
	insert({
		...lane,
		id: "other-org",
		orgId: OTHER_ORG,
		dispatchState: "ready",
	});

	const list = (dispatchReadyOnly: boolean) =>
		listWorkItemsPage(db, {
			orgId: ORG,
			executor: "codex",
			dispatchReadyOnly,
		});
	expect(await list(true)).toMatchObject({
		total: 1,
		data: [{ id: "ready", attemptGrantCount: 0 }],
	});
	const ordinary = (await list(false)).data.find(({ id }) => id === "ready");
	expect(ordinary).toBeDefined();
	expect(ordinary).not.toHaveProperty("attemptGrantCount");
});

it("lists accepted Work with no executor for the any-local lane, never held Work", async () => {
	const { db, insert } = await fixture();
	await insert({ id: "unassigned", disposition: "accepted" });
	await insert({ id: "held", disposition: "accepted", dispatchState: "held" });
	await insert({ id: "proposal" });
	const list = (executor: string | string[]) =>
		listWorkItemsPage(db, {
			orgId: ORG,
			executor,
			dispatchReadyOnly: true,
		});
	expect(await list(["codex", "any-local"])).toMatchObject({
		data: [{ id: "unassigned", executorId: "any-local" }],
	});
	expect((await list("codex")).data).toEqual([]);
});

it("backfills the stored lane default without releasing Work", async () => {
	const store = await fixture();
	const { db, insert } = store;
	const exec = (command: string) => store.engine.exec(command);
	await insert({
		id: "open",
		disposition: "accepted",
		workKind: "operations",
	});
	await insert({
		id: "held",
		disposition: "accepted",
		workKind: "coding",
		dispatchState: "held",
	});
	await insert({
		id: "blocked",
		disposition: "accepted",
		workKind: "coding",
	});
	await insert({
		id: "assigned",
		disposition: "accepted",
		executorId: "codex",
	});
	await insert({ id: "predecessor" });
	await exec(`
			INSERT INTO work_item_relations
				(id, org_id, from_work_item_id, to_work_item_id, relation_type, created_at)
			VALUES ('dependency', 'org-1', 'predecessor', 'blocked', 'blocks', '2026-08-20');
		`);
	const sql = readMigration("drizzle-pg", "_backfill-accepted-work-executor");
	await exec(sql);
	await exec(sql);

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
	await exec(
		"UPDATE work_items SET disposition = 'completed' WHERE id = 'predecessor'",
	);
	expect((await ready()).data.map((item) => item.id).sort()).toEqual([
		"blocked",
		"open",
	]);
});

it.each([{ executor: [] }, { executor: Array(11).fill("codex") }])(
	"rejects an invalid executor filter size",
	async ({ executor }) => {
		const { db } = await fixture();
		await expect(
			listWorkItemsPage(db, { orgId: ORG, executor }),
		).rejects.toThrow("between 1 and 10");
	},
);

it("selects high-priority and due Work before paging", async () => {
	const { db, insert } = await fixture();
	await insert({ id: "high", disposition: "accepted", priority: "high" });
	await insert({
		id: "due",
		disposition: "accepted",
		dueDate: "2026-11-20T12:00:00.000Z",
	});
	insert({ id: "undated", disposition: "accepted" });
	insert({
		id: "due-later",
		disposition: "accepted",
		deadline: "2026-12-01T12:00:00.000Z",
	});
	insert({ id: "completed", disposition: "completed", priority: "urgent" });

	const page = await listWorkItemsPage(db, {
		orgId: ORG,
		disposition: "accepted",
		mattersThrough: "2026-11-22T23:59:59.999Z",
		limit: 2,
	});
	expect(page).toMatchObject({
		total: 2,
		data: [{ id: "high" }, { id: "due" }],
	});
});

it("counts open project tasks due in an inclusive calendar range before paging", async () => {
	const { db, insert } = await fixture();
	for (const row of [
		{ id: "first-day", dueDate: "2026-12-28" },
		{ id: "last-day", dueDate: "2027-01-03T23:00:00-03:00" },
		{ id: "outside", dueDate: "2027-01-04" },
		{ id: "undated", deadline: "2026-12-30" },
		{ id: "invalid", dueDate: "2026-12-30 later" },
		{ id: "closed", dueDate: "2026-12-30", disposition: "completed" },
		{ id: "elsewhere", dueDate: "2026-12-30", projectId: "private-project" },
	])
		await insert({ projectId: PROJECT, ...row });
	const filters = {
		orgId: ORG,
		projectId: PROJECT,
		openOnly: true,
		dueDays: { from: "2026-12-28", through: "2027-01-03" },
		limit: 1,
	};
	const first = await listWorkItemsPage(db, filters);
	const second = await listWorkItemsPage(db, { ...filters, offset: 1 });
	expect(first.total).toBe(2);
	expect(second.total).toBe(2);
	expect([...first.data, ...second.data].map(({ id }) => id).sort()).toEqual([
		"first-day",
		"last-day",
	]);
});

it("keeps only overdue open Work before paging, using the viewer's calendar day", async () => {
	const { db, insert } = await fixture();
	for (const row of [
		{ id: "yesterday", dueDate: "2026-12-28" },
		{ id: "today", dueDate: "2026-12-29" },
		{ id: "undated", priority: "urgent" },
		{ id: "old-text", dueDate: "immediately" },
		{ id: "invalid-date", dueDate: "2026-11-99" },
		{ id: "finished", disposition: "completed", dueDate: "2026-12-28" },
		{ id: "cancelled", disposition: "cancelled", dueDate: "2026-12-28" },
		{ id: "another-org", orgId: OTHER_ORG, dueDate: "2026-12-28" },
		{ id: "deadline", deadline: "2026-12-28", disposition: "accepted" },
		{
			id: "due-takes-precedence",
			dueDate: "2026-12-29",
			deadline: "2026-12-28",
		},
		{ id: "still-yesterday", dueDate: "2026-12-29T07:59:59Z" },
		{ id: "at-midnight", dueDate: "2026-12-29T08:00Z" },
	]) {
		await insert(row);
	}
	const filters = {
		orgId: ORG,
		overdueBefore: { day: "2026-12-29", instant: "2026-12-29T08:00:00.000Z" },
	};
	const first = await listWorkItemsPage(db, { ...filters, limit: 2 });
	const last = await listWorkItemsPage(db, { ...filters, limit: 2, offset: 2 });
	expect(first.total).toBe(3);
	expect(first.data).toHaveLength(2);
	expect([...first.data, ...last.data].map(({ id }) => id).sort()).toEqual([
		"deadline",
		"still-yesterday",
		"yesterday",
	]);
});

it("filters recent completed Work to the epic before taking the newest completion", async () => {
	const { db, insert, engine } = await fixture();
	await engine.exec(`
		INSERT INTO work_cases (id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at,updated_at)
		VALUES ('epic','${ORG}','Epic','delivery','executing','system','tedix','2026-08-20','2026-08-20','2026-08-20'),
			('foreign-epic','${OTHER_ORG}','Foreign','delivery','executing','system','tedix','2026-08-20','2026-08-20','2026-08-20');
	`);
	const update = (...params: string[]) =>
		engine.query(
			"UPDATE work_items SET completed_at=$1, updated_at=$2 WHERE id=$3",
			params,
		);
	const attach = (...params: string[]) =>
		engine.query(
			"INSERT INTO work_case_items (id,org_id,case_id,work_item_id,discovered_at) VALUES ($1,$2,$3,$4,$5)",
			params,
		);
	const cutoff = "2026-12-01T00:00:00.000Z";
	for (const [id, completedAt, changedAt, disposition, memberOrg] of [
		["with-recent-edit", "2026-11-28", "2026-12-05", "completed", ORG],
		["newest-completion", "2026-12-03", "2026-12-03", "completed", ORG],
		["old", "2026-11-28", "2026-11-28", "completed", ORG],
		["open", "2026-12-05", "2026-12-05", "accepted", ORG],
		["wrong-epic", "2026-12-05", "2026-12-05", "completed", OTHER_ORG],
	] as const) {
		await insert({
			id,
			disposition,
			orgId: memberOrg,
			projectId: memberOrg === ORG ? PROJECT : "foreign-project",
		});
		await update(
			`${completedAt}T12:00:00.000Z`,
			`${changedAt}T12:00:00.000Z`,
			id,
		);
		await attach(
			id,
			memberOrg,
			memberOrg === ORG ? "epic" : "foreign-epic",
			id,
			cutoff,
		);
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

it("keeps the most recently changed Work when the limit cuts the list", async () => {
	const { db, engine, insert } = await fixture();
	await insert({ id: "new-urgent", priority: "urgent" });
	await insert({
		id: "old-changed-today",
		priority: "low",
		createdAt: "2026-01-01T00:00:00.000Z",
	});
	await engine.query("UPDATE work_items SET updated_at = $1 WHERE id = $2", [
		"2026-08-21T00:00:00.000Z",
		"old-changed-today",
	]);
	const { data } = await listWorkItemsPage(db, {
		orgId: ORG,
		sortBy: "changed",
		limit: 1,
	});
	expect(data.map(({ id }) => id)).toEqual(["old-changed-today"]);
});
