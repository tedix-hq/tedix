import type { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { listContinuityScopes } from "./continuity-history";
import type { ContinuityScope } from "./stall-recovery";
import {
	readStallRecoveryPage,
	type StallRecoveryCursor,
} from "./stall-recovery-checkpoints";

const ORG = "fictional-orchard";
const OTHER_ORG = "fictional-forest";
const CREATED = "2026-10-01T00:00:00.000Z";
const SESSION_DAY = "2026-11-13";
const SHARED_COMPLETION = "2026-11-14 12:30:00";
const PROJECT_IDS = Array.from(
	{ length: 23 },
	(_, index) => `p-${String(index).padStart(2, "0")}`,
);

// Include exact boundaries (200 and 2,200) and a project with several continuations.
const WORK = {
	"project:p-03": 4_450,
	"project:p-04": 2_200,
	"project:p-05": 200,
	"project:p-06": 3,
	"objective:o-big": 450,
	"objective:o-small": 2,
};

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// The fixture writes Attempt history directly, without admissions.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		 INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('river','${ORG}','River','river','active');
		 INSERT INTO tedi_objectives(id,org_id,tedi_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES
			('o-big','${ORG}','river','Big objective','${CREATED}','tedi','river'),
			('o-small','${ORG}','river','Small objective','${CREATED}','tedi','river'),
			('o-shared','${ORG}','river','Shared objective','${CREATED}','tedi','river'),
			('o-other','${OTHER_ORG}','river','Foreign objective','${CREATED}','tedi','river');
		 INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('p-other','${OTHER_ORG}','OTHER','Foreign project','${CREATED}');`);
	const project = sqlite.prepare(
		"INSERT INTO projects(id,org_id,key,name,lead_tedi_id,created_at) VALUES (?,?,?,?,'river',?)",
	);
	for (const id of PROJECT_IDS)
		project.run(id, ORG, id.toUpperCase(), id, CREATED);

	const work = sqlite.prepare(
		"INSERT INTO work_items(id,org_id,title,project_id,objective_id,disposition,admission_spec_revision,created_at,updated_at) VALUES (?,?,'Example',?,?,?,'spec-example',?,?)",
	);
	// Interleave scopes so their Work does not occupy contiguous rowids.
	const workByScope = Object.entries(WORK);
	const longest = Math.max(...Object.values(WORK));
	for (let row = 0; row < longest; row++) {
		for (const [key, total] of workByScope) {
			if (row >= total) continue;
			const [kind, scopeId] = key.split(":") as [string, string];
			let disposition = row === 1 ? "cancelled" : "completed";
			if (row === 10 || row === 1_200) disposition = "proposed";
			if (row === 0 || row === total - 1) disposition = "accepted";
			work.run(
				`${scopeId}-w${row}`,
				ORG,
				kind === "project" ? scopeId : null,
				kind === "objective" ? scopeId : null,
				disposition,
				CREATED,
				CREATED,
			);
		}
	}
	// Later foreign records name the same project or Work Item.
	work.run(
		"foreign-work",
		OTHER_ORG,
		"p-03",
		null,
		"accepted",
		CREATED,
		CREATED,
	);
	// p-03's newest Attempt is in its last slice; p-04's newest skill run is
	// in a middle slice; o-big's heartbeat is in its first slice.
	sqlite.exec(`
		 INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,finished_at,runtime_state,outcome) VALUES
			('first','${ORG}','p-03-w10','tedi','river',1,'${CREATED}','${CREATED}','${CREATED}','failed','failed'),
			('cancelled','${ORG}','p-03-w1','tedi','river',1,'${CREATED}','${CREATED}','${CREATED}','failed','failed'),
			('completed','${ORG}','p-03-w2','tedi','river',1,'${CREATED}','${CREATED}','${CREATED}','failed','failed'),
			('last','${ORG}','p-03-w4449','tedi','river',1,'${CREATED}','${CREATED}','2026-11-10T08:15:30.250Z','failed','failed'),
			('heartbeat','${ORG}','o-big-w5','tedi','river',1,'${CREATED}','2026-11-12T10:00:00.000Z',NULL,'running',NULL),
			('foreign','${OTHER_ORG}','foreign-work','tedi','river',1,'${CREATED}','${CREATED}','2026-12-01T00:00:00.000Z','failed','failed'),
			('foreign-attempt','${OTHER_ORG}','p-03-w0','tedi','river',2,'${CREATED}','${CREATED}','2026-12-02T00:00:00.000Z','failed','failed');
		 INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,workflow_instance_id,work_item_id,status,runtime_environment,started_at,completed_at) VALUES
			('middle','${ORG}','skill-example','river','middle','p-04-w1000','completed','production','${CREATED}','2026-11-11T09:00:00.000Z'),
			('small','${ORG}','skill-example','river','small','o-small-w0','completed','production','${CREATED}','2026-10-01T05:00:00.000Z');
		 INSERT INTO work_agent_sessions(id,organization_id,user_id,harness,session_key,project_id,state,state_since,last_event_at,created_at,updated_at) VALUES
			('api','${ORG}','ada','codex','api','p-06','working','${CREATED}','${SESSION_DAY}T11:00:00.000Z','${CREATED}','${CREATED}'),
			('sql','${ORG}','ada','codex','sql','p-06','working','${CREATED}','${SESSION_DAY} 23:30:00','${CREATED}','${CREATED}'),
			('old','${ORG}','ada','codex','old','p-06','working','${CREATED}','2026-11-12T23:59:59.999Z','${CREATED}','${CREATED}'),
			('foreign-session','${OTHER_ORG}','ada','codex','foreign','p-06','working','${CREATED}','2026-12-30T00:00:00.000Z','${CREATED}','${CREATED}');
		 UPDATE projects SET objective_id = 'o-shared' WHERE org_id = '${ORG}' AND id IN ('p-15','p-21');
		 INSERT INTO os_workspace_projects(id,organization_id,workspace_id,project_id,status,created_by_kind,created_by_id) VALUES
			('first','${ORG}','ws-shared','p-01','active','user','ada'),
			('middle','${ORG}','ws-shared','p-09','active','user','ada'),
			('own','${ORG}','ws-own','p-12','active','user','ada'),
			('removed','${ORG}','ws-shared','p-13','removed','user','ada'),
			('last','${ORG}','ws-shared','p-20','active','user','ada'),
			('foreign','${OTHER_ORG}','ws-shared','p-other','active','user','ada');
		 INSERT INTO os_gadget_executions(id,organization_id,workspace_id,gadget_id,status,granted_capabilities,policy_decision,created_by_kind,created_by_id,runtime_environment,created_at,completed_at) VALUES
			('api','${ORG}','ws-shared','gadget-example','completed','[]','{}','user','ada','production','${CREATED}','2026-11-14T12:00:00.000Z'),
			('sql','${ORG}','ws-shared','gadget-example','completed','[]','{}','user','ada','production','${CREATED}','${SHARED_COMPLETION}'),
			('open','${ORG}','ws-own','gadget-example','running','[]','{}','user','ada','production','2026-11-15 08:00:00',NULL),
			('own-done','${ORG}','ws-own','gadget-example','completed','[]','{}','user','ada','production','${CREATED}','2026-11-15T07:00:00.000Z'),
			('earlier-completion','${ORG}','ws-shared','gadget-example','completed','[]','{}','user','ada','production','2026-12-20T00:00:00.000Z','2026-11-13T00:00:00.000Z'),
			('staging','${ORG}','ws-shared','gadget-example','running','[]','{}','user','ada','staging','2026-12-25T00:00:00.000Z',NULL),
			('foreign','${OTHER_ORG}','ws-shared','gadget-example','running','[]','{}','user','ada','production','2026-11-16T01:00:00.000Z',NULL);`);
	const statements: string[] = [];
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare(query) {
				statements.push(query);
			},
		}),
	);
	return { sqlite, db, statements };
}

function useProductionStatistics(sqlite: DatabaseSync) {
	// Main in November 2026: tens of thousands of Work Items and Attempts,
	// a few hundred scopes. Small fixture statistics would mislead the planner.
	sqlite.exec(`ANALYZE;
		 DELETE FROM sqlite_stat1;
		 INSERT INTO sqlite_stat1(tbl,idx,stat) VALUES
			('work_items','idx_work_items_project','50000 400'),
			('work_items','idx_work_items_objective','50000 400'),
			('work_items','idx_work_items_org_objective','50000 500 400'),
			('work_items','idx_work_items_org_project_created','50000 500 400 1'),
			('work_items','idx_work_items_org_project_disposition','50000 500 400 60'),
			('work_items','uniq_work_items_org_id','50000 500 1'),
			('work_items','idx_work_items_org_disposition','50000 500 70'),
			('work_items','idx_work_items_org_created','50000 500 1'),
			('work_attempts','uniq_work_attempt_number','80000 800 2 1'),
			('work_attempts','idx_work_attempt_org_started','80000 800 1'),
			('work_attempts','idx_work_attempt_org_item_started','80000 800 2 1 1'),
			('skill_runs','idx_skill_runs_org_work_environment','11000 110 3 3'),
			('skill_runs','idx_skill_runs_org_status','11000 110 30'),
			('projects','idx_projects_status_id','300 150 1'),
			('projects','idx_projects_org_status_id','300 3 2 1'),
			('tedi_objectives','idx_objectives_status_id','200 100 1'),
			('tedi_objectives','idx_objectives_org_status_id','200 2 2 1');
		 ANALYZE sqlite_schema;`);
}

const isHistory = (query: string) => query.includes("os_gadget_executions");

function explain(sqlite: DatabaseSync, query: string) {
	return sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
		.map((row) => String(row.detail))
		.join("\n");
}

const OPEN_SCOPES = [
	["objective:o-big", 3, 0, "2026-11-12T10:00:00.000Z"],
	["objective:o-small", 2, 0, "2026-10-01T05:00:00.000Z"],
	["project:p-03", 4, 2, "2026-11-10T08:15:30.250Z"],
	["project:p-04", 4, 0, "2026-11-11T09:00:00.000Z"],
	["project:p-05", 3, 0, CREATED],
	["project:p-06", 2, 0, `${SESSION_DAY}T23:30:00.000Z`],
] as const;

function activitySummary(scope: ContinuityScope) {
	return [
		scope.key,
		scope.pendingCount,
		scope.failedCount,
		scope.lastActivityAt,
	];
}

it("keeps whole-scope totals and latest activity across Work and history slices", async () => {
	const { sqlite, db } = fixture();
	try {
		sqlite.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<203000)
			INSERT INTO work_agent_sessions(id,organization_id,user_id,harness,session_key,project_id,state,state_since,created_at,updated_at,last_event_at)
			SELECT 's-'||i, '${ORG}', 'ada', 'codex', 's-'||i, 'p-06', 'working', '${CREATED}', '${CREATED}', '${CREATED}',
			CASE WHEN i%2=0 THEN '${SESSION_DAY} 23:30:00' ELSE '${SESSION_DAY}T11:00:00.000Z' END FROM n`);
		let sessionComparisons = 0;
		let workspaceComparisons = 0;
		sqlite.function("julianday", (value) => {
			if (typeof value !== "string") return null;
			if (
				value.startsWith(`${SESSION_DAY} 23:30`) ||
				value.startsWith(`${SESSION_DAY}T11:00`)
			)
				sessionComparisons++;
			if (value === SHARED_COMPLETION) workspaceComparisons++;
			const timestamp = value.includes("T")
				? value
				: `${value.replace(" ", "T")}Z`;
			return Date.parse(timestamp) / 86_400_000 + 2_440_587.5;
		});

		const scopes = await listContinuityScopes(db);
		expect(scopes.map((scope) => scope.key)).toEqual([
			"objective:o-big",
			"objective:o-other",
			"objective:o-small",
			...PROJECT_IDS.map((id) => `project:${id}`),
			"project:p-other",
		]);
		expect(
			scopes.filter((scope) => scope.pendingCount > 0).map(activitySummary),
		).toEqual(OPEN_SCOPES);
		const byKey = new Map(scopes.map((scope) => [scope.key, scope]));
		for (const id of ["p-01", "p-09", "p-20"])
			expect(byKey.get(`project:${id}`)?.lastActivityAt, id).toBe(
				"2026-11-14T12:30:00.000Z",
			);
		expect(byKey.get("project:p-12")?.lastActivityAt).toBe(
			"2026-11-15T08:00:00.000Z",
		);
		expect(byKey.get("project:p-13")?.lastActivityAt).toBe(CREATED);
		expect(byKey.get("project:p-other")).toMatchObject({
			orgId: OTHER_ORG,
			lastActivityAt: "2026-11-16T01:00:00.000Z",
		});
		// The read stays bounded on a busy day and doesn't repeat the shared
		// workspace aggregation for each of the three statement slices.
		expect(sessionComparisons).toBeLessThanOrEqual(2);
		expect(workspaceComparisons).toBeLessThanOrEqual(1);
	} finally {
		sqlite.close();
	}
});

it("seeks bounded Work and history ranges under production-like statistics", async () => {
	const { sqlite, db, statements } = fixture();
	try {
		useProductionStatistics(sqlite);
		await listContinuityScopes(db, "", ORG);
		const first = explain(sqlite, statements[0]!);
		const continued = explain(
			sqlite,
			statements.find((query) => query.includes('"w".rowid >'))!,
		);
		for (const index of [
			"idx_work_items_project",
			"idx_work_items_org_objective",
		]) {
			expect(first).toMatch(
				new RegExp(`SEARCH w USING INDEX ${index} \\([^\\n]*rowid<\\?\\)`),
			);
			expect(continued).toMatch(
				new RegExp(
					`SEARCH x USING COVERING INDEX ${index} \\([^\\n]*rowid>\\?\\)`,
				),
			);
			expect(continued).toMatch(
				new RegExp(
					`SEARCH w USING INDEX ${index} \\([^\\n]*rowid>\\? AND rowid<\\?\\)`,
				),
			);
		}
		const history = explain(sqlite, statements.find(isHistory)!);
		for (const column of ["last_event_at", "completed_at", "created_at"])
			expect(history).toContain(`AND ${column}>? AND ${column}<?)`);
		expect(history).not.toMatch(/SCAN (?:p|l|g|o)\b|TEMP B-TREE FOR ORDER BY/);
	} finally {
		sqlite.close();
	}
});

it("resumes the bounded recovery cursor without emitting partial or duplicate scopes", async () => {
	const { sqlite, db, statements } = fixture();
	try {
		let cursor: StallRecoveryCursor = { after: "" };
		const observed: ContinuityScope[] = [];
		for (let tick = 0; tick < 30; tick++) {
			statements.length = 0;
			const { scopes, ...next } = await readStallRecoveryPage(
				db,
				cursor,
				"production",
			);
			expect(
				statements.filter((query) => !isHistory(query)).length,
			).toBeLessThanOrEqual(1);
			if (tick === 0)
				expect(scopes.map((scope) => scope.key)).toEqual(["objective:o-small"]);
			observed.push(...scopes);
			if (!next.after && !next.pending?.length) {
				expect(
					observed
						.sort((a, b) => a.key.localeCompare(b.key))
						.map(activitySummary),
				).toEqual(OPEN_SCOPES);
				return;
			}
			cursor = JSON.parse(JSON.stringify(next));
		}
		throw new Error("Recovery did not reach the end of the inventory");
	} finally {
		sqlite.close();
	}
});
