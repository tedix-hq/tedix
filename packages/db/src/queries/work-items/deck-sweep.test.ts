import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	listDeckSourceObjectives,
	listDeckSourceObjectivesAndWorkFacts,
	listDeckSourceStates,
} from "./deck-sweep";

const orgId = "fictional-maple";
const now = new Date("2026-10-22T12:00:00Z");
const at = now.toISOString();
const past = "2026-10-21T12:00:00Z";
const future = "2026-10-23T12:00:00Z";

function createDeckFixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed Attempt history directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const work = sqlite.prepare(
		`INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision)
		 VALUES(?1,?2,?1,?3,?4,'test')`,
	);
	const relation = sqlite.prepare(
		`INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at)
		 VALUES(?,?,?,?,?,?)`,
	);
	const attempt = sqlite.prepare(
		`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,finished_at,outcome)
		 VALUES(?1,?2,?3,'tedi','orchard',?4,?5,?6,?6,?7,?8,?9)`,
	);
	return {
		sqlite,
		db: createDbQueryClient(createD1Facade(sqlite)),
		work,
		relation,
		attempt,
	};
}

it("withdraws blocked and expired sources while keeping Work with a newer live Attempt", async () => {
	const { sqlite, db, work, relation, attempt } = createDeckFixture();
	const ids = ["dependency", "blocked", "renewed", "lapsed"];
	for (const id of ids) work.run(id, orgId, "accepted", at);
	relation.run("block", orgId, "dependency", "blocked", "blocks", at);
	attempt.run(
		"old",
		orgId,
		"renewed",
		"expired",
		1,
		past,
		past,
		past,
		"expired",
	);
	attempt.run("new", orgId, "renewed", "running", 2, at, future, null, null);
	attempt.run("lapsed", orgId, "lapsed", "running", 1, past, past, null, null);

	const states = await listDeckSourceStates(db, orgId, ids, now);
	expect(states.get("blocked")).toBe("blocked");
	expect(states.get("renewed")).toBe("accepted");
	expect(states.get("lapsed")).toBe("expired");

	sqlite
		.prepare("UPDATE work_items SET disposition='completed' WHERE id=?")
		.run("dependency");
	const unblocked = await listDeckSourceStates(db, orgId, ["blocked"], now);
	expect(unblocked.get("blocked")).toBe("accepted");
});

it("ranks served objectives using the organization's active objectives", async () => {
	const { sqlite, db } = createDeckFixture();
	const objective = sqlite.prepare(
		`INSERT INTO tedi_objectives(id,tedi_id,org_id,title,status,priority,created_at,accountable_owner_type,accountable_owner_id)
		 VALUES(?1,'t',?2,?3,?4,?5,?6,'tedi','t')`,
	);
	objective.run("grow", orgId, "Grow orchard sales", "active", 1, at);
	objective.run("keep", orgId, "Keep the cellar dry", "active", 2, at);
	objective.run("old", orgId, "Old harvest", "completed", 0, at);
	objective.run("foreign", "fictional-river", "Other tenant", "active", 0, at);

	const project = sqlite.prepare(
		`INSERT INTO projects(id,org_id,key,name,objective_id,created_at)
		 VALUES(?1,?2,?1,?1,?3,?4)`,
	);
	project.run("cellar", orgId, "keep", at);
	project.run("archive", orgId, "old", at);
	const work = sqlite.prepare(
		`INSERT INTO work_items(id,org_id,title,disposition,work_class,objective_id,project_id,created_at,admission_spec_revision)
		 VALUES(?1,?2,?1,'accepted',?3,?4,?5,?6,'test')`,
	);
	work.run("own", orgId, "objective", "grow", "cellar", at);
	work.run("inherits", orgId, "maintenance", "grow", "cellar", at);
	work.run("inactive", orgId, null, null, "archive", at);
	work.run("cross", orgId, "objective", "foreign", null, at);

	const served = await listDeckSourceObjectives(db, orgId, [
		"own",
		"inherits",
		"inactive",
		"cross",
	]);
	expect(Object.fromEntries(served)).toEqual({
		own: { id: "grow", title: "Grow orchard sales", priority: 1, top: true },
		inherits: {
			id: "keep",
			title: "Keep the cellar dry",
			priority: 2,
			top: false,
		},
	});

	objective.run("north", orgId, "Unlinked north star", "active", 0, at);
	const withUnlinkedLeader = await listDeckSourceObjectives(db, orgId, ["own"]);
	expect(withUnlinkedLeader.get("own")?.top).toBe(false);
});

it("reads ranking facts in D1 and counts only accepted Work blocked by the source", async () => {
	const { sqlite, db, work, relation, attempt } = createDeckFixture();
	sqlite
		.prepare(
			`INSERT INTO work_items(id,org_id,title,disposition,risk_level,due_date,deadline,created_at,admission_spec_revision)
			 VALUES('demo',?,'Demo day','accepted','high',?,?,?,'test')`,
		)
		.run(orgId, "2026-11-17", "2026-11-18T12:00:00Z", at);
	for (const id of ["ready", "live", "reference"])
		work.run(id, orgId, "accepted", at);
	work.run("done", orgId, "completed", at);
	work.run("proposal", orgId, "proposed", at);
	for (const id of ["ready", "live", "done", "proposal"])
		relation.run(id, orgId, "demo", id, "blocks", at);
	relation.run("reference", orgId, "demo", "reference", "references", at);
	attempt.run("running", orgId, "live", "running", 1, at, future, null, null);

	const { facts } = await listDeckSourceObjectivesAndWorkFacts(db, orgId, [
		"demo",
		"ready",
	]);
	expect(facts.get("demo")).toEqual({
		dueDate: "2026-11-17",
		deadline: "2026-11-18T12:00:00Z",
		riskLevel: "high",
		blocksCount: 2,
		blocksRunning: true,
	});
	expect(facts.get("ready")).toMatchObject({
		blocksCount: 0,
		blocksRunning: false,
	});
});
