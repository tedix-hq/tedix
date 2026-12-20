import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { RepositoryObserverConfigSchema } from "@tedix/api-contract/schemas/repository-observer";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import { workAgentSessions } from "../schema/work-agent-sessions";
import { workProjectHealthJudgments } from "../schema/work-cases";
import { workItems } from "../schema/work-items";
import {
	createProject,
	getProjectByIdForOrganization,
	listProjects,
	updateProject,
	type CreateProjectParams,
} from "./projects/crud";
import { ProjectPurposeError } from "./projects/purpose";
import { listProjectPortfolio } from "./projects/rollups";
import { configureRepositoryObserver } from "./repository-observer-claims";
import { createWorkItem } from "./work-items/work-item-create";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const NOW = "2026-07-17T00:00:00.000Z";
const LATER = "2026-07-18T00:00:00.000Z";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	for (const id of [ORG, OTHER_ORG]) {
		await engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)",
			[id],
		);
	}
	return {
		engine,
		db,
		seedProject: (
			key: string,
			fields?: Partial<Pick<CreateProjectParams, "orgId" | "name">>,
		) =>
			createProject(db, {
				id: key,
				key,
				orgId: ORG,
				name: key,
				createdAt: NOW,
				...fields,
			}),
	};
}

it("reads a project only by its ID and organization", async () => {
	const { db, seedProject } = await fixture();
	const { id } = await seedProject("SCOPED");
	expect(await getProjectByIdForOrganization(db, ORG, id)).toMatchObject({
		id,
		orgId: ORG,
	});
	expect(
		await getProjectByIdForOrganization(db, ORG, "missing"),
	).toBeUndefined();
	expect(
		await getProjectByIdForOrganization(db, OTHER_ORG, id),
	).toBeUndefined();
});

it("filters protected, foreign and nonmatching projects before counting and paging", async () => {
	const { db, seedProject } = await fixture();
	for (const key of ["A", "B", "C-PRIVATE", "D", "E"]) {
		await seedProject(key, { name: "Scoped project" });
	}
	await seedProject("A-FOREIGN", { orgId: OTHER_ORG, name: "Scoped project" });
	await seedProject("A-NONMATCHING");

	const input = {
		orgId: ORG,
		excludeProjectId: "C-PRIVATE",
		search: "Scoped",
		limit: 2,
	};
	const first = await listProjects(db, input);
	const second = await listProjects(db, { ...input, offset: 2 });
	expect(first.data.map((project) => project.key)).toEqual(["A", "B"]);
	expect(second.data.map((project) => project.key)).toEqual(["D", "E"]);
	expect(second.total).toBe(4);
});

it("classifies only unclassified work on first objective assignment and then locks the objective", async () => {
	const { db, engine, seedProject } = await fixture();
	await engine.query(
		"INSERT INTO tedi_objectives (id, accountable_owner_type, accountable_owner_id, org_id, title, created_at, updated_at) VALUES ('first-objective', 'user', 'owner', $1, 'Objective', $2, $2)",
		[ORG, NOW],
	);
	const project = await seedProject("PURPOSE");
	const work = coreTable(db, workItems);
	await db.insert(coreTable(db, workItems)).values({
		admissionSpecRevision: "test",
		id: "legacy",
		orgId: ORG,
		title: "Legacy work",
		projectId: project.id,
		createdAt: NOW,
	});
	await createWorkItem(db, {
		id: "maintenance",
		orgId: ORG,
		title: "Maintenance work",
		projectId: project.id,
		workClass: "maintenance",
		purposeExceptionExpiresAt: LATER,
		sourceIntentId: "maintenance-intent",
		createdAt: NOW,
	});

	const updated = await updateProject(db, project, {
		objectiveId: "first-objective",
		updatedAt: LATER,
	});
	expect(updated?.objectiveId).toBe("first-objective");
	expect(
		await db
			.select({
				id: work.id,
				objectiveId: work.objectiveId,
				workClass: work.workClass,
			})
			.from(work),
	).toEqual(
		expect.arrayContaining([
			{ id: "legacy", objectiveId: "first-objective", workClass: "objective" },
			{ id: "maintenance", objectiveId: null, workClass: "maintenance" },
		]),
	);
	await expect(
		updateProject(db, project, {
			objectiveId: "different-objective",
			updatedAt: "2026-07-19T00:00:00.000Z",
		}),
	).rejects.toBeInstanceOf(ProjectPurposeError);
});

it("excludes a private portfolio project before the limit while retaining public aggregates", async () => {
	const { db, seedProject } = await fixture();
	const hidden = await seedProject("A-PRIVATE");
	const visible = await seedProject("B-PUBLIC");
	await db.insert(coreTable(db, workItems)).values(
		[hidden, visible].map(({ id }) => ({
			admissionSpecRevision: "test",
			id: `${id}-work`,
			orgId: ORG,
			projectId: id,
			title: `${id} work`,
			disposition: "accepted" as const,
			createdAt: NOW,
		})),
	);
	await db.insert(coreTable(db, workProjectHealthJudgments)).values({
		id: "health",
		orgId: ORG,
		projectId: visible.id,
		status: "at_risk",
		summary: "Late",
		actorType: "system",
		actorId: "tedix",
		observedAt: NOW,
	});
	await db.insert(coreTable(db, workAgentSessions)).values({
		id: "session",
		organizationId: ORG,
		projectId: visible.id,
		userId: "user",
		harness: "codex",
		sessionKey: "session",
		state: "done",
		stateSince: NOW,
		lastEventAt: LATER,
	});

	const input = { orgId: ORG, limit: 1, now: new Date(LATER) };
	const unfiltered = await listProjectPortfolio(db, input);
	expect(unfiltered.data[0]?.project.id).toBe(hidden.id);
	const filtered = await listProjectPortfolio(db, {
		...input,
		excludeProjectId: hidden.id,
	});
	expect(filtered.data).toMatchObject([
		{
			project: { id: visible.id },
			total: 1,
			byDisposition: { accepted: 1 },
			next: { title: "B-PUBLIC work" },
			health: "at_risk",
			lastActivityAt: LATER,
		},
	]);
});

it("prevents ordinary project edits from installing or overwriting observer authority", async () => {
	const { db, seedProject } = await fixture();
	const project = await seedProject("WATCH");
	const forgedObserver = { owner: "attacker" };
	const unconfigured = await updateProject(db, project, {
		metadata: { repositoryObserver: forgedObserver, label: "safe" },
		updatedAt: NOW,
	});
	expect(unconfigured?.metadata).toEqual({ label: "safe" });

	const config = RepositoryObserverConfigSchema.parse({
		repository: "example/product",
		ownerTediId: "11111111-1111-4111-8111-111111111111",
		escalationUserId: "human",
		instructions: "Read current evidence and report one diagnosis.",
	});
	expect(
		await configureRepositoryObserver(db, OTHER_ORG, project.id, config, LATER),
	).toBe(false);
	await configureRepositoryObserver(db, ORG, project.id, config, LATER);
	const edited = await updateProject(db, project, {
		metadata: { repositoryObserver: forgedObserver, label: "edited" },
		updatedAt: "2026-07-19T00:00:00.000Z",
	});
	expect(edited?.metadata).toEqual({
		repositoryObserver: config,
		label: "edited",
	});
});

it("uses a bounded D1 index seek for recent project Attempts", async () => {
	const statements: string[] = [];
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const db = createDbClient(
		createD1Facade(sqlite, {
			onPrepare: (query) => statements.push(query),
		}),
	);
	await createProject(db, {
		id: "recent-project",
		orgId: ORG,
		key: "RECENT",
		name: "Recent",
		createdAt: NOW,
	});
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "recent-work",
		orgId: ORG,
		projectId: "recent-project",
		title: "Example",
		createdAt: NOW,
	});
	sqlite.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2048)
			INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,executor_type,executor_id,started_at,heartbeat_at,finished_at,runtime_state,outcome)
			SELECT 'old-'||i, '${ORG}', 'recent-work', i, 'tedi', 'fictional', '${NOW}', '${NOW}', '${NOW}', 'finished', 'succeeded' FROM n;
			INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,executor_type,executor_id,started_at,heartbeat_at) VALUES
			('recent', '${ORG}', 'recent-work', 2049, 'tedi', 'fictional', '${LATER}', '${LATER}'),
			('foreign', 'org-2', 'recent-work', 1, 'tedi', 'fictional', '${LATER}', '2026-07-20T00:00:00.000Z');
			ANALYZE;`);
	const { data } = await listProjectPortfolio(db, {
		orgId: ORG,
		limit: 100,
		now: new Date("2026-07-19T12:00:00.000Z"),
	});
	expect(data[0]?.lastActivityAt).toBe(LATER);
	const query = statements.find((query) =>
		query.includes('"attempt_project_id"'),
	)!;
	const plan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(ORG, ORG, "2026-07-18")
		.map((row) => row.detail);
	expect(plan.join("\n")).toMatch(
		/SEARCH work_attempts USING INDEX \w+ \(org_id=\? AND .*started_at>\?\)/,
	);
	expect(plan.join("\n")).not.toMatch(/SCAN work_attempts/);
});
