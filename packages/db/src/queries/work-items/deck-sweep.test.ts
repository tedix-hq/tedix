import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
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

async function createDeckFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id,name,slug) VALUES ($1,'Maple','maple'), ('fictional-river','River','river')",
		[orgId],
	);
	await engine.query(
		"INSERT INTO tedis (id,organization_id,name,slug) VALUES ('orchard',$1,'Orchard','orchard'), ('t',$1,'Goals','goals'), ('foreign-t','fictional-river','Foreign Goals','foreign-goals')",
		[orgId],
	);
	const work = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision)
		 VALUES($1,$2,$1,$3,$4,'test')`,
			params,
		);
	const relation = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at)
		 VALUES($1,$2,$3,$4,$5,$6)`,
			params,
		);
	const attempt = async (
		id: string,
		itemId: string,
		state: string,
		number: number,
		startedAt: string,
		expiresAt: string,
		finishedAt: string | null,
		outcome: string | null,
	) => {
		const admissionId = `admission-${id}`;
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ($1,$2,$3,1,'test','tedi','orchard','admitted',$4,$5,$4)`,
			[admissionId, orgId, itemId, startedAt, expiresAt],
		);
		await engine.query(
			`INSERT INTO work_attempts
				(id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,finished_at,outcome)
			VALUES ($1,$2,$3,$4,'tedi','orchard',$5,$6,$7,$7,$8,$9,$10)`,
			[
				id,
				admissionId,
				orgId,
				itemId,
				state,
				number,
				startedAt,
				expiresAt,
				finishedAt,
				outcome,
			],
		);
	};
	return { db, engine, work, relation, attempt };
}

it("withdraws blocked and expired sources while keeping Work with a newer live Attempt", async () => {
	const { engine, db, work, relation, attempt } = await createDeckFixture();
	const ids = ["dependency", "blocked", "renewed", "lapsed"];
	for (const id of ids) await work(id, orgId, "accepted", at);
	await relation("block", orgId, "dependency", "blocked", "blocks", at);
	await attempt(
		"old",
		"renewed",
		"expired",
		1,
		"2026-10-20T12:00:00Z",
		past,
		past,
		"expired",
	);
	await attempt("new", "renewed", "running", 2, at, future, null, null);
	await attempt(
		"lapsed",
		"lapsed",
		"running",
		1,
		"2026-10-20T12:00:00Z",
		past,
		null,
		null,
	);

	const states = await listDeckSourceStates(db, orgId, ids, now);
	expect(states.get("blocked")).toBe("blocked");
	expect(states.get("renewed")).toBe("accepted");
	expect(states.get("lapsed")).toBe("expired");

	await engine.query(
		"UPDATE work_items SET disposition='completed' WHERE id=$1",
		["dependency"],
	);
	const unblocked = await listDeckSourceStates(db, orgId, ["blocked"], now);
	expect(unblocked.get("blocked")).toBe("accepted");
});

it("ranks served objectives using the organization's active objectives", async () => {
	const { engine, db } = await createDeckFixture();
	const objective = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO tedi_objectives(id,tedi_id,org_id,title,status,priority,created_at,accountable_owner_type,accountable_owner_id)
		 VALUES($1,$7,$2,$3,$4,$5,$6,'tedi',$7)`,
			params,
		);
	await objective("grow", orgId, "Grow orchard sales", "active", 1, at, "t");
	await objective("keep", orgId, "Keep the cellar dry", "active", 2, at, "t");
	await objective("old", orgId, "Old harvest", "completed", 0, at, "t");
	await objective(
		"foreign",
		"fictional-river",
		"Other tenant",
		"active",
		0,
		at,
		"foreign-t",
	);

	const project = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO projects(id,org_id,key,name,objective_id,created_at)
		 VALUES($1,$2,$1,$1,$3,$4)`,
			params,
		);
	await project("cellar", orgId, "keep", at);
	await project("archive", orgId, "old", at);
	const work = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_items(id,org_id,title,disposition,work_class,objective_id,project_id,created_at,admission_spec_revision)
		 VALUES($1,$2,$1,'accepted',$3,$4,$5,$6,'test')`,
			params,
		);
	await work("own", orgId, "objective", "grow", "cellar", at);
	await work("inherits", orgId, "maintenance", "grow", "cellar", at);
	await work("inactive", orgId, null, null, "archive", at);
	await work("cross", orgId, "objective", "foreign", null, at);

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

	await objective("north", orgId, "Unlinked north star", "active", 0, at, "t");
	const withUnlinkedLeader = await listDeckSourceObjectives(db, orgId, ["own"]);
	expect(withUnlinkedLeader.get("own")?.top).toBe(false);
});

it("reads ranking facts on Postgres and counts only accepted Work blocked by the source", async () => {
	const { engine, db, work, relation, attempt } = await createDeckFixture();
	await engine.query(
		`INSERT INTO work_items(id,org_id,title,disposition,risk_level,due_date,deadline,created_at,admission_spec_revision)
			 VALUES('demo',$1,'Demo day','accepted','high',$2,$3,$4,'test')`,
		[orgId, "2026-11-17", "2026-11-18T12:00:00Z", at],
	);
	for (const id of ["ready", "live", "reference"])
		await work(id, orgId, "accepted", at);
	await work("done", orgId, "completed", at);
	await work("proposal", orgId, "proposed", at);
	await attempt("running", "live", "running", 1, at, future, null, null);
	for (const id of ["ready", "live", "done", "proposal"])
		await relation(id, orgId, "demo", id, "blocks", at);
	await relation("reference", orgId, "demo", "reference", "references", at);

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
