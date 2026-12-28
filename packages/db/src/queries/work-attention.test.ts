import assert from "node:assert/strict";
import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import {
	readAttentionFactoryLinks,
	readAttentionSources,
	attentionProjectBriefs,
	attentionProjectExists,
	listUnattendedObjectives,
} from "./work-attention";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../schema-pg/tables/external-agents";
import {
	kernelConversationGrants,
	kernelRuntimeRuns,
} from "../schema-pg/tables/kernel";
import { osGadgetExecutions } from "../schema-pg/tables/os-apps";
import { tediObjectives } from "../schema-pg/tables/tedis";
import {
	projects,
	workAdmissions,
	workAttempts,
	workItems,
} from "../schema-pg/tables/work";
import { workInteractions } from "../schema-pg/tables/work-interactions";
import { osWorkspaces } from "../schema-pg/tables/workspaces";

it("filters snoozed asks before ranking and capping the waiting list", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','example');
		INSERT INTO users(id,email) VALUES ('person','person@example.test');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project-example','org-example','EX','Example','2026-11-20T00:00:00.000Z');
		INSERT INTO organization_members(id,organization_id,user_id,email,status)
			VALUES ('member','org-example','person','person@example.test','active');
	`);
	const addWaiting = (id: string, createdAt: string, snoozedUntil?: string) =>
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
			metadata: snoozedUntil
				? { laneHandoff: {}, followThrough: { snoozedUntil } }
				: { laneHandoff: {} },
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
	await addWaiting(
		"snoozed",
		"2026-11-22T00:00:00.000Z",
		"2099-01-01T00:00:00.000Z",
	);

	const atLimit = await readWaiting();
	expect(atLimit.waiting.map((row) => row.id)).toEqual([...tiedIds, "oldest"]);
	expect(atLimit.truncated).toBe(false);

	await addWaiting("newest", "2026-11-22T00:00:00.000Z", oldest);
	const overLimit = await readWaiting();
	expect(overLimit.waiting.map((row) => row.id)).toEqual([
		"newest",
		...tiedIds,
	]);
	expect(overLimit.truncated).toBe(true);
});

it("seeks latest heartbeats per Work Item without scanning Attempt history", async () => {
	let last = { query: "", params: [] as unknown[] };
	const { db, engine, close } = await createMigratedPostgres(
		(query, params) => {
			last = { query, params };
		},
	);
	onTestFinished(close);
	// Attempt history is seeded directly instead of replaying each admission.
	await engine.exec("SET session_replication_role = replica");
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
	const insertAttempt = (
		id: string,
		orgId: string,
		workItemId: string,
		attemptNumber: number,
		startedAt: string,
		heartbeatAt: string,
	) =>
		db.insert(workAttempts).values({
			id,
			orgId,
			workItemId,
			attemptNumber,
			startedAt,
			heartbeatAt,
			executorType: "tedi",
			executorId: "tedi-example",
			runtimeState: "finished",
			outcome: "succeeded",
			finishedAt: since,
		});
	// The most recently started Attempt need not have the latest heartbeat.
	const latestHeartbeat = "2026-11-21T00:00:00.000Z";
	await insertAttempt(
		"first",
		"org-example",
		"item-old",
		1,
		"2026-11-19T00:00:00.000Z",
		latestHeartbeat,
	);
	await insertAttempt("later", "org-example", "item-old", 2, old, old);
	await insertAttempt("second", "org-example", "second-old", 1, old, old);
	await insertAttempt(
		"boundary",
		"org-example",
		"item-boundary",
		1,
		old,
		since,
	);
	// Even a foreign Work Item linked to this objective must not affect it.
	await db.insert(workItems).values({
		admissionSpecRevision: "test",
		id: "foreign-link",
		orgId: "other-org",
		objectiveId: "old",
		title: "Foreign",
		createdAt: old,
	});
	await insertAttempt("foreign", "other-org", "foreign-link", 1, old, since);
	expect(await listUnattendedObjectives(db, "org-example", since)).toEqual([
		{ id: "empty", title: "empty", lastAttentionAt: null },
		{ id: "no-attempt", title: "no-attempt", lastAttentionAt: null },
		{ id: "old", title: "old", lastAttentionAt: latestHeartbeat },
	]);
	const heartbeatRead = last;
	// Enough finished history that reading it all would cost more than the seeks.
	await engine.exec(`
		INSERT INTO work_items (id,org_id,objective_id,title,admission_spec_revision,created_at)
		SELECT 'linked-' || n,'org-example','boundary','Linked','test','${old}'
		FROM generate_series(1,5000) AS n;
		INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,attempt_number,
			started_at,heartbeat_at,runtime_state,outcome,finished_at)
		SELECT 'history-' || n,'org-example','item-old','tedi','tedi-example',n + 2,
			'${old}','${old}','finished','succeeded','${since}'
		FROM generate_series(1,5000) AS n;
		ANALYZE work_attempts;
		ANALYZE work_items;
	`);
	const plan = (
		await engine.query(`EXPLAIN ${heartbeatRead.query}`, heartbeatRead.params)
	).rows
		.map((row) => row["QUERY PLAN"])
		.join("\n");
	expect(plan).toContain("idx_work_attempt_org_heartbeat");
	expect(plan).toContain("idx_work_attempt_org_item_heartbeat");
	expect(plan).not.toContain("Seq Scan on work_attempts");
});

it("bounds project activity to its own tenant and ranks red Ship work first", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	// Attempt history is seeded directly instead of replaying each admission.
	await engine.exec("SET session_replication_role = replica");
	const project = {
		key: "DOCS",
		name: "Documentation",
		createdAt: "2026-11-20T00:00:00Z",
	};
	await db.insert(projects).values([
		{ ...project, id: "project-example", orgId: "org-example" },
		{ ...project, id: "foreign-project", orgId: "other-org" },
	]);
	const hour = 3_600_000;
	const now = Date.now();
	const at = (offset: number) => new Date(now + offset).toISOString();
	const since = at(-24 * hour);
	const liveHeartbeat = at(-hour);
	const item = { orgId: "org-example", admissionSpecRevision: "test" };
	await db.insert(workItems).values([
		{
			...item,
			id: "item-example",
			title: "Improve guides",
			projectId: "project-example",
			disposition: "accepted",
			createdAt: at(-36 * hour),
		},
		{ ...item, id: "newer", title: "Newer proposed work", createdAt: at(0) },
		{
			...item,
			id: "old-red",
			title: "Red Ship",
			createdAt: project.createdAt,
			deadline: "2026-11-20T00:30:00Z",
			metadata: { repositoryObserver: 1, event: { kind: "ship_red" } },
		},
	]);
	const attempt = {
		workItemId: "item-example",
		executorType: "tedi",
		executorId: "tedi-example",
		startedAt: at(-36 * hour),
	} as const;
	await db.insert(workAttempts).values([
		{
			...attempt,
			id: "old",
			orgId: "org-example",
			attemptNumber: 1,
			heartbeatAt: at(-30 * hour),
			expiresAt: since,
			runtimeState: "finished",
			outcome: "succeeded",
			finishedAt: since,
		},
		{
			...attempt,
			id: "live",
			orgId: "org-example",
			attemptNumber: 2,
			heartbeatAt: liveHeartbeat,
			expiresAt: at(hour),
		},
		{
			...attempt,
			id: "foreign",
			orgId: "other-org",
			attemptNumber: 1,
			heartbeatAt: at(-hour / 2),
			expiresAt: at(hour),
		},
	]);
	expect(await attentionProjectExists(db, "other-org", "project-example")).toBe(
		false,
	);
	expect(await attentionProjectBriefs(db, "other-org")).toMatchObject([
		{ id: "foreign-project" },
	]);
	const { projects: rows, backlog } = await readAttentionSources(
		db,
		"org-example",
		since,
	);
	expect(rows).toMatchObject([
		{
			id: "project-example",
			lastAttentionAt: liveHeartbeat,
			active: 1,
			recent: 1,
		},
	]);
	expect(backlog.map((row) => row.id)).toEqual(["old-red", "newer"]);
});

it("keeps factory links tenant-scoped and private-workspace names owner-only", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','example'),('other-org','Other','other')",
	);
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

it("reads Postgres Attention JSON and hides private runs and asks from other viewers", async () => {
	const fixture = await createMigratedPostgres();
	const { db, engine } = fixture;
	const at = new Date().toISOString();
	const since = new Date(Date.now() - 86_400_000).toISOString();
	try {
		await engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','example'),('other-org','Other','other'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('tedi','org-example','Tedi','tedi'),('foreign-tedi','other-org','Foreign','foreign')",
		);
		await db.insert(tediObjectives).values([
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
		await db.insert(projects).values({
			id: "project",
			orgId: "org-example",
			key: "EX",
			name: "Example",
			createdAt: at,
			objectiveId: "objective",
			metadata: { factory: { slug: "example" } },
		});
		await db.insert(workItems).values([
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
				admissionSpecRevision: "spec-red",
				createdAt: at,
				deadline: since,
				metadata: {
					repositoryObserver: true,
					report: { stillRed: true, diagnosis: "Provider outage" },
				},
			},
			{
				id: "ordinary",
				orgId: "org-example",
				title: "Ordinary",
				admissionSpecRevision: "spec-ordinary",
				createdAt: new Date(Date.parse(at) + 1000).toISOString(),
				deadline: since,
				metadata: { repositoryObserver: false },
			},
		]);
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		await db.insert(externalAgentPrincipals).values({
			id: "agent",
			organizationId: "org-example",
			key: "agent",
			displayName: "Agent",
			credentialBindingType: "owner_user",
			credentialBindingId: "owner",
			createdByType: "user",
			createdById: "owner",
		});
		await db.insert(externalAgentSessions).values({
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
		const executor = {
			orgId: "org-example",
			workItemId: "item",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "codex:attention",
			expiresAt,
		} as const;
		await db.insert(workAdmissions).values({
			...executor,
			id: "admission",
			workItemVersion: 1,
			admissionSpecRevision: "spec-item",
			decision: "admitted",
			decidedAt: at,
			createdAt: at,
		});
		await db.insert(workAttempts).values({
			...executor,
			id: "attempt",
			admissionId: "admission",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
			metadata: { lane: 1 },
		});
		// A foreign tenant's own project with a newer heartbeat must stay its own.
		const foreignHeartbeat = new Date(Date.parse(at) + 60_000).toISOString();
		await db.insert(projects).values({
			id: "foreign-project",
			orgId: "other-org",
			key: "EX",
			name: "Foreign",
			createdAt: at,
		});
		await db.insert(workItems).values({
			id: "foreign-item",
			orgId: "other-org",
			projectId: "foreign-project",
			title: "Foreign running",
			disposition: "accepted",
			admissionSpecRevision: "spec-foreign",
			createdAt: at,
		});
		const foreignExecutor = {
			orgId: "other-org",
			workItemId: "foreign-item",
			executorType: "tedi",
			executorId: "foreign-tedi",
			expiresAt,
		} as const;
		await db.insert(workAdmissions).values({
			...foreignExecutor,
			id: "foreign-admission",
			workItemVersion: 1,
			admissionSpecRevision: "spec-foreign",
			decision: "admitted",
			decidedAt: at,
			createdAt: at,
		});
		await db.insert(workAttempts).values({
			...foreignExecutor,
			id: "foreign-attempt",
			admissionId: "foreign-admission",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: foreignHeartbeat,
		});
		await db.insert(kernelRuntimeRuns).values({
			id: "private-run",
			organizationId: "org-example",
			conversationId: "private",
			createdAt: at,
			updatedAt: at,
		});
		await db.insert(kernelConversationGrants).values({
			id: "grant",
			organizationId: "org-example",
			conversationId: "private",
			granteeDescopeUserId: "owner",
			access: "owner",
		});
		await engine.exec(
			"INSERT INTO users(id,email) VALUES ('person','person@example.test'); INSERT INTO organization_members(id,organization_id,user_id,email,status) VALUES ('member','org-example','person','person@example.test','active')",
		);
		await db.insert(workInteractions).values({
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
		const briefs = await attentionProjectBriefs(db, "org-example");
		expect(briefs.map((row) => row.id)).toEqual(["project"]);
		expect(JSON.parse(briefs[0]!.factory!)).toEqual({ slug: "example" });
		expect(await attentionProjectExists(db, "other-org", "project")).toBe(
			false,
		);
		expect(
			(await attentionProjectBriefs(db, "other-org")).map((row) => row.id),
		).toEqual(["foreign-project"]);
		const owner = await readAttentionSources(
			db,
			"org-example",
			since,
			"owner",
			"person",
		);
		expect(owner.projects).toMatchObject([
			{ id: "project", lastAttentionAt: at, active: 1, recent: 1 },
		]);
		expect(owner.attempts).toMatchObject([
			{ id: "attempt", registeredLane: true },
		]);
		expect(owner.backlog).toMatchObject([
			{ id: "red", observer: 1, diagnosis: "Provider outage" },
			{ id: "ordinary", observer: 0 },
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
		const foreign = await readAttentionSources(db, "other-org", since);
		expect(foreign.projects).toMatchObject([
			{ id: "foreign-project", lastAttentionAt: foreignHeartbeat, active: 1 },
		]);
		expect(foreign.attempts.map((row) => row.id)).toEqual(["foreign-attempt"]);
		expect(await listUnattendedObjectives(db, "org-example", since)).toEqual([
			{ id: "empty", title: "Empty", lastAttentionAt: null },
		]);
	} finally {
		await fixture.close();
	}
}, 30000);
