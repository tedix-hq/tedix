import { coreTable } from "../core-store/client";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { projects } from "../schema/projects";
import { organizations } from "../schema/organizations";
import { getOrganizationSessionProjectBindings } from "./organizations/policy";
import { tediCallCosts } from "../schema/tedi-usage";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	listTediLaneSources,
	listWorkAgentSessions,
	listWorkProjectContributorSources,
	reportWorkAgentSessionStatus,
	WORK_AGENT_SESSION_LIST_LIMIT,
} from "./work-agent-sessions";

const ORG = "org-example";
const OTHER_ORG = "org-other";
const USER = "user-ada";
const OTHER_USER = "user-grace";
const T0 = "2026-10-06T10:00:00.000Z";
const T1 = "2026-10-06T10:05:00.000Z";
const T2 = "2026-10-06T10:10:00.000Z";

it("lists tedi lane costs only for the organization's selected runs", async () => {
	const { db, engine } = await postgresFixture();
	await engine.exec(`
		INSERT INTO tedis (id,organization_id,name,slug)
		VALUES ('tedi-example','${ORG}','Worker','worker'), ('other-tedi','${OTHER_ORG}','Other','other');
		INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at)
		VALUES ('work','${ORG}','Example','accepted','test','${T0}');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('admission','${ORG}','work',1,'test','tedi','tedi-example','admitted','${T1}','${T2}','${T1}');
		INSERT INTO work_attempts
			(id,admission_id,org_id,work_item_id,attempt_number,executor_type,executor_id,run_id,runtime_state,started_at,heartbeat_at,expires_at)
		VALUES ('attempt','admission','${ORG}','work',1,'tedi','tedi-example','run','running','${T1}','${T1}','${T2}');
	`);
	await db.insert(coreTable(db, tediCallCosts)).values(
		[
			{ id: "selected", orgId: ORG, runId: "run" },
			{ id: "unrelated", orgId: ORG, runId: "another-run" },
			{ id: "foreign", orgId: OTHER_ORG, runId: "run" },
		].map((cost) => ({
			...cost,
			tediId: cost.orgId === ORG ? "tedi-example" : "other-tedi",
			gatewayLogId: cost.id,
			gatewayId: "gateway",
			model: "model",
			snapshotAt: T1,
		})),
	);
	const { costs } = await listTediLaneSources(db, ORG, T0);
	expect(costs.map((cost) => cost.id)).toEqual(["selected"]);
});

it("validates a full prefix configuration inside the organization and below D1's parameter ceiling", async () => {
	const db = createDbQueryClient(
		createD1Facade(createMigratedSqlite({ foreignKeys: false })),
	);
	const bindings = Array.from({ length: 100 }, (_, i) => ({
		prefix: `TOPIC ${i}`,
		projectId: `project-${i}`,
	}));
	await db.insert(organizations).values({
		id: ORG,
		name: "Example",
		slug: "example",
		metadata: { sessionProjectBindings: bindings },
	});
	for (const [i, binding] of bindings.entries())
		await db.insert(projects).values({
			id: binding.projectId,
			orgId: i === 99 ? OTHER_ORG : ORG,
			name: binding.prefix,
			key: binding.prefix,
			createdAt: T0,
		});
	const result = await getOrganizationSessionProjectBindings(db, ORG);
	expect(result).toHaveLength(99);
	expect(result.some((binding) => binding.projectId === "project-99")).toBe(
		false,
	);
	expect(
		await getOrganizationSessionProjectBindings(db, "missing-org"),
	).toEqual([]);
});

async function postgresFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id,name,slug) VALUES ($1,'Primary','primary'), ($2,'Other','other')",
		[ORG, OTHER_ORG],
	);
	await engine.query(
		"INSERT INTO users (id,email) VALUES ($1,'primary@example.test'), ($2,'other@example.test')",
		[USER, OTHER_USER],
	);
	return { db, engine };
}

function report(
	db: ReturnType<typeof createDbQueryClient>,
	overrides: Partial<Parameters<typeof reportWorkAgentSessionStatus>[1]> = {},
) {
	return reportWorkAgentSessionStatus(db, {
		organizationId: ORG,
		userId: USER,
		harness: "claude-code",
		sessionKey: "session-1",
		state: "working",
		summary: "Editing the router",
		label: "tedix main",
		now: T0,
		...overrides,
	});
}

describe("reportWorkAgentSessionStatus", () => {
	it("retires only the same owner's previous host key and keeps the canonical lane once", async () => {
		const { db } = await postgresFixture();
		await report(db, { sessionKey: "host" });
		await report(db, { sessionKey: "host", userId: OTHER_USER });
		await report(db, { sessionKey: "host", organizationId: OTHER_ORG });
		await report(db, { sessionKey: "host", harness: "codex" });
		await report(db, {
			sessionKey: "claude-code:claim",
			replacesSessionKey: "host",
			now: T1,
		});
		const rows = await listWorkAgentSessions(db, {
			organizationId: ORG,
			userId: USER,
			includeEnded: false,
			now: T1,
		});
		expect(rows.map((r) => r.sessionKey).sort()).toEqual([
			"claude-code:claim",
			"host",
		]);
		expect(rows.find((r) => r.sessionKey === "host")?.harness).toBe("codex");
		for (const scope of [
			{ userId: OTHER_USER, organizationId: ORG },
			{ userId: USER, organizationId: OTHER_ORG },
		]) {
			const peers = await listWorkAgentSessions(db, {
				...scope,
				includeEnded: false,
				now: T1,
			});
			expect(peers[0]?.state).toBe("working");
		}
	});
	it("creates a session and reports it as changed", async () => {
		const { db } = await postgresFixture();
		const { row, changed } = await report(db);
		expect(changed).toBe(true);
		expect(row).toMatchObject({
			organizationId: ORG,
			userId: USER,
			state: "working",
			stateSince: T0,
			lastEventAt: T0,
			label: "tedix main",
		});
	});

	it("keeps state_since while the state is unchanged and moves it on change", async () => {
		const { db } = await postgresFixture();
		const first = await report(db);
		const same = await report(db, { now: T1, summary: "Still editing" });
		expect(same.changed).toBe(false);
		expect(same.row.id).toBe(first.row.id);
		expect(same.row).toMatchObject({
			stateSince: T0,
			lastEventAt: T1,
			summary: "Still editing",
		});

		const next = await report(db, { now: T2, state: "needs_you" });
		expect(next.changed).toBe(true);
		expect(next.row).toMatchObject({
			state: "needs_you",
			stateSince: T2,
			lastEventAt: T2,
		});
	});

	it("keeps the stored label when a report omits it", async () => {
		const { db } = await postgresFixture();
		await report(db);
		const { row } = await report(db, { now: T1, label: "" });
		expect(row.label).toBe("tedix main");
	});

	it("keys sessions by organization, user, harness and session key", async () => {
		const { db } = await postgresFixture();
		await report(db);
		for (const overrides of [
			{ organizationId: OTHER_ORG },
			{ userId: OTHER_USER },
			{ harness: "codex" as const },
			{ sessionKey: "session-2" },
		]) {
			expect((await report(db, overrides)).changed).toBe(true);
		}
	});
});

describe("listWorkAgentSessions", () => {
	it("returns only the caller's sessions, newest first", async () => {
		const { db } = await postgresFixture();
		await report(db, { sessionKey: "a", now: T0 });
		await report(db, { sessionKey: "b", now: T1 });
		await report(db, { sessionKey: "c", now: T2, userId: OTHER_USER });
		await report(db, { sessionKey: "d", now: T2, organizationId: OTHER_ORG });
		const rows = await listWorkAgentSessions(db, {
			organizationId: ORG,
			userId: USER,
			includeEnded: false,
			now: T2,
		});
		expect(rows.map((row) => row.sessionKey)).toEqual(["b", "a"]);
	});

	it("excludes ended sessions unless asked, and always after 24 hours", async () => {
		const { db } = await postgresFixture();
		await report(db, { sessionKey: "live", now: T0 });
		await report(db, { sessionKey: "recent", state: "ended", now: T1 });
		await report(db, {
			sessionKey: "old",
			state: "ended",
			now: "2026-10-05T09:00:00.000Z",
		});
		const params = { organizationId: ORG, userId: USER, now: T2 };
		expect(
			(await listWorkAgentSessions(db, { ...params, includeEnded: false })).map(
				(row) => row.sessionKey,
			),
		).toEqual(["live"]);
		expect(
			(await listWorkAgentSessions(db, { ...params, includeEnded: true })).map(
				(row) => row.sessionKey,
			),
		).toEqual(["recent", "live"]);
	});

	it("bounds the result", async () => {
		const { db } = await postgresFixture();
		for (let i = 0; i < WORK_AGENT_SESSION_LIST_LIMIT + 5; i++) {
			await report(db, {
				sessionKey: `s-${i}`,
				now: new Date(Date.parse(T0) + i * 1000).toISOString(),
			});
		}
		const rows = await listWorkAgentSessions(db, {
			organizationId: ORG,
			userId: USER,
			includeEnded: false,
			now: T2,
		});
		expect(rows).toHaveLength(WORK_AGENT_SESSION_LIST_LIMIT);
	});
});

describe("project contributors", () => {
	const PROJECT = "11111111-1111-4111-8111-111111111111";
	const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";
	const ITEM = "33333333-3333-4333-8333-333333333333";
	const OTHER_ITEM = "44444444-4444-4444-8444-444444444444";
	const SECOND_ITEM = "55555555-5555-4555-8555-555555555555";

	async function seed(db: ReturnType<typeof createDbQueryClient>) {
		await db.insert(coreTable(db, projects)).values([
			{ id: PROJECT, orgId: ORG, key: "ALPHA", name: "Alpha", createdAt: T0 },
			{
				id: OTHER_PROJECT,
				orgId: OTHER_ORG,
				key: "BETA",
				name: "Beta",
				createdAt: T0,
			},
		]);
		await db.insert(coreTable(db, workItems)).values([
			{
				id: ITEM,
				orgId: ORG,
				title: "Ship alpha",
				admissionSpecRevision: "test",
				projectId: PROJECT,
				createdAt: T0,
			},
			{
				id: SECOND_ITEM,
				orgId: ORG,
				title: "Review alpha",
				admissionSpecRevision: "test",
				projectId: PROJECT,
				createdAt: T0,
			},
			{
				id: OTHER_ITEM,
				orgId: OTHER_ORG,
				title: "Elsewhere",
				admissionSpecRevision: "test",
				createdAt: T0,
			},
		] as never);
	}

	it("binds a session only to its own organization's project and item", async () => {
		const { db } = await postgresFixture();
		await seed(db);
		const bound = await report(db, { projectId: PROJECT, workItemId: ITEM });
		expect(bound.row).toMatchObject({ projectId: PROJECT, workItemId: ITEM });

		const foreign = await report(db, {
			sessionKey: "session-2",
			projectId: OTHER_PROJECT,
			workItemId: OTHER_ITEM,
		});
		expect(foreign.row).toMatchObject({ projectId: null, workItemId: null });
		const listed = await listWorkAgentSessions(db, {
			organizationId: ORG,
			userId: USER,
			includeEnded: false,
			now: T1,
		});
		expect(listed.find((row) => row.id === bound.row.id)?.workItemTitle).toBe(
			"Ship alpha",
		);
		expect(
			listed.find((row) => row.id === foreign.row.id)?.workItemTitle,
		).toBeNull();

		const unbound = await report(db, { now: T1, state: "done" });
		expect(unbound.row).toMatchObject({ projectId: PROJECT, workItemId: ITEM });
	});

	it("lists bound reports, Attempt sessions and their reports, including ended ones", async () => {
		const { db, engine } = await postgresFixture();
		await seed(db);
		await report(db, { projectId: PROJECT, state: "ended", now: T0 });
		await report(db, {
			userId: OTHER_USER,
			harness: "codex",
			sessionKey: "thread-9",
			label: "Reviewer",
		});
		await report(db, { sessionKey: "unrelated" });
		await engine.exec(`
			UPDATE work_items SET disposition='accepted' WHERE id IN ('${ITEM}','${SECOND_ITEM}');
			INSERT INTO external_agent_principals
				(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('principal-1','${ORG}','principal','Executor','api_key','fixture-key','system','fixture');
			INSERT INTO external_agent_sessions
				(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
			VALUES
				('session-row-1','${ORG}','principal-1','codex:thread-9','codex','1','fixture','fixture','1','verified','${T0}','${T0}'),
				('session-row-2','${ORG}','principal-1','claude-code:only-attempts','claude-code','1','fixture','fixture','1','verified','${T0}','${T0}');
			INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			VALUES
				('admission-1','${ORG}','${ITEM}',1,'test','external_agent','principal-1','session-row-1','codex:thread-9','admitted','${T0}','${T2}','${T0}'),
				('admission-2','${ORG}','${SECOND_ITEM}',1,'test','external_agent','principal-1','session-row-2','claude-code:only-attempts','admitted','${T0}','${T2}','${T0}');
		`);
		await db.insert(coreTable(db, workAttempts)).values([
			{
				id: "attempt-1",
				admissionId: "admission-1",
				expiresAt: T2,
				workItemId: ITEM,
				orgId: ORG,
				executorType: "external_agent",
				executorId: "principal-1",
				executorSessionId: "session-row-1",
				externalSessionKey: "codex:thread-9",
				attemptNumber: 1,
				startedAt: T0,
				heartbeatAt: T2,
				runtimeState: "expired",
				outcome: "expired",
				finishedAt: T2,
			},
			{
				id: "attempt-2",
				admissionId: "admission-2",
				expiresAt: T2,
				workItemId: SECOND_ITEM,
				orgId: ORG,
				executorType: "external_agent",
				executorId: "principal-1",
				executorSessionId: "session-row-2",
				externalSessionKey: "claude-code:only-attempts",
				attemptNumber: 1,
				startedAt: T0,
				heartbeatAt: T1,
				runtimeState: "finished",
				outcome: "succeeded",
				finishedAt: T1,
			},
		]);

		const { reports, attempts } = await listWorkProjectContributorSources(db, {
			organizationId: ORG,
			projectId: PROJECT,
		});
		expect(reports.map((row) => row.sessionKey).sort()).toEqual([
			"session-1",
			"thread-9",
		]);
		expect(attempts.map((row) => row.externalSessionKey)).toEqual([
			"codex:thread-9",
			"claude-code:only-attempts",
		]);
		expect(attempts[0]).toMatchObject({ workItemTitle: "Ship alpha" });
		expect(reports.every((row) => row.summary === "")).toBe(true);
		const own = await listWorkAgentSessions(db, {
			organizationId: ORG,
			userId: OTHER_USER,
			includeEnded: false,
			now: T2,
		});
		expect(own[0]?.summary).toBe("Editing the router");

		const foreign = await listWorkProjectContributorSources(db, {
			organizationId: OTHER_ORG,
			projectId: PROJECT,
		});
		expect(foreign).toEqual({ reports: [], attempts: [] });
	});
});

it("a late observation cannot reopen a completed lane or discard its usage", async () => {
	const { db } = await postgresFixture();
	const telemetry = {
		executor: "codex",
		model: "fictional-model",
		provider: "fictional",
		reasoningEffort: null,
		brief: "Fix example",
		startedAt: T0,
		heartbeatAt: T2,
		finishedAt: T2,
		outcome: "succeeded",
		finalMessage: "Done",
		tools: { Read: 1 },
		usage: { input: 10, cached: 0, output: 2, reasoning: 0 },
		shas: [],
		workItems: [],
		corrections: [],
		source: "wrapper",
		estimatedCostUsd: null,
		rateVersionId: null,
		lesson: null,
		lessonStatus: "unavailable",
	} as const;
	await report(db, {
		state: "done",
		telemetry: { ...telemetry, shas: [], workItems: [], corrections: [] },
		now: T2,
	});
	const late = await report(db, {
		state: "working",
		telemetry: {
			...telemetry,
			heartbeatAt: T1,
			finishedAt: null,
			outcome: null,
			shas: [],
			workItems: [],
			corrections: [],
		},
		now: T2,
	});
	expect(late.row.state).toBe("done");
	expect(late.row.telemetry?.finishedAt).toBe(T2);
	expect(late.changed).toBe(false);
	const hook = await report(db, { state: "needs_you", now: T2 });
	expect(hook.row.telemetry?.usage).toEqual(telemetry.usage);
});
