import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import { tediCallCosts } from "../schema-pg/tables/tedis";
import {
	projects,
	workAgentSessions,
	workAttempts,
	workItems,
} from "../schema-pg/tables/work";
import { getOrganizationSessionProjectBindings } from "./organizations/policy";
import type { LaneTelemetry } from "../schema/work-agent-sessions";
import { createMigratedPostgres } from "../test/test-postgres";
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
	await db.insert(tediCallCosts).values(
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

it("validates a full prefix configuration and excludes projects in other organizations", async () => {
	const { db } = await postgresFixture();
	const bindings = Array.from({ length: 100 }, (_, i) => ({
		prefix: `TOPIC ${i}`,
		projectId: `project-${i}`,
	}));
	await db
		.update(organizations)
		.set({ metadata: { sessionProjectBindings: bindings } })
		.where(eq(organizations.id, ORG));
	await db.insert(projects).values(
		bindings.map((binding, i) => ({
			id: binding.projectId,
			orgId: i === bindings.length - 1 ? OTHER_ORG : ORG,
			name: binding.prefix,
			key: binding.prefix,
			createdAt: T0,
		})),
	);
	expect(await getOrganizationSessionProjectBindings(db, ORG)).toEqual(
		bindings.slice(0, -1),
	);
	expect(
		await getOrganizationSessionProjectBindings(db, "missing-org"),
	).toEqual([]);
});

async function postgresFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug)
		VALUES ('${ORG}','Primary','primary'), ('${OTHER_ORG}','Other','other');
		INSERT INTO users (id,email)
		VALUES ('${USER}','primary@example.test'), ('${OTHER_USER}','other@example.test');
	`);
	return { db, engine };
}

function report(
	db: DbQueryClient,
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
	it("replaces the host session without retiring another user's, organization's, or harness's session", async () => {
		const { db } = await postgresFixture();
		for (const scope of [
			{},
			{ userId: OTHER_USER },
			{ organizationId: OTHER_ORG },
			{ harness: "codex" },
		] as const) {
			expect((await report(db, { ...scope, sessionKey: "host" })).changed).toBe(
				true,
			);
		}
		const claim = await report(db, {
			sessionKey: "claude-code:claim",
			replacesSessionKey: "host",
			now: T1,
		});
		expect(claim.changed).toBe(true);
		const rows = await listWorkAgentSessions(db, {
			organizationId: ORG,
			userId: USER,
			includeEnded: false,
			now: T1,
		});
		expect(rows).toMatchObject([
			{ sessionKey: "claude-code:claim", harness: "claude-code" },
			{ sessionKey: "host", harness: "codex" },
		]);
		for (const scope of [
			{ userId: OTHER_USER, organizationId: ORG },
			{ userId: USER, organizationId: OTHER_ORG },
		]) {
			const peers = await listWorkAgentSessions(db, {
				...scope,
				includeEnded: false,
				now: T1,
			});
			expect(peers).toMatchObject([{ sessionKey: "host", state: "working" }]);
		}
	});

	it("preserves the label on refresh and moves the state clock only on transition", async () => {
		const { db } = await postgresFixture();
		const first = await report(db);
		const same = await report(db, {
			now: T1,
			summary: "Still editing",
			label: "",
		});
		expect(same.changed).toBe(false);
		expect(same.row).toMatchObject({
			id: first.row.id,
			stateSince: T0,
			lastEventAt: T1,
			summary: "Still editing",
			label: "tedix main",
		});

		const next = await report(db, { now: T2, state: "needs_you" });
		expect(next.changed).toBe(true);
		expect(next.row).toMatchObject({
			state: "needs_you",
			stateSince: T2,
		});
	});
});

describe("listWorkAgentSessions", () => {
	it("lists the caller's newest sessions first, with recently ended sessions only on request", async () => {
		const { db } = await postgresFixture();
		await report(db, { sessionKey: "a", now: T0 });
		await report(db, { sessionKey: "b", now: T1 });
		await report(db, { sessionKey: "c", now: T2, userId: OTHER_USER });
		await report(db, { sessionKey: "d", now: T2, organizationId: OTHER_ORG });
		await report(db, { sessionKey: "recent", state: "ended", now: T2 });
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
		).toEqual(["b", "a"]);
		expect(
			(await listWorkAgentSessions(db, { ...params, includeEnded: true })).map(
				(row) => row.sessionKey,
			),
		).toEqual(["recent", "b", "a"]);
	});

	it("bounds the result without letting lanes crowd out a person's own sessions", async () => {
		const { db } = await postgresFixture();
		const sessions = Array.from(
			{ length: WORK_AGENT_SESSION_LIST_LIMIT + 1 },
			(_, i): typeof workAgentSessions.$inferInsert => ({
				id: `row-${i}`,
				organizationId: ORG,
				userId: USER,
				harness: "claude-code",
				sessionKey: `s-${i}`,
				state: "working",
				stateSince: T0,
				lastEventAt: T0,
				createdAt: T0,
				updatedAt: T0,
			}),
		);
		await db.insert(workAgentSessions).values(sessions);
		const own = { sessionKey: "own", now: "2026-10-01T10:00:00.000Z" };
		await report(db, { ...own, machineName: "Ada's MacBook" });
		// A later report without the computer, from an older CLI, keeps it.
		await report(db, own);
		const params = {
			organizationId: ORG,
			userId: USER,
			includeEnded: false,
			now: T2,
		};
		const rows = await listWorkAgentSessions(db, params);
		expect(rows).toHaveLength(WORK_AGENT_SESSION_LIST_LIMIT);
		expect(rows.some((row) => row.sessionKey === "own")).toBe(false);
		expect(
			await listWorkAgentSessions(db, { ...params, discovered: true }),
		).toMatchObject([{ sessionKey: "own", machineName: "Ada's MacBook" }]);
	});
});

describe("project contributors", () => {
	const PROJECT = "11111111-1111-4111-8111-111111111111";
	const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";
	const ITEM = "33333333-3333-4333-8333-333333333333";
	const OTHER_ITEM = "44444444-4444-4444-8444-444444444444";
	const SECOND_ITEM = "55555555-5555-4555-8555-555555555555";

	async function seed(db: DbQueryClient) {
		const workDefaults = { admissionSpecRevision: "test", createdAt: T0 };
		const projectWork = {
			...workDefaults,
			orgId: ORG,
			projectId: PROJECT,
			disposition: "accepted",
		} as const;
		await db.insert(projects).values([
			{ id: PROJECT, orgId: ORG, key: "ALPHA", name: "Alpha", createdAt: T0 },
			{
				id: OTHER_PROJECT,
				orgId: OTHER_ORG,
				key: "BETA",
				name: "Beta",
				createdAt: T0,
			},
		]);
		await db.insert(workItems).values([
			{
				...projectWork,
				id: ITEM,
				title: "Ship alpha",
			},
			{
				...projectWork,
				id: SECOND_ITEM,
				title: "Review alpha",
			},
			{
				...workDefaults,
				id: OTHER_ITEM,
				orgId: OTHER_ORG,
				title: "Elsewhere",
			},
		]);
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
		await report(db, { projectId: PROJECT, state: "ended" });
		await report(db, {
			userId: OTHER_USER,
			harness: "codex",
			sessionKey: "thread-9",
			label: "Reviewer",
		});
		await report(db, { sessionKey: "unrelated" });
		await engine.exec(`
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
		const attemptDefaults = {
			orgId: ORG,
			executorType: "external_agent",
			executorId: "principal-1",
			attemptNumber: 1,
			startedAt: T0,
			expiresAt: T2,
		} as const;
		await db.insert(workAttempts).values([
			{
				...attemptDefaults,
				id: "attempt-1",
				admissionId: "admission-1",
				workItemId: ITEM,
				executorSessionId: "session-row-1",
				externalSessionKey: "codex:thread-9",
				heartbeatAt: T2,
				runtimeState: "expired",
				outcome: "expired",
				finishedAt: T2,
			},
			{
				...attemptDefaults,
				id: "attempt-2",
				admissionId: "admission-2",
				workItemId: SECOND_ITEM,
				executorSessionId: "session-row-2",
				externalSessionKey: "claude-code:only-attempts",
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
		expect(
			reports.toSorted((a, b) => a.sessionKey.localeCompare(b.sessionKey)),
		).toMatchObject([
			{ sessionKey: "session-1", summary: "" },
			{ sessionKey: "thread-9", summary: "" },
		]);
		expect(attempts).toMatchObject([
			{ externalSessionKey: "codex:thread-9", workItemTitle: "Ship alpha" },
			{ externalSessionKey: "claude-code:only-attempts" },
		]);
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
	const telemetry: LaneTelemetry = {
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
	};
	await report(db, { state: "done", telemetry, now: T2 });
	const late = await report(db, {
		state: "working",
		telemetry: {
			...telemetry,
			heartbeatAt: T1,
			finishedAt: null,
			outcome: null,
		},
		now: T2,
	});
	expect(late).toMatchObject({
		changed: false,
		row: { state: "done", telemetry: { finishedAt: T2 } },
	});
	const hook = await report(db, { state: "needs_you", now: T2 });
	expect(hook.row.telemetry?.usage).toEqual(telemetry.usage);
});
