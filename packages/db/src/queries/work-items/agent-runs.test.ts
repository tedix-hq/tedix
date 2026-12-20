import { eq } from "drizzle-orm";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { configureLogStore } from "../../log-stores";
import { coreTable, postgresClientView } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { workAdmissions } from "../../schema/work-factory";
import {
	workAttemptMessages,
	workAttemptSteps,
} from "../../schema/work-attempt-activity";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { schemaDdl } from "../../test/schema-ddl";
import {
	applyMigrations,
	corePostgresMigrations,
	createMigratedPostgres,
	createTestPostgres,
} from "../../test/test-postgres";
import { AGENT_RUN_SOURCE } from "./agent-run-sources";
import {
	agentRunSupervisionState,
	listAgentRunSupervisors,
	recordAgentRunSupervisionRound,
} from "./agent-run-supervision";
import { listAgentRuns } from "./agent-runs";
import { acceptWorkItem } from "./work-item-accept";
import { createWorkItem } from "./work-item-create";

const now = "2026-10-10T12:00:00.000Z";
const later = "2026-10-10T12:30:00.000Z";
const earlier = "2026-10-10T11:00:00.000Z";
const executor = {
	executorType: "external_agent" as const,
	executorId: "agent",
	executorSessionId: "session",
	externalSessionKey: "codex:session",
};

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES
			('org','Example','example'),('elsewhere','Other','other'),('idle','Idle','idle');
	`);
	const run = (
		id: string,
		createdAt: string,
		extra: Partial<typeof workItems.$inferInsert> = {},
	) =>
		({
			id,
			orgId: "org",
			title: `Run ${id}`,
			disposition: "accepted" as const,
			executorType: "external_agent" as const,
			executorId: "codex",
			stewardType: "tedi" as const,
			stewardId: "tedi-a",
			sourceSessionKey: "agent:main:chat",
			metadata: { source: AGENT_RUN_SOURCE },
			admissionSpecRevision: "r1",
			createdAt,
			...extra,
		}) satisfies typeof workItems.$inferInsert;
	await db.insert(coreTable(db, workItems)).values([
		run("waiting", "2026-10-10T10:00:00.000Z"),
		run("running", "2026-10-10T10:01:00.000Z"),
		run("failed", "2026-10-10T10:02:00.000Z"),
		run("lapsed", "2026-10-10T10:03:00.000Z"),
		run("other-tedi", "2026-10-10T10:04:00.000Z", { stewardId: "tedi-b" }),
		run("other-org", "2026-10-10T10:05:00.000Z", { orgId: "elsewhere" }),
		run("other-source", "2026-10-10T10:08:00.000Z", {
			metadata: { source: "elsewhere" },
		}),
		run("no-chat", "2026-10-10T10:06:00.000Z", { sourceSessionKey: null }),
		run("tedi-task", "2026-10-10T10:07:00.000Z", {
			executorType: "tedi",
			executorId: "tedi-a",
		}),
		run("old", "2026-08-01T00:00:00.000Z"),
	]);
	return { db, engine };
}

const seedAgentRunSteward = `
	INSERT INTO organizations(id,name,slug) VALUES('org','Example','example');
	INSERT INTO tedis(id,organization_id,name,slug,status)
		VALUES('tedi-a','org','A','a','active');
`;

async function agentRunIds(db: DbQueryClient) {
	const runs = await listAgentRuns(db, { orgId: "org", state: "all", at: now });
	const supervisors = await listAgentRunSupervisors(db, {
		since: "2026-10-10T10:00:00.000Z",
		limit: 10,
	});
	return {
		runs: runs.map((run) => run.workItem.id).sort(),
		supervised: supervisors.flatMap((row) => row.workItemIds).sort(),
	};
}

describe("indexed agent run source", () => {
	it.each(["postgres", "d1"] as const)(
		"lists accepted native Work after creation and tracks source changes on %s",
		async (store) => {
			let db: DbQueryClient;
			if (store === "postgres") {
				const fixture = await createMigratedPostgres();
				onTestFinished(fixture.close);
				await fixture.engine.exec(seedAgentRunSteward);
				db = fixture.db;
			} else {
				const sqlite = createMigratedSqlite();
				sqlite.exec(seedAgentRunSteward);
				db = createDbQueryClient(createD1Facade(sqlite));
			}
			const actor = { type: "system", id: "tedix" } as const;
			const run = await createWorkItem(db, {
				id: "native-run",
				orgId: "org",
				title: "Run work",
				createdBy: actor,
				accountableOwnerType: actor.type,
				accountableOwnerId: actor.id,
				stewardType: "tedi",
				stewardId: "tedi-a",
				executorType: "external_agent",
				executorId: "codex",
				sourceSessionKey: "agent:main:chat",
				metadata: { source: AGENT_RUN_SOURCE },
				createdAt: earlier,
			});
			await acceptWorkItem(db, {
				orgId: run.orgId,
				workItemId: run.id,
				actor,
				allowMissingProject: true,
				acceptanceContract: { version: 1, doneLooksLike: "Run finished" },
				acceptedAt: earlier,
			});
			const listed = { runs: [run.id], supervised: [run.id] };
			expect(await agentRunIds(db)).toEqual(listed);
			// The production supervision write changes metadata but keeps its source.
			expect(
				await recordAgentRunSupervisionRound(db, {
					orgId: run.orgId,
					workItemId: run.id,
					expectedRounds: 0,
					state: { rounds: 1, lastRoundAt: now, seen: "first" },
				}),
			).toBe(true);
			expect(await agentRunIds(db)).toEqual(listed);

			const table = coreTable(db, workItems);
			await db.update(table).set({ metadata: {} }).where(eq(table.id, run.id));
			expect(await agentRunIds(db)).toEqual({ runs: [], supervised: [] });
			await db
				.update(table)
				.set({ metadata: { source: AGENT_RUN_SOURCE } })
				.where(eq(table.id, run.id));
			expect(await agentRunIds(db)).toEqual(listed);
		},
	);

	it("repairs older native rows and keeps the source on copied rows", async () => {
		const migrations = corePostgresMigrations();
		const migration = migrations.findIndex((entry) =>
			entry.name.endsWith("_sync-work-metadata-source"),
		);
		expect(migration).toBeGreaterThan(0);
		const { db, engine, url, close } = await createTestPostgres();
		onTestFinished(close);
		await applyMigrations(url, migrations.slice(0, migration));
		await engine.exec(`
			${seedAgentRunSteward}
			INSERT INTO work_items (
				id, org_id, title, disposition, executor_type, executor_id, steward_type,
				steward_id, source_session_key, metadata, metadata_source,
				admission_spec_revision, created_at
			)
			SELECT id, 'org', id, 'accepted', 'external_agent', 'codex', 'tedi',
				'tedi-a', 'agent:main:chat', metadata::jsonb, metadata_source, 'r1', '${earlier}'
			FROM (VALUES
				('native', '{"source":"${AGENT_RUN_SOURCE}"}', NULL),
				('copied', '{"source":"${AGENT_RUN_SOURCE}"}', '${AGENT_RUN_SOURCE}'),
				('stale', '{}', '${AGENT_RUN_SOURCE}')
			) AS rows(id, metadata, metadata_source);
		`);
		await applyMigrations(url, migrations.slice(migration, migration + 1));
		expect(await agentRunIds(db)).toEqual({
			runs: ["copied", "native"],
			supervised: ["copied", "native"],
		});
	});
});

async function seedAttempts({
	db,
	engine,
}: Awaited<ReturnType<typeof fixture>>) {
	// Seed Attempt history directly; admission is outside this suite.
	await engine.exec(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
	);
	const attempt = (
		id: string,
		workItemId: string,
		extra: Partial<typeof workAttempts.$inferInsert> = {},
	) => ({
		id,
		orgId: "org",
		workItemId,
		...executor,
		runtimeState: "running" as const,
		attemptNumber: 1,
		startedAt: earlier,
		heartbeatAt: earlier,
		expiresAt: later,
		...extra,
	});
	await db.insert(coreTable(db, workAttempts)).values([
		attempt("a-running", "running"),
		attempt("a-failed-1", "failed", {
			runtimeState: "failed",
			outcome: "failed",
			startedAt: "2026-10-10T10:10:00.000Z",
			finishedAt: "2026-10-10T10:20:00.000Z",
		}),
		attempt("a-failed-2", "failed", {
			runtimeState: "failed",
			outcome: "failed",
			attemptNumber: 2,
			startedAt: "2026-10-10T10:30:00.000Z",
			finishedAt: "2026-10-10T10:40:00.000Z",
			summary: "Tests failed",
		}),
		attempt("a-lapsed", "lapsed", { expiresAt: earlier }),
	]);
}

const step = (
	attemptId: string,
	workItemId: string,
	seq: number,
	orgId = "org",
) => ({
	id: `${attemptId}-${seq}`,
	orgId,
	workItemId,
	attemptId,
	seq,
	at: 1_000 + seq,
	kind: "message" as const,
	text: `step ${seq}`,
});

async function seedActivity({
	db,
	engine,
}: Awaited<ReturnType<typeof fixture>>) {
	await db
		.insert(coreTable(db, workAttemptSteps))
		.values([
			step("a-running", "running", 1),
			step("a-running", "running", 2),
			step("a-failed-1", "failed", 9),
		]);
	const message = (
		id: string,
		kind: "follow_up" | "stop",
		appliedAt: string | null,
	) => ({
		id,
		orgId: "org",
		workItemId: "running",
		attemptId: "a-running",
		kind,
		body: kind === "stop" ? "" : "please",
		senderType: "user" as const,
		senderId: "owner",
		createdAt: earlier,
		appliedAt,
	});
	await db
		.insert(coreTable(db, workAttemptMessages))
		.values([
			message("m-applied", "follow_up", earlier),
			message("m-waiting", "follow_up", null),
			message("m-stop", "stop", null),
		]);
	await engine.exec(`
		ALTER TABLE work_admissions DISABLE TRIGGER work_admission_insert_guard;
		ALTER TABLE work_admissions DISABLE TRIGGER work_admission_scope_insert_guard;
	`);
	const admission = {
		orgId: "org",
		workItemId: "waiting",
		workItemVersion: 1,
		admissionSpecRevision: "r1",
		...executor,
		expiresAt: later,
	};
	await db.insert(coreTable(db, workAdmissions)).values([
		{
			...admission,
			id: "adm-1",
			decision: "admitted",
			decidedAt: "2026-10-10T10:00:30.000Z",
			createdAt: "2026-10-10T10:00:30.000Z",
		},
		{
			...admission,
			id: "adm-2",
			decision: "rejected",
			rejectionCode: "evaluation_required",
			rejectionReason: "Lane retry budget exhausted",
			rejectionKey: "adm-2",
			decidedAt: earlier,
			createdAt: earlier,
		},
	]);

	const archive = new DatabaseSync(":memory:");
	onTestFinished(() => archive.close());
	archive.exec("PRAGMA foreign_keys=OFF");
	archive.exec(schemaDdl(workAttemptSteps));
	const binding = createD1Facade(archive);
	configureLogStore(db, { LOGS_DB_1: binding }, [], postgresClientView(db));
	await createDbQueryClient(binding)
		.insert(workAttemptSteps)
		.values([
			step("a-failed-2", "failed", 3),
			step("a-failed-2", "failed", 4, "elsewhere"),
			step("a-running", "running", 8),
		]);
}

describe("listAgentRuns", () => {
	it("lists scoped runs with their state and latest live or archived activity", async () => {
		const store = await fixture();
		const { db } = store;
		await seedAttempts(store);
		await seedActivity(store);
		const runs = await listAgentRuns(db, {
			orgId: "org",
			stewardTediId: "tedi-a",
			state: "all",
			at: now,
		});
		expect(runs.map((run) => [run.workItem.id, run.state])).toEqual([
			["lapsed", "waiting_for_runner"],
			["failed", "ended"],
			["running", "running"],
			["waiting", "waiting_for_runner"],
		]);
		const byId = new Map(runs.map((run) => [run.workItem.id, run]));
		expect(byId.get("running")).toMatchObject({
			lastStep: { seq: 2, text: "step 2" },
			pendingFollowUps: 1,
			stop: { senderType: "user", senderId: "owner" },
		});
		// The newest Attempt speaks for the run, not an earlier one.
		expect(byId.get("failed")).toMatchObject({
			attempt: { id: "a-failed-2", outcome: "failed", summary: "Tests failed" },
			attemptCount: 2,
			lastStep: { seq: 3, text: "step 3" },
		});
		expect(byId.get("waiting")).toMatchObject({
			attempt: null,
			refusedStart: {
				code: "evaluation_required",
				reason: "Lane retry budget exhausted",
			},
		});
	});

	it("filters live and ended runs and limits the organization-wide list", async () => {
		const store = await fixture();
		await seedAttempts(store);
		const ids = async (params: Parameters<typeof listAgentRuns>[1]) =>
			(await listAgentRuns(store.db, { ...params, at: now })).map(
				(run) => run.workItem.id,
			);
		expect(await ids({ orgId: "org", stewardTediId: "tedi-a" })).toEqual([
			"lapsed",
			"running",
			"waiting",
		]);
		expect(
			await ids({ orgId: "org", stewardTediId: "tedi-a", state: "ended" }),
		).toEqual(["failed"]);
		expect(
			await ids({ orgId: "org", stewardTediId: "tedi-b", state: "all" }),
		).toEqual(["other-tedi"]);
		expect(await ids({ orgId: "org", state: "all", limit: 2 })).toEqual([
			"other-tedi",
			"lapsed",
		]);
		expect(
			await ids({ orgId: "elsewhere", stewardTediId: "tedi-a", state: "all" }),
		).toEqual(["other-org"]);
	});
});

describe("supervision of agent runs", () => {
	it("finds active tedis with an accepted run they started, in any organization", async () => {
		const { db, engine } = await fixture();
		await engine.exec(
			`INSERT INTO tedis(id,organization_id,name,slug,status,runtime_overrides) VALUES
					('tedi-a','org','A','a','active','{"agentRunSupervision":{"enabled":false}}'),
					('tedi-b','org','B','b','paused',NULL),
					('tedi-c','idle','C','c','active',NULL);`,
		);
		const supervisors = () =>
			listAgentRunSupervisors(db, {
				since: "2026-09-10T12:00:00.000Z",
				limit: 10,
			});
		const candidates = await supervisors();
		expect(
			candidates.map((row) => ({
				...row,
				workItemIds: row.workItemIds.sort(),
			})),
		).toEqual([
			{
				workItemIds: ["failed", "lapsed", "running", "waiting"],
				orgId: "org",
				tediId: "tedi-a",
				slug: "a",
				runtimeOverrides: { agentRunSupervision: { enabled: false } },
			},
		]);
		const table = coreTable(db, workItems);
		await db
			.update(table)
			.set({ disposition: "completed" })
			.where(eq(table.orgId, "org"));
		expect(await supervisors()).toEqual([]);
	});

	it("counts a round once when two ticks record it", async () => {
		const { db } = await fixture();
		const state = { rounds: 1, lastRoundAt: now, seen: "running:a:2:0:-" };
		const record = (orgId: string, expectedRounds: number, seen: string) =>
			recordAgentRunSupervisionRound(db, {
				orgId,
				workItemId: "running",
				expectedRounds,
				state: { ...state, seen },
			});
		expect(await record("org", 0, state.seen)).toBe(true);
		expect(await record("org", 0, "stale tick")).toBe(false);
		expect(await record("elsewhere", 1, "foreign tick")).toBe(false);
		const run = (
			await listAgentRuns(db, { orgId: "org", state: "all", at: now })
		).find((row) => row.workItem.id === "running");
		expect(agentRunSupervisionState(run?.workItem.metadata)).toEqual(state);
		expect(run?.workItem.metadata?.source).toBe(AGENT_RUN_SOURCE);
	});
});
