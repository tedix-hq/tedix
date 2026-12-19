import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";
import { coreTable } from "../core-store/client";
import { createPGliteFacade } from "../test/pglite-facade";
import { workAdmissions } from "../schema/work-factory";
import { workInteractions } from "../schema/work-interactions";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../schema/external-agent-identity";
import { osWorkspaces } from "../schema/os-workspaces";
import { osGadgetExecutions } from "../schema/os-gadget-executions";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { projects } from "../schema/projects";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelConversationGrants } from "../schema/kernel-conversations";
import { tediObjectives } from "../schema/tedi-objectives";
import {
	readAttentionFactoryLinks,
	readAttentionSources,
	attentionProjectBriefs,
	attentionProjectExists,
	listUnattendedObjectives,
} from "./work-attention";

/** Seeds Attempt history directly instead of replaying each admission. */
function seededAttemptSqlite() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	return sqlite;
}

it("scopes Attention reads and project matches to the organization through the D1 facade", async () => {
	const sqlite = seededAttemptSqlite();
	const db = createDbQueryClient(createD1Facade(sqlite));
	await db.insert(projects).values({
		id: "project-example",
		orgId: "org-example",
		key: "DOCS",
		name: "Documentation",
		description: "Clear installation guides",
		status: "active",
		createdAt: "2026-10-17T10:00:00Z",
	});
	expect(await attentionProjectExists(db, "other-org", "project-example")).toBe(
		false,
	);
	expect(await attentionProjectBriefs(db, "other-org")).toEqual([]);
	expect(
		(await attentionProjectBriefs(db, "org-example"))[0]?.description,
	).toBe("Clear installation guides");
	const mine = await readAttentionSources(
		db,
		"org-example",
		"2026-10-16T00:00:00Z",
	);
	expect(mine.projects[0]).toMatchObject({
		name: "Documentation",
		active: 0,
		recent: 0,
	});
	const at = new Date().toISOString();
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "item-example",
		orgId: "org-example",
		title: "Improve guides",
		projectId: "project-example",
		disposition: "accepted",
		createdAt: at,
	});
	await db.insert(workAttempts).values({
		id: "attempt-example",
		orgId: "org-example",
		workItemId: "item-example",
		executorType: "external_agent",
		executorId: "agent-example",
		executorSessionId: "session-example",
		externalSessionKey: "codex:example",
		attemptNumber: 1,
		startedAt: at,
		heartbeatAt: at,
		expiresAt: new Date(Date.now() + 300_000).toISOString(),
	});
	await db.insert(kernelRuntimeRuns).values({
		id: "private-run",
		organizationId: "org-example",
		conversationId: "private-chat",
		createdAt: at,
		updatedAt: at,
	});
	await db.insert(kernelConversationGrants).values({
		id: "grant-example",
		organizationId: "org-example",
		conversationId: "private-chat",
		granteeDescopeUserId: "owner-example",
		access: "owner",
	});
	const owner = await readAttentionSources(
		db,
		"org-example",
		"2026-10-16T00:00:00Z",
		"owner-example",
	);
	expect(owner.projects[0]).toMatchObject({ active: 1, recent: 1 });
	expect(owner.backlog).toEqual([]);
	expect(owner.runs.map((row) => row.id)).toEqual(["private-run"]);
	expect(
		(
			await readAttentionSources(
				db,
				"org-example",
				"2026-10-16T00:00:00Z",
				"other-person",
			)
		).runs,
	).toEqual([]);
	expect(
		(await readAttentionSources(db, "other-org", "2026-10-16T00:00:00Z"))
			.projects,
	).toEqual([]);
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "old-red",
		orgId: "org-example",
		title: "Red Ship",
		createdAt: "2026-10-01T00:00:00Z",
		deadline: "2026-10-01T00:30:00Z",
		metadata: { repositoryObserver: 1, event: { kind: "ship_red" } },
	});
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "newer-backlog",
		orgId: "org-example",
		title: "Newer proposed work",
		createdAt: at,
	});
	expect(
		(await readAttentionSources(db, "org-example", "2026-10-16T00:00:00Z"))
			.backlog[0]?.id,
	).toBe("old-red");
});

it("returns the newest 100 waiting interactions and reports overflow", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org-example','person','provider-person','person@example.test','active')",
	);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const addWaiting = (id: string, createdAt: string) =>
		db.insert(workInteractions).values({
			id,
			createdAt,
			orgId: "org-example",
			projectId: "project-example",
			kind: "coordination",
			subject: "Decision",
			prompt: "Choose next step",
			creatorType: "system",
			creatorId: "tedix",
			targetType: "user",
			targetId: "person",
			metadata: { laneHandoff: {} },
		});
	const oldest = "2026-11-20T00:00:00.000Z";
	const readWaiting = () =>
		readAttentionSources(db, "org-example", oldest, undefined, "person");
	const tiedIds = Array.from(
		{ length: 99 },
		(_, index) => `ask-${String(index).padStart(2, "0")}`,
	);
	await addWaiting("oldest", oldest);
	for (const id of tiedIds.toReversed()) {
		await addWaiting(id, "2026-11-21T00:00:00.000Z");
	}

	const atLimit = await readWaiting();
	expect(atLimit.waiting.map((row) => row.id)).toEqual([...tiedIds, "oldest"]);
	expect(atLimit.truncated).toBe(false);

	await addWaiting("newest", "2026-11-22T00:00:00.000Z");
	const overLimit = await readWaiting();
	expect(overLimit.waiting.map((row) => row.id)).toEqual([
		"newest",
		...tiedIds,
	]);
	expect(overLimit.truncated).toBe(true);
});

it("seeks latest heartbeats per Work Item without scanning Attempt history", async () => {
	const sqlite = seededAttemptSqlite();
	let query = "";
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare: (statement) => {
				query = statement;
			},
		}),
	);
	const old = "2026-11-20T00:00:00.000Z";
	const since = "2026-11-22T00:00:00.000Z";
	for (const [id, orgId, priority, status] of [
		["empty", "org-example", 0, "active"],
		["no-attempt", "org-example", 1, "active"],
		["old", "org-example", 2, "active"],
		["boundary", "org-example", 3, "active"],
		["paused", "org-example", 4, "paused"],
		["foreign", "other-org", 0, "active"],
	] as const) {
		await db.insert(tediObjectives).values({
			id,
			orgId,
			priority,
			status,
			title: id,
			tediId: "tedi-example",
			accountableOwnerType: "tedi",
			accountableOwnerId: "tedi-example",
			createdAt: old,
		});
		if (id !== "empty")
			await db.insert(workItems).values({
				admissionSpecRevision: "test",
				id: `item-${id}`,
				orgId,
				objectiveId: id,
				title: id,
				createdAt: old,
			});
	}
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "second-old",
		orgId: "org-example",
		objectiveId: "old",
		title: "Second item",
		createdAt: old,
	});
	const insert = sqlite.prepare(`INSERT INTO work_attempts
		(id, org_id, work_item_id, executor_type, executor_id, attempt_number,
		started_at, heartbeat_at, runtime_state, outcome, finished_at)
		VALUES (?, ?, ?, 'tedi', 'tedi-example', ?, ?, ?, 'finished', 'succeeded', ?)`);
	for (let i = 1; i <= 1000; i++) {
		// The most recently started Attempt need not have the latest heartbeat.
		insert.run(
			`history-${i}`,
			"org-example",
			"item-old",
			i,
			i === 1 ? "2026-11-19T00:00:00.000Z" : old,
			i === 1 ? "2026-11-21T00:00:00.000Z" : old,
			since,
		);
	}
	insert.run("second", "org-example", "second-old", 1, old, old, since);
	insert.run("boundary", "org-example", "item-boundary", 1, old, since, since);
	// Even a foreign Work Item linked to this objective must not affect it.
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "foreign-link",
		orgId: "other-org",
		objectiveId: "old",
		title: "Foreign",
		createdAt: old,
	});
	insert.run("foreign", "other-org", "foreign-link", 1, old, since, since);
	expect(await listUnattendedObjectives(db, "org-example", since)).toEqual([
		{ id: "empty", title: "empty", lastAttentionAt: null },
		{ id: "no-attempt", title: "no-attempt", lastAttentionAt: null },
		{ id: "old", title: "old", lastAttentionAt: "2026-11-21T00:00:00.000Z" },
	]);
	const plan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all("org-example", "org-example", "org-example", "active", since, 100)
		.map((row) => String(row.detail))
		.join(" | ");
	expect(plan).toContain(
		"SEARCH a USING COVERING INDEX idx_work_attempt_org_item_heartbeat (org_id=? AND work_item_id=?)",
	);
	expect(plan).toContain("idx_work_items_org_objective");
	expect(plan).not.toMatch(/SCAN a\b|USE TEMP B-TREE FOR ORDER BY.*CORRELATED/);
});

it("reads project attention from one bounded grouped Attempt read", async () => {
	const sqlite = seededAttemptSqlite();
	const statements: string[] = [];
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare: (statement) => {
				statements.push(statement);
			},
		}),
	);
	await db.insert(projects).values({
		id: "project-example",
		orgId: "org-example",
		key: "DOCS",
		name: "Documentation",
		status: "active",
		createdAt: "2026-11-20T00:00:00Z",
	});
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "item-example",
		orgId: "org-example",
		title: "Improve guides",
		projectId: "project-example",
		createdAt: "2026-11-20T00:00:00Z",
	});
	const hour = 3_600_000;
	const at = (offset: number) => new Date(Date.now() + offset).toISOString();
	const since = at(-24 * hour);
	const liveHeartbeat = at(-hour);
	const later = new Date(Date.now() + 300_000).toISOString();
	const insert = sqlite.prepare(`INSERT INTO work_attempts
		(id, org_id, work_item_id, executor_type, executor_id, attempt_number,
		started_at, heartbeat_at, expires_at, runtime_state, outcome, finished_at)
		VALUES (?, ?, ?, 'tedi', 'tedi-example', ?, ?, ?, ?, ?, ?, ?)`);
	insert.run(
		"old",
		"org-example",
		"item-example",
		1,
		since,
		at(-30 * hour),
		since,
		"finished",
		"succeeded",
		since,
	);
	insert.run(
		"live",
		"org-example",
		"item-example",
		2,
		since,
		liveHeartbeat,
		later,
		"running",
		null,
		null,
	);
	// Another organization's Attempt on a same-named item must not count.
	insert.run(
		"foreign",
		"other-org",
		"item-example",
		1,
		since,
		at(-hour / 2),
		later,
		"running",
		null,
		null,
	);
	statements.length = 0;
	const { projects: rows } = await readAttentionSources(
		db,
		"org-example",
		since,
	);
	expect(rows[0]).toMatchObject({
		id: "project-example",
		lastAttentionAt: liveHeartbeat,
		active: 1,
		recent: 1,
	});
	const query = statements.find((s) => s.includes("sum(case when"));
	expect(query).toBeDefined();
	const params = Array.from(
		{ length: (query!.match(/\?/g) ?? []).length },
		() => "org-example",
	);
	const plan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...params)
		.map((row) => String(row.detail))
		.join(" | ");
	// One range seek over the week's Attempts, never every org Attempt.
	expect(plan).toContain("idx_work_attempt_org_started");
	expect(plan).not.toMatch(/SCAN work_attempts\b/);
});

it("keeps factory links tenant-scoped and private-workspace names owner-only", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbQueryClient(createD1Facade(sqlite));
	for (const [id, organizationId, visibility, ownerUserId] of [
		["shared", "org-example", "org", null],
		["private", "org-example", "private", "owner-sub"],
		["foreign", "other-org", "org", null],
	] as const) {
		await db.insert(osWorkspaces).values({
			id,
			organizationId,
			name: id,
			visibility,
			ownerUserId,
			createdByKind: "user",
			createdById: "owner-sub",
		});
		await db.insert(osGadgetExecutions).values({
			id: `execution-${id}`,
			organizationId,
			workspaceId: id,
			gadgetId: "app-example",
			runId: `run-${id}`,
			status: "running",
			grantedCapabilities: "[]",
			policyDecision: "{}",
			createdByKind: "user",
			createdById: "owner-sub",
			createdAt: "2026-10-17T11:00:00Z",
		});
	}
	const since = "2026-10-17T00:00:00Z";
	expect(
		(
			await readAttentionFactoryLinks(db, "org-example", "visitor-sub", since)
		).map((r) => r.factoryName),
	).toEqual(["shared"]);
	expect(
		(await readAttentionFactoryLinks(db, "org-example", "owner-sub", since))
			.map((r) => r.factoryName)
			.sort(),
	).toEqual(["private", "shared"]);
});

it("keeps Postgres Attention counts, waiting asks and private runs scoped on faithful DDL", async () => {
	const fixture = await createPGliteFacade();
	const { db, engine } = fixture;
	const at = new Date().toISOString();
	const since = new Date(Date.now() - 86_400_000).toISOString();
	try {
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await engine.exec(ddl);
		await engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','example'),('other','Other','other'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('tedi','org-example','Tedi','tedi')",
		);
		await db.insert(coreTable(db, tediObjectives)).values([
			{
				id: "objective",
				orgId: "org-example",
				tediId: "tedi",
				title: "Active",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi",
				createdAt: at,
			},
			{
				id: "empty",
				orgId: "org-example",
				tediId: "tedi",
				title: "Empty",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi",
				createdAt: at,
			},
		]);
		await db.insert(coreTable(db, projects)).values({
			id: "project",
			orgId: "org-example",
			key: "EX",
			name: "Example",
			createdAt: at,
			objectiveId: "objective",
			metadata: { factory: { slug: "example" } },
		});
		await db.insert(coreTable(db, workItems)).values([
			{
				id: "item",
				orgId: "org-example",
				projectId: "project",
				objectiveId: "objective",
				title: "Running",
				disposition: "accepted",
				admissionSpecRevision: "spec-item",
				createdAt: at,
			},
			{
				id: "red",
				orgId: "org-example",
				projectId: "project",
				title: "Red Ship",
				createdAt: at,
				deadline: since,
				metadata: {
					repositoryObserver: 1,
					report: { stillRed: true, diagnosis: "Provider outage" },
				},
			},
		]);
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		await db.insert(coreTable(db, externalAgentPrincipals)).values({
			id: "agent",
			organizationId: "org-example",
			key: "agent",
			displayName: "Agent",
			credentialBindingType: "owner_user",
			credentialBindingId: "owner",
			createdByType: "user",
			createdById: "owner",
		});
		await db.insert(coreTable(db, externalAgentSessions)).values({
			id: "session",
			organizationId: "org-example",
			principalId: "agent",
			externalSessionKey: "codex:attention",
			harness: "codex",
			harnessVersion: "1",
			modelProvider: "test",
			modelId: "test",
			modelVersion: "1",
			identitySource: "explicit",
			startedAt: at,
			lastSeenAt: at,
		});
		await db.insert(coreTable(db, workAdmissions)).values({
			id: "admission",
			orgId: "org-example",
			workItemId: "item",
			workItemVersion: 1,
			admissionSpecRevision: "spec-item",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "codex:attention",
			decision: "admitted",
			decidedAt: at,
			expiresAt,
			createdAt: at,
		});
		await db.insert(coreTable(db, workAttempts)).values({
			id: "attempt",
			admissionId: "admission",
			executorSessionId: "session",
			externalSessionKey: "codex:attention",
			orgId: "org-example",
			workItemId: "item",
			executorType: "external_agent",
			executorId: "agent",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
			expiresAt,
			metadata: { lane: 1 },
		});
		await db.insert(coreTable(db, kernelRuntimeRuns)).values({
			id: "private-run",
			organizationId: "org-example",
			conversationId: "private",
			createdAt: at,
			updatedAt: at,
		});
		await db.insert(coreTable(db, kernelConversationGrants)).values({
			id: "grant",
			organizationId: "org-example",
			conversationId: "private",
			granteeDescopeUserId: "owner",
			access: "owner",
		});
		await engine.exec(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org-example','person','provider-person','person@example.test','active')",
		);
		await db.insert(coreTable(db, workInteractions)).values({
			id: "ask",
			orgId: "org-example",
			workItemId: "red",
			kind: "coordination",
			subject: "Decision",
			prompt: "Choose next step",
			creatorType: "system",
			creatorId: "tedix",
			targetType: "user",
			targetId: "person",
			createdAt: at,
			metadata: { followThrough: { laneHandoff: {} } },
		});
		expect(await attentionProjectExists(db, "other", "project")).toBe(false);
		expect(
			JSON.parse(
				(await attentionProjectBriefs(db, "org-example"))[0]!.factory!,
			),
		).toEqual({ slug: "example" });
		const owner = await readAttentionSources(
			db,
			"org-example",
			since,
			"owner",
			"person",
		);
		expect(owner.projects).toMatchObject([{ active: 1, recent: 1 }]);
		expect(owner.attempts).toMatchObject([
			{ id: "attempt", registeredLane: true },
		]);
		expect(owner.backlog).toMatchObject([
			{ id: "red", observer: 1, diagnosis: "Provider outage" },
		]);
		expect(owner.waiting.map((row) => row.id)).toEqual(["ask"]);
		expect(owner.runs.map((row) => row.id)).toEqual(["private-run"]);
		const visitor = await readAttentionSources(
			db,
			"org-example",
			since,
			"visitor",
			"visitor",
		);
		expect(visitor.waiting).toEqual([]);
		expect(visitor.runs).toEqual([]);
		expect(
			(await readAttentionSources(db, "other", since, "owner", "person"))
				.projects,
		).toEqual([]);
		expect(await listUnattendedObjectives(db, "org-example", since)).toEqual([
			{ id: "empty", title: "Empty", lastAttentionAt: null },
		]);
		expect(
			await readAttentionFactoryLinks(db, "org-example", "owner", since),
		).toEqual([]);
	} finally {
		await fixture.close();
	}
}, 30000);
