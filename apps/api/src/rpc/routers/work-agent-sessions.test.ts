import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { agentSessionEventBodies } from "../../services/agent-session-event-bodies";
import { agentSessionEvents } from "@tedix/db/schema-pg/tables/external-agents";
import {
	projects,
	workAgentSessions,
	workItems,
} from "@tedix/db/schema-pg/tables/work";
import { workInteractionDeliveries } from "@tedix/db/schema-pg/tables/work-interactions";
import { recordAgentSessionEvents } from "@tedix/db/queries/agent-session-requests";
import { archivedAgentSessionEvents } from "@tedix/db/schema/logs-db";
import { and, eq } from "drizzle-orm";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { DEFAULT_ATTENTION_LAYOUT } from "@tedix/api-contract/schemas/attention-layout";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { postgresClientView } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { configureLogStore } from "@tedix/db/log-stores";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { workAgentSessionsContractRouter } from "./work-agent-sessions";

const continuity = vi.hoisted(() => ({
	read: vi
		.fn<typeof import("../../lib/stall-attention").readContinuity>()
		.mockResolvedValue({ stalls: [], promises: [], next: null }),
}));
vi.mock("../../lib/stall-attention", () => ({
	readContinuity: continuity.read,
	CONTINUITY_INVENTORY_REUSE_MS: 60_000,
}));
const runner = vi.hoisted(() => ({
	agent:
		vi.fn<
			typeof import("./work-items-external-agent-session").verifiedExternalAgent
		>(),
}));
vi.mock("./work-items-external-agent-session", async (original) => {
	const actual =
		await original<typeof import("./work-items-external-agent-session")>();
	runner.agent.mockImplementation(actual.verifiedExternalAgent);
	return { ...actual, verifiedExternalAgent: runner.agent };
});

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000002";

async function fixture(
	extra: Pick<BaseContext, "waitUntil"> & { AI?: unknown } = {},
) {
	const core = await migratedCoreFixture();
	const { engine } = core;
	await seedCoreOrganizations(core.db, ORG_ID, OTHER_ORG_ID);
	const queued: unknown[] = [];
	const objects = new Map<string, ArrayBuffer>();
	const bodyBucket = {
		put: async (key: string, value: ArrayBuffer) => {
			objects.set(key, value);
		},
		get: async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { arrayBuffer: async () => bytes } : null;
		},
	};
	const baseContext = {
		db: core.db,
		env: {
			ENVIRONMENT: "test",
			TEDI_R2_BUCKET: bodyBucket,
			AI: extra.AI,
			// Without a gateway account the binding is own-key only and never runs.
			AI_GATEWAY_ACCOUNT_ID: "example-account",
			AUTOMATION_EVENTS: {
				send: async (body: unknown) => {
					queued.push(body);
				},
			},
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/workAgentSessions"),
		waitUntil: extra.waitUntil,
	};
	const userClient = (
		userId: string,
		userRole = "member",
		organizationId = ORG_ID,
	) =>
		createRouterClient(workAgentSessionsContractRouter, {
			context: {
				...baseContext,
				organizationId,
				authType: "user",
				userId,
				userRole,
				user: {
					aud: "test",
					dct: "tenant-1",
					exp: 2,
					iat: 1,
					iss: "https://auth.tedix.test",
					permissions: [],
					roles: [],
					sub: `${userId}-sub`,
				},
			} as BaseContext,
		});
	const operatorClient = (organizationId: string) =>
		createRouterClient(workAgentSessionsContractRouter, {
			context: {
				...baseContext,
				organizationId,
				headers: new Headers({ "X-Service-Binding": "true" }),
				tediScopes: ["platform:admin"],
			},
		});
	const tediClient = createRouterClient(workAgentSessionsContractRouter, {
		context: {
			...baseContext,
			organizationId: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": ORG_ID,
				"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
				"X-Tedix-Tedi-Scopes": "mcp:work.read mcp:work.write",
			}),
		} as BaseContext,
	});
	const db = baseContext.db;
	return {
		engine,
		// Helpers that read `coreDb(env)` need the request's core scope.
		inCoreScope: <T>(fn: () => Promise<T>) =>
			withCoreStore(
				{ CORE_STORE: "postgres", CORE_DATABASE_URL: core.url },
				fn,
			),
		ada: userClient("ada"),
		owner: userClient("owner", "owner"),
		queued,
		grace: userClient("grace"),
		otherTenant: userClient("ada", "member", OTHER_ORG_ID),
		db,
		tediClient,
		operatorClient,
		seed: {
			org: (metadata: unknown = null) =>
				engine.query(
					"UPDATE organizations SET name = 'Example', slug = 'example', metadata = $2 WHERE id = $1",
					[ORG_ID, metadata === null ? null : JSON.stringify(metadata)],
				),
			// Another tenant's project needs no organization row of its own.
			project: (id: string, orgId = ORG_ID, key = id) =>
				seedUnchecked(
					engine,
					`INSERT INTO projects (id, org_id, key, name, created_at) VALUES ('${id}', '${orgId}', '${key}', '${key}', to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
				),
			member: (userId: string, role = "member") =>
				engine.query(
					`${withSignIn("$3", "$4")}
			INSERT INTO organization_members (id, organization_id, user_id, email, status, role) VALUES ($1, $2, $3, $5, 'active', $6)`,
					[
						`member-${userId}`,
						ORG_ID,
						userId,
						`${userId}-sub`,
						`${userId}@example.test`,
						role,
					],
				),
			event: (
				userId: string,
				body: string,
				sourceAt: string,
				{ organizationId = ORG_ID, ...event }: Partial<SessionEvent> = {},
			) =>
				recordAgentSessionEvents(db, {
					eventBodies: agentSessionEventBodies(bodyBucket),
					organizationId,
					userId,
					now: sourceAt,
					events: [
						{
							kind: "turn",
							harness: "opencode",
							sessionKey: "session-1",
							repository: "tedix",
							sourceAt,
							sourceKey: body,
							body,
							activity: null,
							...event,
						},
					],
				}),
			session: (id: string, row: string) =>
				engine.exec(
					`INSERT INTO work_agent_sessions(id,organization_id,user_id,harness,session_key,work_item_id,state,last_event_at,state_since) VALUES('${id}','${ORG_ID}',${row})`,
				),
		},
	};
}

type SessionEvent = Parameters<
	typeof recordAgentSessionEvents
>[1]["events"][number] & { organizationId: string };
type WorkItemRow = typeof workItems.$inferInsert;
const workItem = (row: Partial<WorkItemRow> & Pick<WorkItemRow, "id">) => ({
	admissionSpecRevision: "test",
	orgId: ORG_ID,
	title: row.id,
	createdAt: new Date().toISOString(),
	...row,
});
const report = {
	harness: "claude-code" as const,
	sessionKey: "session-1",
	state: "needs_you" as const,
	summary: "Waiting\u0007 for\n\napproval\u001b[31m",
	label: "  tedix\tmain  ",
};
type Telemetry = NonNullable<
	Parameters<
		Awaited<ReturnType<typeof fixture>>["ada"]["report"]
	>[0]["telemetry"]
>;
const telemetry = (at: string, extra: Partial<Telemetry> = {}): Telemetry => ({
	executor: "claude-code",
	model: null,
	provider: null,
	reasoningEffort: null,
	brief: "Fix a fictional widget",
	startedAt: at,
	heartbeatAt: at,
	finishedAt: at,
	outcome: "succeeded",
	finalMessage: "Done",
	tools: {},
	usage: null,
	shas: [],
	workItems: [],
	corrections: [],
	source: "hook",
	...extra,
});
const done = (at: string, finalMessage = "Done") => ({
	...report,
	state: "done" as const,
	telemetry: telemetry(at, { finalMessage }),
});

describe("workAgentSessions router", () => {
	it("routes chats by org prefix, ignores foreign targets, and lets linked Work win", async () => {
		const { ada, db, seed } = await fixture();
		const customer = "11111111-1111-4111-8111-111111111111";
		const engineering = "22222222-2222-4222-8222-222222222222";
		const work = "33333333-3333-4333-8333-333333333333";
		const foreign = "44444444-4444-4444-8444-444444444444";
		await seed.project(customer, ORG_ID, "CUSTOMER");
		await seed.project(engineering, ORG_ID, "ENG");
		await seed.project(foreign, "other-org");
		await db.insert(workItems).values(
			workItem({
				id: work,
				title: "Repair identity",
				projectId: engineering,
			}),
		);
		const send = async (extra: Partial<Parameters<typeof ada.report>[0]>) =>
			(await ada.report({ ...report, ...extra })).session;
		// Adding a binding remaps an existing chat without refreshing its liveness.
		const initial = await send({ label: "ACME: research" });
		await seed.org({
			sessionProjectBindings: [
				{ prefix: "ACME", projectId: customer },
				{ prefix: "ACME: secret", projectId: foreign },
			],
		});
		const [row] = (await ada.list({})).sessions;
		expect(row).toMatchObject({
			projectId: customer,
			lastEventAt: initial.lastEventAt,
		});
		expect((await send({ label: "ACME: secret" })).projectId).toBe(customer);
		const prefixed = await send({
			label: "acme: research",
			projectId: engineering,
		});
		expect(prefixed.projectId).toBe(customer);
		const linked = await send({
			label: "ACME",
			workItemId: work,
			projectId: customer,
		});
		expect(linked.projectId).toBe(engineering);
		const fallback = await send({ label: "", workItemId: work });
		expect(fallback.label).toBe("Repair identity");
	});
	it("records a sanitized report for the calling human, lists it only to them and rejects non-humans", async () => {
		const { ada, grace, tediClient } = await fixture();
		const first = await ada.report(report);
		expect(first.changed).toBe(true);
		expect(first.session).toMatchObject({
			state: "needs_you",
			effectiveState: "needs_you",
			summary: "Waiting for approval [31m",
			label: "tedix main",
		});
		expect((await ada.report(report)).changed).toBe(false);
		const board = await ada.list({});
		expect(board.sessions.map((s) => s.sessionKey)).toEqual(["session-1"]);
		expect(board.counts).toMatchObject({ needs_you: 1, working: 0 });
		expect((await grace.list({})).sessions).toEqual([]);
		const forbidden = { code: "FORBIDDEN" };
		await expect(tediClient.report(report)).rejects.toMatchObject(forbidden);
		await expect(tediClient.list({})).rejects.toMatchObject(forbidden);
	});

	it("lists a person's own local sessions with their computer, apart from lanes and other people", async () => {
		const { ada, grace } = await fixture();
		await ada.report({ ...report, sessionKey: "lane" });
		await ada.report({
			...report,
			harness: "opencode",
			sessionKey: "ses_own",
			machineName: "Studio",
		});
		expect((await ada.list({ discovered: true })).sessions).toMatchObject([
			{ harness: "opencode", sessionKey: "ses_own", machineName: "Studio" },
		]);
		expect((await ada.list({ discovered: false })).sessions).toMatchObject([
			{ sessionKey: "lane" },
		]);
		expect((await ada.list({})).sessions).toHaveLength(2);
		expect((await grace.list({ discovered: true })).sessions).toEqual([]);
	});

	it("returns before the lesson model and never lets a late lesson overwrite a newer turn", async () => {
		const replies: Array<(response: string) => void> = [];
		const background: Promise<unknown>[] = [];
		const { ada } = await fixture({
			AI: {
				run: () =>
					new Promise((resolve) =>
						replies.push((response) => resolve({ response })),
					),
			},
			waitUntil: (promise) => background.push(promise),
		});
		const first = await ada.report(
			done(new Date(Date.now() - 60_000).toISOString(), "First turn"),
		);
		expect(first.session.telemetry?.lessonStatus).toBe("pending");
		await ada.report(done(new Date().toISOString(), "Second turn"));
		await vi.waitFor(() => expect(replies).toHaveLength(2));
		replies[0]!('{"lesson":"From the first turn"}');
		await background[0];
		const [afterFirst] = (await ada.list({})).sessions;
		expect(afterFirst?.telemetry).toMatchObject({
			finalMessage: "Second turn",
			lesson: null,
			lessonStatus: "pending",
		});
		replies[1]!('{"lesson":"From the second turn"}');
		await background[1];
		const [afterSecond] = (await ada.list({})).sessions;
		expect(afterSecond?.telemetry).toMatchObject({
			lesson: "From the second turn",
			lessonStatus: "extracted",
		});
	});

	it("logs a content-free warning when the lesson write fails and still returns the report", async () => {
		const background: Promise<unknown>[] = [];
		const { ada, engine } = await fixture({
			AI: { run: async () => ({ response: '{"lesson":"A lesson"}' }) },
			waitUntil: (promise) => background.push(promise),
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await engine.exec(`CREATE FUNCTION lesson_write_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret detail'; END $$;
				CREATE TRIGGER lesson_write_fails BEFORE UPDATE ON work_agent_sessions FOR EACH ROW EXECUTE FUNCTION lesson_write_fails();`);
			const result = await ada.report(done(new Date().toISOString()));
			await Promise.allSettled(background);
			expect(result.session.telemetry?.lessonStatus).toBe("pending");
			const entry = warn.mock.calls
				.map(([value]) => value as Record<string, unknown>)
				.find((value) => value?.event === "agent_session_lesson_failed");
			expect(entry).toMatchObject({
				harness: report.harness,
				errorClass: expect.any(String),
			});
			expect(JSON.stringify(entry)).not.toContain("secret detail");
		} finally {
			warn.mockRestore();
		}
	});

	it("returns full stored Work briefs without breaking the session board", async () => {
		const { ada, db, engine } = await fixture();
		const workItemId = "11111111-1111-4111-8111-111111111111";
		const brief = "Review the fictional supplier's delivery. ".repeat(2200);
		await db
			.insert(workItems)
			.values(workItem({ id: workItemId, description: brief }));
		const startedAt = new Date().toISOString();
		// Tests seed Attempts directly instead of admitting them first.
		await seedUnchecked(
			engine,
			`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at) VALUES('22222222-2222-4222-8222-222222222222','${ORG_ID}','${workItemId}','tedi','supplier-reviewer',1,'${startedAt}','${startedAt}')`,
		);
		await ada.report(report);
		const board = await ada.list({});
		expect(board.sessions).toHaveLength(2);
		const telemetry = board.sessions.find(
			(s) => s.harness === "tedi",
		)?.telemetry;
		expect(telemetry?.brief).toBe(brief);
		expect(board.counts).toMatchObject({ working: 1, needs_you: 1 });
		expect(LaneTelemetryInputSchema.safeParse(telemetry).success).toBe(false);
	});
});

describe("stored session event owner read", () => {
	it("returns exact owner events, pagination and explicit missing UTC dates", async () => {
		const { ada, grace, otherTenant, db, tediClient, operatorClient, seed } =
			await fixture();
		await seed.org();
		const day = (date: number) => `2026-10-${date}T12:00:00.000Z`;
		await seed.event("ada", "ada-old", day(25));
		await seed.event("ada", "ada-new", day(26), {
			activity: "tool failure digest",
		});
		await seed.event("grace", "grace", day(26));
		await seed.event("ada", "other-org", day(26), {
			organizationId: OTHER_ORG_ID,
		});
		const range = {
			since: "2026-10-24T00:00:00.000Z",
			until: "2026-10-27T00:00:00.000Z",
		};
		const first = await ada.listEvents({ ...range, limit: 1 });
		expect(first.data).toHaveLength(1);
		expect(first.data[0]).toMatchObject({
			harness: "opencode",
			repository: "tedix",
			text: "ada-new",
			activity: "tool failure digest",
		});
		expect(first.coverage).toEqual({
			from: range.since,
			through: range.until,
			days: [
				{ date: "2026-10-25", eventCount: 1, activityDigestCount: 0 },
				{ date: "2026-10-26", eventCount: 1, activityDigestCount: 1 },
			],
			missingDates: ["2026-10-24", "2026-10-27"],
		});
		using logsSqlite = new DatabaseSync(":memory:");
		logsSqlite.exec(schemaDdl(archivedAgentSessionEvents));
		const logsBinding = createD1Facade(logsSqlite);
		const logs = createDbClient(logsBinding);
		const scope = {
			userId: "ada",
			harness: "opencode" as const,
			sessionKey: "session-1",
			before: first.coverage.through,
		};
		await seed.session(
			"ended-session",
			`'ada','opencode','session-1',NULL,'done','${scope.before}','${scope.before}'`,
		);
		const ownerEvents = and(
			eq(agentSessionEvents.organizationId, ORG_ID),
			eq(agentSessionEvents.userId, scope.userId),
		);
		await db
			.update(agentSessionEvents)
			.set({ status: "processed", processedAt: first.data[0]!.sourceAt })
			.where(ownerEvents);
		const copy = operatorClient(ORG_ID).copyCompletedSessionEvents;
		configureLogStore(
			db,
			{ LOGS_DB_1: logsBinding },
			[],
			postgresClientView(db),
		);
		await expect(copy(scope)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		configureLogStore(db, { LOGS_DB: logsBinding }, [], postgresClientView(db));
		await expect(copy(scope)).rejects.toMatchObject({ code: "CONFLICT" });
		await db
			.update(workAgentSessions)
			.set({ state: "ended" })
			.where(eq(workAgentSessions.id, "ended-session"));
		await expect(ada.copyCompletedSessionEvents(scope)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			operatorClient(OTHER_ORG_ID).copyCompletedSessionEvents(scope),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const readArchive = () =>
			logs
				.select()
				.from(archivedAgentSessionEvents)
				.orderBy(archivedAgentSessionEvents.sequence);
		expect(await readArchive()).toEqual([]);
		const copied = await copy(scope);
		expect(copied).toEqual({ verifiedRows: 2, nextAfterSequence: null });
		const archive = await readArchive();
		expect(archive).toMatchObject([
			{ body: "", activity: null, bodyR2Key: expect.any(String) },
			{
				id: first.data[0]!.id,
				body: "",
				activity: null,
				bodyR2Key: expect.any(String),
			},
		]);
		await expect(copy(scope)).resolves.toEqual(copied);
		await expect(
			copy({ ...scope, afterSequence: archive[0]!.sequence }),
		).resolves.toEqual({ verifiedRows: 1, nextAfterSequence: null });
		expect(await readArchive()).toEqual(archive);
		expect(await ada.listEvents({ ...range, limit: 1 })).toEqual(first);
		const nextPage = { ...range, cursor: first.nextCursor!, limit: 1 };
		const secondBeforeRetirement = await ada.listEvents(nextPage);
		// Exercise an archive-only row in the fixture; the pilot retains core rows.
		await db
			.delete(agentSessionEvents)
			.where(and(ownerEvents, eq(agentSessionEvents.sourceKey, "ada-old")));
		const texts = (page: { data: { text: string }[] }) =>
			page.data.map(({ text }) => text);
		expect(texts(await otherTenant.listEvents(range))).toEqual(["other-org"]);
		const second = await ada.listEvents(nextPage);
		expect(second.data).toEqual(secondBeforeRetirement.data);
		expect(texts(second)).toEqual(["ada-old"]);
		expect(second.nextCursor).toBeNull();
		expect(texts(await grace.listEvents(range))).toEqual(["grace"]);
		await expect(tediClient.listEvents(range)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringMatching(/workItemId.*attemptId/),
		});
	});

	it("lets a Check runner read only sessions linked to the Work it checks", async () => {
		const { db, engine, tediClient, seed } = await fixture();
		await seed.org();
		const now = new Date().toISOString();
		const checked = "33333333-3333-4333-8333-333333333331";
		const check = "33333333-3333-4333-8333-333333333332";
		const unrelated = "33333333-3333-4333-8333-333333333333";
		const attemptId = "44444444-4444-4444-8444-444444444441";
		await db
			.insert(workItems)
			.values([
				workItem({ id: checked }),
				workItem({ id: check, reviewOfWorkItemId: checked }),
				workItem({ id: unrelated }),
			]);
		const unadmittedId = "44444444-4444-4444-8444-444444444445";
		const expires = new Date(Date.now() + 600_000).toISOString();
		const checker = `'external_agent','checker','checker-session','claude-code:checker-host','running',NULL`;
		await seedUnchecked(
			engine,
			`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,admission_id,attempt_number,started_at,heartbeat_at,finished_at,expires_at) VALUES
			('44444444-4444-4444-8444-444444444442','${ORG_ID}','${checked}','external_agent','coder','coder-session','claude-code:coder-host','finished','succeeded',NULL,1,'${now}','${now}','${now}',NULL),
			('44444444-4444-4444-8444-444444444443','${ORG_ID}','${checked}','external_agent','second-coder','second-coder-session','codex:grace-host','finished','succeeded',NULL,2,'${now}','${now}','${now}',NULL),
			('${attemptId}','${ORG_ID}','${check}',${checker},'admission-check',1,'${now}','${now}',NULL,'${expires}'),
			('${unadmittedId}','${ORG_ID}','${unrelated}',${checker},NULL,1,'${now}','${now}',NULL,'${expires}');`,
		);
		// Linked: sessions that held an Attempt on the checked Work. Not linked:
		// a session that only selected it, the same key under another harness,
		// and events with no session report.
		for (const [userId, harness, sessionKey, workItemId] of [
			["ada", "claude-code", "coder-host", null],
			["grace", "codex", "grace-host", null],
			["ada", "claude-code", "selected-only", checked],
			["ada", "codex", "coder-host", null],
			["ada", "claude-code", "unreported", unrelated],
		] as const) {
			if (sessionKey !== "unreported")
				await seed.session(
					`session-${harness}-${sessionKey}`,
					`'${userId}','${harness}','${sessionKey}',${workItemId ? `'${workItemId}'` : "NULL"},'done','${now}','${now}'`,
				);
			await seed.event(userId, `${harness}:${sessionKey}`, now, {
				harness,
				sessionKey,
			});
		}
		runner.agent.mockResolvedValue({
			executor: {
				type: "external_agent" as const,
				id: "checker",
				sessionId: "checker-session",
			},
			externalSessionKey: "claude-code:checker-host",
			harness: "claude-code",
			modelId: null,
			modelVersion: null,
			clientRecordId: "client-record",
			creditEligible: false,
			ownerBound: false,
		} as unknown as NonNullable<Awaited<ReturnType<typeof runner.agent>>>);
		const read = (input: { workItemId?: string; attemptId?: string }) =>
			tediClient
				.listEvents({
					since: new Date(Date.now() - 3_600_000).toISOString(),
					...input,
				})
				.catch((e) => e);

		const page = await read({ workItemId: check, attemptId });
		expect(page.data.map(({ text }: { text: string }) => text).sort()).toEqual([
			"claude-code:coder-host",
			"codex:grace-host",
		]);
		expect(
			page.coverage.days.map((day: { eventCount: number }) => day.eventCount),
		).toEqual([2]);
		expect(await read({ workItemId: check })).toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("only one was given"),
		});
		expect(await read({ workItemId: unrelated, attemptId })).toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("not the caller's active Attempt"),
		});
		expect(
			await read({ workItemId: unrelated, attemptId: unadmittedId }),
		).toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("no admission"),
		});
		runner.agent.mockResolvedValue(null);
		expect(await read({ workItemId: check, attemptId })).toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("not a verified external agent"),
		});
	});
});

describe("Attention composition", () => {
	it("keeps layouts private and rejects stale concurrent edits", async () => {
		const { ada, grace, tediClient } = await fixture();
		expect((await ada.getAttentionLayout({})).revision).toBe(0);
		const layout = {
			...DEFAULT_ATTENTION_LAYOUT,
			focusToday: "Search",
			hiddenColumns: ["done" as const],
		};
		const saved = await ada.updateAttentionLayout({
			layout,
			expectedRevision: 0,
		});
		expect(saved.revision).toBe(1);
		expect((await ada.getAttentionLayout({})).layout.focusToday).toBe("Search");
		expect((await grace.getAttentionLayout({})).layout.focusToday).toBe("");
		await expect(
			ada.updateAttentionLayout({ layout, expectedRevision: 0 }),
		).rejects.toThrow(/layout changed/);
		await expect(
			tediClient.updateAttentionLayout({ layout, expectedRevision: 1 }),
		).rejects.toThrow();
	});
	it("remembers visits across clients without changing another person's visit", async () => {
		const { ada, grace } = await fixture();
		expect((await ada.visitAttention({})).previousVisitAt).toBeNull();
		expect((await ada.visitAttention({})).previousVisitAt).toMatch(/^20/);
		expect((await grace.visitAttention({})).previousVisitAt).toBeNull();
	});

	it("scopes the embedded view to linked projects and checks workspace visibility", async () => {
		const { ada, grace, db, engine, inCoreScope, seed } = await fixture();
		await seedUnchecked(
			engine,
			`INSERT INTO os_workspaces(id,organization_id,name,visibility,owner_user_id,created_by_kind,created_by_id) VALUES('workspace-example','${ORG_ID}','Supply','private','ada-sub','user','ada-sub');
			INSERT INTO os_workspace_projects(id,organization_id,workspace_id,project_id,created_by_kind,created_by_id) VALUES('link-example','${ORG_ID}','workspace-example','supply','user','ada-sub');`,
		);
		for (const id of ["supply", "other"]) {
			await seed.project(id);
			await db.insert(workItems).values(
				workItem({
					id: `item-${id}`,
					title: id,
					projectId: id,
					disposition: "accepted",
				}),
			);
		}
		continuity.read.mockResolvedValueOnce({
			stalls: ["supply", "other"].map((scopeId) => ({
				scopeId,
				name: scopeId,
				cause: "Waiting for a reply",
				reason: "Choose the next step",
				href: "/work/needs-you",
				requestedAt: new Date().toISOString(),
				needsYou: true,
			})),
			promises: [],
			next: null,
		});
		const view = { workspaceId: "workspace-example", utcOffsetMinutes: 0 };
		const result = await inCoreScope(() => ada.attention(view));
		expect(result.projects.map((p) => p.id)).toEqual(["supply"]);
		expect(result.cards.map((c) => c.title)).toEqual(["supply"]);
		expect(result.unfiled).toEqual([]);
		expect(result.stalls?.map((s) => s.scopeId)).toEqual(["supply"]);
		await expect(inCoreScope(() => grace.attention(view))).rejects.toThrow();
	});

	it("keeps activity cards for owners and members and skips continuity for narrow reads", async () => {
		const { ada, owner, db, seed, inCoreScope } = await fixture();
		await seed.project("supply");
		await db.insert(workItems).values(
			workItem({
				id: "item-supply",
				title: "Supply",
				projectId: "supply",
				disposition: "accepted",
			}),
		);
		for (const viewer of [ada, owner]) {
			const full = await inCoreScope(() => viewer.attention({}));
			const continuityReads = continuity.read.mock.calls.length;
			const activity = await inCoreScope(() =>
				viewer.attention({ view: "activity" }),
			);
			const count = await inCoreScope(() =>
				viewer.attention({ view: "filing-count" }),
			);
			expect(full.cards.map((card) => card.title)).toContain("Supply");
			expect(activity.cards).toEqual(full.cards);
			expect(activity.projects).toEqual(full.projects);
			expect(count).toEqual({
				cards: [],
				projects: [],
				unfiled: [],
				truncated: false,
				pendingFilingCount: full.pendingFilingCount,
			});
			expect(continuity.read.mock.calls).toHaveLength(continuityReads);
		}
	});

	it("lets an active personal tedi edit only its owner's layout and rejects a revoked owner", async () => {
		const { ada, tediClient, engine, seed } = await fixture();
		await seed.org();
		await engine.exec(
			`INSERT INTO tedis(id,organization_id,name,slug,scope,owner_user_id,status) VALUES('55555555-5555-4555-8555-555555555555','${ORG_ID}','Personal helper','personal-helper','personal','ada-sub','active')`,
		);
		await seed.member("ada", "member");
		expect((await tediClient.getAttentionLayout({})).revision).toBe(0);
		await tediClient.updateAttentionLayout({
			expectedRevision: 0,
			layout: { ...DEFAULT_ATTENTION_LAYOUT, focusToday: "Supply" },
		});
		expect((await ada.getAttentionLayout({})).layout.focusToday).toBe("Supply");
		await engine.exec("DELETE FROM organization_members");
		await expect(tediClient.getAttentionLayout({})).rejects.toThrow(
			/active membership/,
		);
		await expect(
			tediClient.updateAttentionLayout({
				expectedRevision: 1,
				layout: DEFAULT_ATTENTION_LAYOUT,
			}),
		).rejects.toThrow(/active membership/);
	});
});

describe("session liveness", () => {
	it("backfilling an old unfinished lane does not claim fresh activity", async () => {
		const { ada } = await fixture();
		const observedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
		const result = await ada.report({
			...report,
			state: "working",
			telemetry: telemetry(observedAt, {
				executor: "codex",
				finishedAt: null,
				outcome: null,
				finalMessage: "",
				source: "import",
			}),
		});
		expect(result.session).toMatchObject({
			lastEventAt: observedAt,
			state: "idle",
			effectiveState: "idle",
		});
		expect((await ada.list({})).counts).toMatchObject({ working: 0, idle: 1 });
	});

	it("uses the saved Attention timeout for rows and counts, then expires a silent session", async () => {
		const { ada, engine } = await fixture();
		await ada.updateAttentionLayout({
			expectedRevision: 0,
			layout: { ...DEFAULT_ATTENTION_LAYOUT, sessionInactiveAfterMinutes: 10 },
		});
		await ada.report({ ...report, state: "working" });
		const silentFor = async (minutes: number) => {
			await engine.query("UPDATE work_agent_sessions SET last_event_at = $1", [
				new Date(Date.now() - minutes * 60_000).toISOString(),
			]);
			const board = await ada.list({});
			return { counts: board.counts, row: board.sessions[0] };
		};
		expect(await silentFor(6)).toMatchObject({
			counts: { working: 1 },
			row: { state: "working", effectiveState: "working" },
		});
		expect(await silentFor(11)).toMatchObject({
			counts: { working: 0, idle: 1 },
			row: { state: "idle", effectiveState: "idle" },
		});
	});
});

describe("automatic request filing", () => {
	it("keeps automatic container creation behind existing project permission and explicit owner opt-in", async () => {
		const { ada, owner, queued, tediClient } = await fixture();
		const forbidden = { code: "FORBIDDEN" };
		await expect(ada.classifyRequests({ enabled: true })).rejects.toMatchObject(
			forbidden,
		);
		await expect(
			tediClient.classifyRequests({ enabled: true }),
		).rejects.toMatchObject(forbidden);
		expect(await owner.classifyRequests({ enabled: true })).toEqual({
			queued: true,
		});
		expect(queued).toEqual([
			{
				kind: "request_filing",
				organizationId: ORG_ID,
				userId: "owner",
				ownerSubject: "owner-sub",
			},
		]);
		expect(await owner.classifyRequests({ enabled: false })).toEqual({
			queued: false,
		});
		expect(queued).toHaveLength(1);
	});

	it("validates intake ownership and prevents viewers changing it while disabling", async () => {
		const { owner, ada, db, seed } = await fixture();
		const id = "00000000-0000-4000-8000-000000000099";
		await expect(
			ada.classifyRequests({ enabled: false, intakeProjectId: id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const notFound = { code: "NOT_FOUND" };
		await expect(
			owner.classifyRequests({ intakeProjectId: id }),
		).rejects.toMatchObject(notFound);
		await seed.project(id, "other-org", "INTAKE");
		await expect(
			owner.classifyRequests({ intakeProjectId: id }),
		).rejects.toMatchObject(notFound);
		await db.update(projects).set({ orgId: ORG_ID });
		expect(
			await owner.classifyRequests({ enabled: false, intakeProjectId: id }),
		).toEqual({ queued: false, intakeProjectId: id });
	});

	it("runs an immediate filing pass behind fresh membership and surfaces storage failures without queueing", async () => {
		const { owner, queued, engine, inCoreScope, seed } = await fixture();
		const runNow = (input: Parameters<typeof owner.classifyRequests>[0]) =>
			inCoreScope(() => owner.classifyRequests(input));
		expect(await runNow({ enabled: true, runNow: true })).toEqual({
			queued: false,
			pass: { state: "inactive_owner" },
		});
		await seed.member("owner", "viewer");
		expect(await runNow({ runNow: true })).toEqual({
			queued: false,
			pass: { state: "permission_denied" },
		});
		await engine.exec("UPDATE organization_members SET role = 'owner'");
		expect(await runNow({ runNow: true })).toEqual({
			queued: false,
			pass: { state: "processed", pending: 0 },
		});
		await engine.exec("DROP TABLE projects CASCADE");
		await expect(runNow({ runNow: true })).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: 'relation "projects" does not exist',
		});
		expect(queued).toHaveLength(0);
	});
});

describe("Office operational history", () => {
	const observation = () => ({
		id: crypto.randomUUID(),
		at: new Date().toISOString(),
		source: "hook" as const,
		host: "claude-code" as const,
		sessionKey: "session-1",
		trigger: "Stop" as const,
		outcome: "observed" as const,
		reason: "reported" as const,
		reporterVersion: "0.19.3",
	});
	it("requires its owner and exact reported session, rejects content fields and preserves same-time pagination", async () => {
		const { ada, grace, otherTenant, tediClient } = await fixture();
		const first = observation();
		await ada.report({ ...report, observation: first });
		const second = { ...first, id: crypto.randomUUID() };
		await ada.report({
			...report,
			observation: { ...second, trigger: "UserPromptSubmit" },
		});
		await ada.report({ ...report, observation: first });
		const page = await ada.listOperations({ limit: 1 });
		expect(page.rows).toHaveLength(1);
		expect(page.nextBefore).not.toBeNull();
		const next = await ada.listOperations({
			limit: 1,
			before: page.nextBefore!,
		});
		expect(next.rows).toHaveLength(1);
		expect(next.rows[0]!.id).not.toBe(page.rows[0]!.id);
		expect((await grace.listOperations({})).rows).toEqual([]);
		expect((await otherTenant.listOperations({})).rows).toEqual([]);
		await expect(grace.recordOperation(first)).rejects.toThrow();
		await expect(tediClient.listOperations({})).rejects.toThrow();
		await expect(
			ada.report({ ...report, observation: { ...first, sessionKey: "other" } }),
		).rejects.toThrow();
		await expect(
			ada.recordOperation({ ...first, at: "2000-01-01T00:00:00.000Z" }),
		).rejects.toThrow();
		await expect(
			ada.recordOperation({ ...first, prompt: "secret" } as never),
		).rejects.toThrow();
		expect(JSON.stringify(page)).not.toContain("Waiting");
	});
	it("keeps offline history out of the retained window and never promotes status done to Work completion", async () => {
		const { ada, engine } = await fixture();
		await ada.report({ ...report, state: "done", observation: observation() });
		let page = await ada.listOperations({});
		expect(page.rows).toHaveLength(1);
		expect(page.canonical).toEqual([]);
		await engine.exec(
			`UPDATE user_configs SET value=jsonb_set(value, '{rows,0,at}', '"2000-01-01T00:00:00.000Z"') WHERE namespace='office.operations.v1'`,
		);
		page = await ada.listOperations({});
		expect(page.rows).toEqual([]);
	});
	it("projects only canonical receipt metadata, isolates recipients, and preserves automatic Work closure provenance", async () => {
		const { ada, grace, db, engine, seed } = await fixture();
		const now = new Date().toISOString();
		const workItemId = "33333333-3333-4333-8333-333333333333";
		const requestId = "44444444-4444-4444-8444-444444444444";
		const responseId = "55555555-5555-4555-8555-555555555555";
		const attemptId = "66666666-6666-4666-8666-666666666666";
		await db.insert(workItems).values(
			workItem({
				id: workItemId,
				title: "Private test result",
				disposition: "completed",
				updatedAt: now,
				completedAt: now,
			}),
		);
		await ada.report({ ...report, workItemId });
		await seed.member("ada");
		const meta = JSON.stringify({
			sessionId: report.sessionKey,
			host: report.harness,
		});
		await seedUnchecked(
			engine,
			`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,summary) VALUES('${attemptId}','${ORG_ID}','${workItemId}','external_agent','agent','agent-session','${report.harness}:${report.sessionKey}','finished','succeeded',1,'${now}','${now}','${now}','secret-result-note');
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES('closure','${ORG_ID}','${workItemId}','work.completed','system','tedix','${now}');
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','${ORG_ID}','agent','Agent','oauth_client','client-1','user','ada');
			INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('agent-session','${ORG_ID}','agent','${report.harness}:${report.sessionKey}','${report.harness}','fixture','fixture','fixture','fixture','explicit','${now}','${now}');
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,creator_session_id,creator_external_session_key,target_type,target_id,created_at,metadata) VALUES('${requestId}','${ORG_ID}','${workItemId}','question','secret-subject','secret-prompt','external_agent','agent','agent-session','${report.harness}:${report.sessionKey}','user','ada','${now}','${meta}');
			INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('${responseId}','${ORG_ID}','${requestId}',2,'fence','user','ada','secret-answer','answer',true,'${now}');
			INSERT INTO work_interaction_deliveries(org_id,response_id,interaction_id,delivered_at,delivered_via,updated_at) VALUES('${ORG_ID}','${responseId}','${requestId}','${now}','hook','${now}');`,
		);
		const page = await ada.listOperations({});
		expect(page.canonical.map((row) => row.stage).sort()).toEqual([
			"queued",
			"saved",
			"work_closed",
		]);
		expect(
			page.canonical.find((row) => row.stage === "work_closed"),
		).toMatchObject({
			attemptId,
			resultRecorded: true,
			sessionKey: `${report.harness}:${report.sessionKey}`,
		});
		for (const text of [
			"secret-result-note",
			"secret-subject",
			"secret-prompt",
			"secret-answer",
		])
			expect(JSON.stringify(page)).not.toContain(text);
		expect((await grace.listOperations({})).canonical).toEqual([]);
		const replyStages = async () =>
			(await ada.listOperations({})).canonical
				.filter((row) => row.source === "reply")
				.map((row) => row.stage)
				.sort();
		const acknowledgedAt = new Date(Date.parse(now) + 1000).toISOString();
		await db.update(workInteractionDeliveries).set({ acknowledgedAt });
		expect(await replyStages()).toEqual([
			"acknowledged",
			"delivered",
			"queued",
			"saved",
		]);
		expect(
			(await ada.listOperations({})).canonical.find(
				(row) => row.stage === "delivered",
			)?.at,
		).toBe(acknowledgedAt);
		await db.update(workInteractionDeliveries).set({ deliveredVia: "handoff" });
		expect(await replyStages()).toEqual(["handed_off", "saved"]);
		const supervisor = {
			...observation(),
			source: "supervisor" as const,
			trigger: "reply_drain" as const,
			reason: "working" as const,
			outcome: "deferred" as const,
			requestId,
			responseId,
		};
		await expect(ada.recordOperation(supervisor)).resolves.toEqual({
			recorded: true,
		});
		await expect(grace.recordOperation(supervisor)).rejects.toThrow();
		await expect(
			ada.recordOperation({ ...supervisor, responseId: crypto.randomUUID() }),
		).rejects.toThrow();
	});
});
