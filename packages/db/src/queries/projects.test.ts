import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { createD1Facade, type D1FacadeOptions } from "../test/d1-facade";
import { workItems } from "../schema/work-items";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	createProject,
	getProjectByIdForOrganization,
	listProjects,
	updateProject,
} from "./projects/crud";
import { listProjectPortfolio } from "./projects/rollups";
import { ProjectPurposeError } from "./projects/purpose";
import { createWorkItem } from "./work-items/work-item-create";

/**
 * Projects — CRUD + rollup against a REAL in-memory SQLite
 * engine via the production createDbClient path (mirrors capabilities.test.ts).
 */

const ORG = "org-1";
const NOW = "2026-07-17T00:00:00.000Z";
const LATER = "2026-07-18T00:00:00.000Z";
// Purpose-exception expiry anchored to the fixture clock, NOT the wall clock:
// createWorkItem validates expiry within (createdAt, createdAt + 30d], and no
// call here touches wall-clock selection, so NOW+7d stays valid-at-write
// forever (wall-clock-relative class: see work-items-selection.test.ts T_BASE
// note — a literal date here reads as expired once real time passes it).
const EXPIRY = new Date(
	Date.parse(NOW) + 7 * 24 * 60 * 60 * 1000,
).toISOString();

function fixture(options?: D1FacadeOptions): {
	db: DbClient;
	sqlite: DatabaseSync;
} {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Portfolio seeds write Attempts directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	return { db: createDbClient(createD1Facade(sqlite, options)), sqlite };
}

let counter = 0;
function nextId(prefix: string): string {
	counter += 1;
	return `${prefix}-${counter}`;
}

describe("organization-scoped project reads", () => {
	function readFixture() {
		let reads = 0;
		const { db, sqlite } = fixture({
			onPrepare(query) {
				expect(query).toMatch(/^select /i);
				reads++;
			},
		});
		sqlite
			.prepare(
				"INSERT INTO projects (id, org_id, key, name, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run("read-project", ORG, "READ", "Scoped project", NOW);
		return { db, reads: () => reads };
	}

	it("scopes the read to the organization", async () => {
		const { db, reads } = readFixture();
		expect(
			await getProjectByIdForOrganization(db, ORG, "read-project"),
		).toMatchObject({ id: "read-project", orgId: ORG });
		expect(
			await getProjectByIdForOrganization(db, ORG, "missing"),
		).toBeUndefined();
		expect(
			await getProjectByIdForOrganization(db, "other-org", "read-project"),
		).toBeUndefined();
		expect(reads()).toBe(3);
	});
});

describe("projects CRUD", () => {
	it("rejects changing objective context after work links to the project", async () => {
		const { db } = fixture();
		const project = await createProject(db, {
			id: nextId("proj"),
			orgId: ORG,
			key: "LOCKED",
			name: "Locked purpose",
			objectiveId: "objective-old",
			createdAt: NOW,
		});
		await createWorkItem(db, {
			id: nextId("wi"),
			orgId: ORG,
			title: "linked",
			projectId: project.id,
			workClass: "maintenance",
			purposeExceptionExpiresAt: EXPIRY,
			sourceIntentId: nextId("intent"),
			createdAt: NOW,
		});
		await expect(
			updateProject(db, project, {
				objectiveId: "objective-new",
				updatedAt: LATER,
			}),
		).rejects.toBeInstanceOf(ProjectPurposeError);
	});

	it("links a first objective and classifies only unclassified work", async () => {
		const { db } = fixture();
		const project = await createProject(db, {
			id: nextId("proj"),
			orgId: ORG,
			key: "FIRST",
			name: "First purpose",
			createdAt: NOW,
		});
		const unclassified = nextId("wi");
		await db.insert(workItems).values({
			admissionSpecRevision: "test",
			id: unclassified,
			orgId: ORG,
			title: "legacy",
			projectId: project.id,
			createdAt: NOW,
		});
		const exception = nextId("wi");
		await createWorkItem(db, {
			id: exception,
			orgId: ORG,
			title: "maintenance",
			projectId: project.id,
			workClass: "maintenance",
			purposeExceptionExpiresAt: EXPIRY,
			sourceIntentId: nextId("intent"),
			createdAt: NOW,
		});

		const updated = await updateProject(db, project, {
			objectiveId: "objective-new",
			updatedAt: LATER,
		});

		expect(updated?.objectiveId).toBe("objective-new");
		const rows = await db
			.select({
				id: workItems.id,
				objectiveId: workItems.objectiveId,
				workClass: workItems.workClass,
			})
			.from(workItems);
		const byId = new Map(rows.map((row) => [row.id, row]));
		expect(byId.get(unclassified)).toMatchObject({
			objectiveId: "objective-new",
			workClass: "objective",
		});
		expect(byId.get(exception)).toMatchObject({
			objectiveId: null,
			workClass: "maintenance",
		});
	});
});

describe("listProjectPortfolio", () => {
	it("excludes a private project before the limit while retaining public aggregates", async () => {
		const { db, sqlite } = fixture();
		const hidden = await createProject(db, {
			id: nextId("private"),
			orgId: ORG,
			key: "A-PRIVATE",
			name: "Private",
			createdAt: NOW,
		});
		const visible = await createProject(db, {
			id: nextId("public"),
			orgId: ORG,
			key: "B-PUBLIC",
			name: "Public",
			createdAt: NOW,
		});
		for (const project of [hidden, visible]) {
			const itemId = nextId("item");
			await db.insert(workItems).values({
				admissionSpecRevision: "test",
				id: itemId,
				orgId: ORG,
				projectId: project.id,
				title: `${project.name} work`,
				disposition: "accepted",
				createdAt: NOW,
			});
			sqlite
				.prepare(
					"INSERT INTO work_project_health_judgments (id,org_id,project_id,status,summary,actor_type,actor_id,observed_at) VALUES (?,?,?,?,'Late','system','tedix',?)",
				)
				.run(nextId("health"), ORG, project.id, "at_risk", NOW);
			sqlite
				.prepare(
					"INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at) VALUES (?,?,?,'tedi','tedi-nova',1,'2026-07-18T00:00:00.000Z',?)",
				)
				.run(nextId("attempt"), ORG, itemId, NOW);
			const session = nextId("session");
			sqlite
				.prepare(
					"INSERT INTO work_agent_sessions (id,organization_id,project_id,last_event_at,user_id,harness,session_key,state,state_since) VALUES (?,?,?,?,'user','codex',?,'done',?)",
				)
				.run(session, ORG, project.id, LATER, session, NOW);
		}
		const result = await listProjectPortfolio(db, {
			orgId: ORG,
			limit: 1,
			excludeProjectId: hidden.id,
		});
		expect(result.data).toHaveLength(1);
		expect(result.data[0]).toMatchObject({
			project: { id: visible.id },
			total: 1,
			byDisposition: { accepted: 1 },
			next: { title: "Public work" },
			health: "at_risk",
			lastActivityAt: LATER,
		});
		expect(JSON.stringify(result)).not.toContain(hidden.id);
		const unfiltered = await listProjectPortfolio(db, { orgId: ORG, limit: 1 });
		expect(unfiltered.data[0]?.project.id).toBe(hidden.id);
	});
});

it("preserves observer authority at the write even when an ordinary edit read stale metadata", async () => {
	const { db } = fixture();
	const project = await createProject(db, {
		id: nextId("observer"),
		orgId: ORG,
		key: "WATCH",
		name: "Watch",
		createdAt: NOW,
		metadata: { repositoryObserver: { owner: "old" }, label: "old" },
	});
	const { configureRepositoryObserver } =
		await import("./repository-observer-claims");
	const { RepositoryObserverConfigSchema } =
		await import("@tedix/api-contract/schemas/repository-observer");
	const config = RepositoryObserverConfigSchema.parse({
		repository: "example/product",
		ownerTediId: "11111111-1111-4111-8111-111111111111",
		escalationUserId: "human",
		instructions: "Read current evidence and report one diagnosis.",
	});
	expect(
		await configureRepositoryObserver(
			db,
			"another-org",
			project.id,
			config,
			LATER,
		),
	).toBe(false);
	expect(
		await configureRepositoryObserver(db, ORG, project.id, config, LATER),
	).toBe(true);
	const updated = await updateProject(db, project, {
		metadata: {
			...project.metadata,
			label: "new",
			repositoryObserver: { owner: "attacker" },
		},
		updatedAt: "2026-07-17T02:00:00.000Z",
	});
	expect(updated?.metadata?.repositoryObserver).toEqual(config);
	expect(updated?.metadata?.label).toBe("new");
});
it("cannot install observer authority through ordinary project metadata", async () => {
	const { db } = fixture();
	const project = await createProject(db, {
		id: nextId("unconfigured"),
		orgId: ORG,
		key: "UNCONFIGURED",
		name: "Unconfigured",
		createdAt: NOW,
	});
	const updated = await updateProject(db, project, {
		metadata: { repositoryObserver: { owner: "attacker" }, label: "safe" },
		updatedAt: LATER,
	});
	expect(updated?.metadata).toEqual({ label: "safe" });
});

it("excludes a protected project before counting, search and paging", async () => {
	const { db } = fixture();
	for (let index = 0; index < 5; index++)
		await createProject(db, {
			id: index === 2 ? "private-project" : `public-project-${index}`,
			orgId: ORG,
			key: `PX${index}`,
			name: "Scoped project",
			createdAt: NOW,
		});
	await createProject(db, {
		id: "other-project",
		orgId: "other-org",
		key: "PX9",
		name: "Scoped project",
		createdAt: NOW,
	});
	const input = {
		orgId: ORG,
		excludeProjectId: "private-project",
		search: "Scoped",
		limit: 2,
	};
	const first = await listProjects(db, { ...input, offset: 0 });
	const second = await listProjects(db, { ...input, offset: 2 });
	expect(first.total).toBe(4);
	expect(second.total).toBe(4);
	expect(first.data.map((project) => project.key)).toEqual(["PX0", "PX1"]);
	expect(second.data.map((project) => project.key)).toEqual(["PX3", "PX4"]);
	expect(
		(
			await listProjects(db, {
				orgId: "other-org",
				excludeProjectId: "private-project",
			})
		).total,
	).toBe(1);
});
