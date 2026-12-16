import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	workInteractions,
	workInteractionResponses,
	workInteractionDeliveries,
} from "@tedix/db/schema/work-factory";
import { projects } from "@tedix/db/schema/projects";
import {
	workItems,
	workAttempts,
	workEvents,
} from "@tedix/db/schema/work-items";
import { tedis } from "@tedix/db/schema/tedis";
import { agentSessionEvents } from "@tedix/db/schema/agent-session-requests";
import { recordAgentSessionEvents } from "@tedix/db/queries/agent-session-requests";
import { archivedAgentSessionEvents } from "@tedix/db/schema/logs-db";
import { and, eq } from "drizzle-orm";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	osWorkspaces,
	osWorkspaceProjects,
} from "@tedix/db/schema/os-workspaces";
import { DEFAULT_ATTENTION_LAYOUT } from "@tedix/api-contract/schemas/attention-layout";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { configureLogStore, createDbClient } from "@tedix/db/client";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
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
	agent: vi.fn<typeof import("./work-items-principal").verifiedExternalAgent>(),
}));
vi.mock("./work-items-principal", async (original) => {
	const actual = await original<typeof import("./work-items-principal")>();
	runner.agent.mockImplementation(actual.verifiedExternalAgent);
	return { ...actual, verifiedExternalAgent: runner.agent };
});

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000002";

function fixture(
	extra: Pick<BaseContext, "waitUntil"> & { AI?: unknown } = {},
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Tests seed Attempts directly instead of admitting them first.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const queued: unknown[] = [];
	const facade = createD1Facade(sqlite);
	const baseContext = {
		db: createDbClient(facade),
		env: {
			ENVIRONMENT: "test",
			DB: facade,
			AI: extra.AI,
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
	return {
		sqlite,
		ada: userClient("ada"),
		owner: userClient("owner", "owner"),
		queued,
		grace: userClient("grace"),
		otherTenant: userClient("ada", "member", OTHER_ORG_ID),
		db: baseContext.db,
		tediClient,
		operatorClient,
	};
}

const report = {
	harness: "claude-code" as const,
	sessionKey: "session-1",
	state: "needs_you" as const,
	summary: "Waiting\u0007 for\n\napproval\u001b[31m",
	label: "  tedix\tmain  ",
};

describe("workAgentSessions router", () => {
	it("remaps existing chats without refreshing liveness and ignores foreign project targets", async () => {
		const { sqlite, ada } = fixture();
		const customer = "11111111-1111-4111-8111-111111111111";
		const foreign = "22222222-2222-4222-8222-222222222222";
		for (const [id, org] of [
			[customer, ORG_ID],
			[foreign, "other-org"],
		])
			sqlite
				.prepare(
					"INSERT INTO projects (id, org_id, key, name, created_at) VALUES (?, ?, ?, 'Example', CURRENT_TIMESTAMP)",
				)
				.run(id, org, id);
		const initial = await ada.report({ ...report, label: "ACME: research" });
		sqlite
			.prepare(
				"INSERT INTO organizations (id, name, slug, metadata) VALUES (?, 'Example', 'example', ?)",
			)
			.run(
				ORG_ID,
				JSON.stringify({
					sessionProjectBindings: [
						{ prefix: "ACME", projectId: customer },
						{ prefix: "ACME: secret", projectId: foreign },
					],
				}),
			);
		const row = (await ada.list({})).sessions.find(
			(s) => s.sessionKey === report.sessionKey,
		)!;
		expect(row.projectId).toBe(customer);
		expect(row.lastEventAt).toBe(initial.session.lastEventAt);
		expect(
			(await ada.report({ ...report, label: "ACME: secret" })).session
				.projectId,
		).toBe(customer);
	});
	it("routes named chats by org settings while linked Work wins over prefix and checkout", async () => {
		const { sqlite, ada } = fixture();
		const customer = "11111111-1111-4111-8111-111111111111";
		const engineering = "22222222-2222-4222-8222-222222222222";
		const work = "33333333-3333-4333-8333-333333333333";
		sqlite
			.prepare(
				"INSERT INTO organizations (id, name, slug, metadata) VALUES (?, 'Example', 'example', ?)",
			)
			.run(
				ORG_ID,
				JSON.stringify({
					sessionProjectBindings: [{ prefix: "ACME", projectId: customer }],
				}),
			);
		for (const [id, key] of [
			[customer, "CUSTOMER"],
			[engineering, "ENG"],
		])
			sqlite
				.prepare(
					"INSERT INTO projects (id, org_id, key, name, created_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)",
				)
				.run(id, ORG_ID, key, key);
		sqlite
			.prepare(
				"INSERT INTO work_items (id, org_id, title, project_id, created_at, admission_spec_revision) VALUES (?, ?, 'Repair identity', ?, CURRENT_TIMESTAMP, 'test')",
			)
			.run(work, ORG_ID, engineering);
		expect(
			(
				await ada.report({
					...report,
					label: "acme: research",
					projectId: engineering,
				})
			).session.projectId,
		).toBe(customer);
		expect(
			(
				await ada.report({
					...report,
					label: "ACME",
					workItemId: work,
					projectId: customer,
				})
			).session.projectId,
		).toBe(engineering);
		const fallback = await ada.report({
			...report,
			label: "",
			workItemId: work,
		});
		expect(fallback.session.label).toBe("Repair identity");
	});
	it("records a sanitized report for the calling human and lists it", async () => {
		const { ada } = fixture();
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
		expect(board.sessions.map((session) => session.sessionKey)).toEqual([
			"session-1",
		]);
		expect(board.counts).toEqual({
			needs_you: 1,
			error: 0,
			done: 0,
			working: 0,
			idle: 0,
			ended: 0,
		});
	});

	it("returns before the lesson model and never lets a late lesson overwrite a newer turn", async () => {
		const replies: Array<(response: string) => void> = [];
		const background: Promise<unknown>[] = [];
		const { ada } = fixture({
			AI: {
				run: () =>
					new Promise((resolve) =>
						replies.push((response) => resolve({ response })),
					),
			},
			waitUntil: (promise) => background.push(promise),
		});
		const finished = (at: string, finalMessage: string) => ({
			...report,
			state: "done" as const,
			telemetry: {
				executor: "claude-code" as const,
				model: null,
				provider: null,
				reasoningEffort: null,
				brief: "Fix a fictional widget",
				startedAt: at,
				heartbeatAt: at,
				finishedAt: at,
				outcome: "succeeded" as const,
				finalMessage,
				tools: {},
				usage: null,
				shas: [],
				workItems: [],
				corrections: [],
				source: "hook" as const,
			},
		});
		const first = await ada.report(
			finished(new Date(Date.now() - 60_000).toISOString(), "First turn"),
		);
		expect(first.session.telemetry?.lessonStatus).toBe("pending");
		await ada.report(finished(new Date().toISOString(), "Second turn"));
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
		const { ada, sqlite } = fixture({
			AI: { run: async () => ({ response: '{"lesson":"A lesson"}' }) },
			waitUntil: (promise) => background.push(promise),
		});
		const at = new Date().toISOString();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			sqlite.exec(
				"CREATE TRIGGER lesson_write_fails BEFORE UPDATE ON work_agent_sessions BEGIN SELECT RAISE(ABORT, 'secret detail'); END",
			);
			const result = await ada.report({
				...report,
				state: "done" as const,
				telemetry: {
					executor: "claude-code" as const,
					model: null,
					provider: null,
					reasoningEffort: null,
					brief: "Fix a fictional widget",
					startedAt: at,
					heartbeatAt: at,
					finishedAt: at,
					outcome: "succeeded" as const,
					finalMessage: "Done",
					tools: {},
					usage: null,
					shas: [],
					workItems: [],
					corrections: [],
					source: "hook" as const,
				},
			});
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

	it("never shows one user's sessions to another", async () => {
		const { ada, grace } = fixture();
		await ada.report(report);
		expect((await grace.list({})).sessions).toEqual([]);
	});

	it("returns full stored Work briefs without breaking the session board", async () => {
		const { ada, sqlite } = fixture();
		const db = createDbClient(createD1Facade(sqlite));
		const now = new Date().toISOString();
		const workItemId = "11111111-1111-4111-8111-111111111111";
		const brief = "Review the fictional supplier's delivery. ".repeat(2200);
		await db.insert(workItems).values({
			admissionSpecRevision: "test",
			id: workItemId,
			orgId: ORG_ID,
			title: "Supplier review",
			description: brief,
			createdAt: now,
		});
		await db.insert(workAttempts).values({
			id: "22222222-2222-4222-8222-222222222222",
			orgId: ORG_ID,
			workItemId,
			executorType: "tedi",
			executorId: "supplier-reviewer",
			attemptNumber: 1,
			startedAt: now,
			heartbeatAt: now,
		});
		await ada.report(report);
		const board = await ada.list({});
		expect(board.sessions).toHaveLength(2);
		const telemetry = board.sessions.find(
			(session) => session.harness === "tedi",
		)?.telemetry;
		expect(telemetry?.brief).toBe(brief);
		expect(board.counts.working).toBe(1);
		expect(board.counts.needs_you).toBe(1);
		expect(LaneTelemetryInputSchema.safeParse(telemetry).success).toBe(false);
	});

	it("rejects non-human principals", async () => {
		const { tediClient } = fixture();
		await expect(tediClient.report(report)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(tediClient.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

describe("stored session event owner read", () => {
	it("returns exact owner events, pagination and explicit missing UTC dates", async () => {
		const { ada, grace, otherTenant, db, sqlite, tediClient, operatorClient } =
			fixture();
		sqlite
			.prepare(
				"INSERT INTO organizations (id, name, slug) VALUES (?, 'Example', 'example')",
			)
			.run(ORG_ID);
		for (const [organizationId, userId, sourceAt, sourceKey, activity] of [
			[ORG_ID, "ada", "2026-10-25T12:00:00.000Z", "ada-old", null],
			[
				ORG_ID,
				"ada",
				"2026-10-26T12:00:00.000Z",
				"ada-new",
				"tool failure digest",
			],
			[ORG_ID, "grace", "2026-10-26T12:00:00.000Z", "grace", null],
			[OTHER_ORG_ID, "ada", "2026-10-26T12:00:00.000Z", "other-org", null],
		] as const)
			await recordAgentSessionEvents(db, {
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
						sourceKey,
						body: sourceKey,
						activity,
					},
				],
			});

		const first = await ada.listEvents({
			since: "2026-10-24T00:00:00.000Z",
			until: "2026-10-27T00:00:00.000Z",
			limit: 1,
		});
		expect(first.data).toHaveLength(1);
		expect(first.data[0]).toMatchObject({
			harness: "opencode",
			repository: "tedix",
			text: "ada-new",
			activity: "tool failure digest",
		});
		expect(first.data[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(first.coverage).toEqual({
			from: "2026-10-24T00:00:00.000Z",
			through: "2026-10-27T00:00:00.000Z",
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
		await db.insert(workAgentSessions).values({
			id: "ended-session",
			organizationId: ORG_ID,
			userId: scope.userId,
			harness: scope.harness,
			sessionKey: scope.sessionKey,
			state: "done",
			lastEventAt: scope.before,
			stateSince: scope.before,
		});
		const ownerEvents = and(
			eq(agentSessionEvents.organizationId, ORG_ID),
			eq(agentSessionEvents.userId, scope.userId),
		);
		await db
			.update(agentSessionEvents)
			.set({ status: "processed", processedAt: first.data[0]!.sourceAt })
			.where(ownerEvents);
		const copy = operatorClient(ORG_ID).copyCompletedSessionEvents;
		configureLogStore(db, { LOGS_DB_1: logsBinding });
		await expect(copy(scope)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		configureLogStore(db, { LOGS_DB: logsBinding });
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
			{ body: "ada-old", activity: null },
			{
				id: first.data[0]!.id,
				body: "ada-new",
				activity: "tool failure digest",
			},
		]);
		await expect(copy(scope)).resolves.toEqual(copied);
		await expect(
			copy({ ...scope, afterSequence: archive[0]!.sequence }),
		).resolves.toEqual({ verifiedRows: 1, nextAfterSequence: null });
		expect(await readArchive()).toEqual(archive);
		const range = { since: first.coverage.from, until: first.coverage.through };
		expect(await ada.listEvents({ ...range, limit: 1 })).toEqual(first);
		const nextPage = { ...range, cursor: first.nextCursor!, limit: 1 };
		const secondBeforeRetirement = await ada.listEvents(nextPage);
		// Exercise an archive-only row in the fixture; the pilot retains core rows.
		await db
			.delete(agentSessionEvents)
			.where(and(ownerEvents, eq(agentSessionEvents.sourceKey, "ada-old")));
		expect(
			(await otherTenant.listEvents(range)).data.map(({ text }) => text),
		).toEqual(["other-org"]);
		const second = await ada.listEvents(nextPage);
		expect(second.data).toEqual(secondBeforeRetirement.data);
		expect(second.data.map((event) => event.text)).toEqual(["ada-old"]);
		expect(second.nextCursor).toBeNull();
		expect(
			(
				await grace.listEvents({
					since: "2026-10-24T00:00:00.000Z",
					until: "2026-10-27T00:00:00.000Z",
				})
			).data.map((event) => event.text),
		).toEqual(["grace"]);
		await expect(
			tediClient.listEvents({
				since: "2026-10-24T00:00:00.000Z",
				until: "2026-10-27T00:00:00.000Z",
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringMatching(/workItemId.*attemptId/),
		});
	});

	it("lets a Check runner read only sessions linked to the Work it checks", async () => {
		const { db, sqlite, tediClient } = fixture();
		sqlite
			.prepare(
				"INSERT INTO organizations (id, name, slug) VALUES (?, 'Example', 'example')",
			)
			.run(ORG_ID);
		const now = new Date().toISOString();
		const checked = "33333333-3333-4333-8333-333333333331";
		const check = "33333333-3333-4333-8333-333333333332";
		const unrelated = "33333333-3333-4333-8333-333333333333";
		const attemptId = "44444444-4444-4444-8444-444444444441";
		for (const [id, reviewOfWorkItemId] of [
			[checked, null],
			[check, checked],
			[unrelated, null],
		] as const)
			await db.insert(workItems).values({
				admissionSpecRevision: "test",
				id,
				orgId: ORG_ID,
				title: id,
				reviewOfWorkItemId,
				createdAt: now,
			});
		await db.insert(workAttempts).values([
			{
				id: "44444444-4444-4444-8444-444444444442",
				orgId: ORG_ID,
				workItemId: checked,
				executorType: "external_agent",
				executorId: "coder",
				executorSessionId: "coder-session",
				externalSessionKey: "claude-code:coder-host",
				runtimeState: "finished",
				outcome: "succeeded",
				finishedAt: now,
				attemptNumber: 1,
				startedAt: now,
				heartbeatAt: now,
			},
			{
				id: "44444444-4444-4444-8444-444444444443",
				orgId: ORG_ID,
				workItemId: checked,
				executorType: "external_agent",
				executorId: "second-coder",
				executorSessionId: "second-coder-session",
				externalSessionKey: "codex:grace-host",
				runtimeState: "finished",
				outcome: "succeeded",
				finishedAt: now,
				attemptNumber: 2,
				startedAt: now,
				heartbeatAt: now,
			},
			{
				id: attemptId,
				orgId: ORG_ID,
				workItemId: check,
				executorType: "external_agent",
				executorId: "checker",
				executorSessionId: "checker-session",
				externalSessionKey: "claude-code:checker-host",
				admissionId: "admission-check",
				runtimeState: "running",
				attemptNumber: 1,
				startedAt: now,
				heartbeatAt: now,
				expiresAt: new Date(Date.now() + 600_000).toISOString(),
			},
		]);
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
				await db.insert(workAgentSessions).values({
					id: `session-${harness}-${sessionKey}`,
					organizationId: ORG_ID,
					userId,
					harness,
					sessionKey,
					workItemId,
					state: "done",
					lastEventAt: now,
					stateSince: now,
				});
			await recordAgentSessionEvents(db, {
				organizationId: ORG_ID,
				userId,
				now,
				events: [
					{
						kind: "turn",
						harness,
						sessionKey,
						repository: "tedix",
						sourceAt: now,
						sourceKey: `${harness}:${sessionKey}`,
						body: `${harness}:${sessionKey}`,
						activity: null,
					},
				],
			});
		}
		const agent = {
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
		} as unknown as NonNullable<Awaited<ReturnType<typeof runner.agent>>>;
		runner.agent.mockResolvedValue(agent);
		const read = (input: { workItemId?: string; attemptId?: string }) =>
			tediClient.listEvents({
				since: new Date(Date.now() - 3_600_000).toISOString(),
				...input,
			});

		const page = await read({ workItemId: check, attemptId });
		expect(page.data.map(({ text }) => text).sort()).toEqual([
			"claude-code:coder-host",
			"codex:grace-host",
		]);
		expect(page.coverage.days.map((day) => day.eventCount)).toEqual([2]);
		const missing = await read({ workItemId: check }).catch((e) => e);
		expect(missing).toMatchObject({ code: "BAD_REQUEST" });
		expect(missing.message).toContain("only one was given");
		const stale = await read({ workItemId: unrelated, attemptId }).catch(
			(e) => e,
		);
		expect(stale).toMatchObject({ code: "FORBIDDEN" });
		expect(stale.message).toContain(`Attempt ${attemptId}`);
		expect(stale.message).toContain("not the caller's active Attempt");
		const unadmittedId = "44444444-4444-4444-8444-444444444445";
		await db.insert(workAttempts).values({
			id: unadmittedId,
			orgId: ORG_ID,
			workItemId: unrelated,
			executorType: "external_agent",
			executorId: "checker",
			executorSessionId: "checker-session",
			externalSessionKey: "claude-code:checker-host",
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: now,
			heartbeatAt: now,
			expiresAt: new Date(Date.now() + 600_000).toISOString(),
		});
		const unadmitted = await read({
			workItemId: unrelated,
			attemptId: unadmittedId,
		}).catch((e) => e);
		expect(unadmitted).toMatchObject({ code: "FORBIDDEN" });
		expect(unadmitted.message).toContain(`Attempt ${unadmittedId}`);
		expect(unadmitted.message).toContain("no admission");
		runner.agent.mockResolvedValue(null);
		const unverified = await read({ workItemId: check, attemptId }).catch(
			(e) => e,
		);
		expect(unverified).toMatchObject({ code: "FORBIDDEN" });
		expect(unverified.message).toContain(`Attempt ${attemptId}`);
		expect(unverified.message).toContain("not a verified external agent");
		expect(
			new Set([missing, stale, unadmitted, unverified].map((e) => e.message))
				.size,
		).toBe(4);
	});
});

describe("Attention composition", () => {
	it("keeps layouts private and rejects stale concurrent edits", async () => {
		const { ada, grace, tediClient } = fixture();
		expect((await ada.getAttentionLayout({})).revision).toBe(0);
		const layout = {
			...DEFAULT_ATTENTION_LAYOUT,
			focusToday: "Search",
			hiddenColumns: ["done" as const],
		};
		expect(
			(await ada.updateAttentionLayout({ layout, expectedRevision: 0 }))
				.revision,
		).toBe(1);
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
		const { ada, grace } = fixture();
		expect((await ada.visitAttention({})).previousVisitAt).toBeNull();
		expect((await ada.visitAttention({})).previousVisitAt).toMatch(/^20/);
		expect((await grace.visitAttention({})).previousVisitAt).toBeNull();
	});
});

it("scopes the embedded view to linked projects and checks workspace visibility", async () => {
	const { ada, grace, sqlite } = fixture();
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(osWorkspaces).values({
		id: "workspace-example",
		organizationId: ORG_ID,
		name: "Supply",
		visibility: "private",
		ownerUserId: "ada-sub",
		createdByKind: "user",
		createdById: "ada-sub",
	});
	for (const id of ["supply", "other"]) {
		await db.insert(projects).values({
			id,
			orgId: ORG_ID,
			name: id,
			key: id,
			createdAt: new Date().toISOString(),
		});
		await db.insert(workItems).values({
			admissionSpecRevision: "test",
			id: `item-${id}`,
			orgId: ORG_ID,
			title: id,
			projectId: id,
			disposition: "accepted",
			createdAt: new Date().toISOString(),
		});
	}
	await db.insert(osWorkspaceProjects).values({
		id: "link-example",
		organizationId: ORG_ID,
		workspaceId: "workspace-example",
		projectId: "supply",
		createdByKind: "user",
		createdById: "ada-sub",
	});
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
	const result = await ada.attention({
		workspaceId: "workspace-example",
		utcOffsetMinutes: 0,
	});
	expect(result.projects.map((p) => p.id)).toEqual(["supply"]);
	expect(result.cards.map((c) => c.title)).toEqual(["supply"]);
	expect(result.unfiled).toEqual([]);
	expect(result.stalls?.map((s) => s.scopeId)).toEqual(["supply"]);
	await expect(
		grace.attention({ workspaceId: "workspace-example", utcOffsetMinutes: 0 }),
	).rejects.toThrow();
});

it("lets an active personal tedi edit only its owner's layout and rejects a revoked owner", async () => {
	const { ada, grace, tediClient, sqlite } = fixture();
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(tedis).values({
		id: "55555555-5555-4555-8555-555555555555",
		organizationId: ORG_ID,
		name: "Personal helper",
		slug: "personal-helper",
		scope: "personal",
		ownerUserId: "ada-sub",
		status: "active",
	});
	await db.insert(organizationMembers).values({
		id: "member-ada",
		organizationId: ORG_ID,
		userId: "ada",
		descopeUserId: "ada-sub",
		email: "ada@example.test",
		status: "active",
		role: "member",
	});
	expect((await tediClient.getAttentionLayout({})).revision).toBe(0);
	await tediClient.updateAttentionLayout({
		expectedRevision: 0,
		layout: { ...DEFAULT_ATTENTION_LAYOUT, focusToday: "Supply" },
	});
	expect((await ada.getAttentionLayout({})).layout.focusToday).toBe("Supply");
	expect((await grace.getAttentionLayout({})).layout.focusToday).toBe("");
	await db.delete(organizationMembers);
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

it("backfilling an old unfinished lane does not claim fresh activity", async () => {
	const { ada } = fixture();
	const observedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
	const result = await ada.report({
		...report,
		state: "working",
		telemetry: {
			executor: "codex",
			model: null,
			provider: null,
			reasoningEffort: null,
			brief: "Fix a fictional widget",
			startedAt: observedAt,
			heartbeatAt: observedAt,
			finishedAt: null,
			outcome: null,
			finalMessage: "",
			tools: {},
			usage: null,
			shas: [],
			workItems: [],
			corrections: [],
			source: "import",
		},
	});
	expect(result.session.lastEventAt).toBe(observedAt);
	expect(result.session.effectiveState).toBe("idle");
	expect(result.session.state).toBe("idle");
	const board = await ada.list({});
	expect(board.counts.working).toBe(0);
	expect(board.counts.idle).toBe(1);
	expect(board.sessions[0]).toMatchObject({
		state: "idle",
		effectiveState: "idle",
	});
});

it("uses the saved Attention timeout for rows and counts, then expires a silent session", async () => {
	const { ada, sqlite } = fixture();
	await ada.updateAttentionLayout({
		expectedRevision: 0,
		layout: { ...DEFAULT_ATTENTION_LAYOUT, sessionInactiveAfterMinutes: 10 },
	});
	await ada.report({ ...report, state: "working" });
	sqlite
		.prepare("UPDATE work_agent_sessions SET last_event_at = ?")
		.run(new Date(Date.now() - 6 * 60_000).toISOString());
	let board = await ada.list({});
	expect(board.counts.working).toBe(1);
	expect(board.sessions[0]).toMatchObject({
		state: "working",
		effectiveState: "working",
	});
	sqlite
		.prepare("UPDATE work_agent_sessions SET last_event_at = ?")
		.run(new Date(Date.now() - 11 * 60_000).toISOString());
	board = await ada.list({});
	expect(board.counts.working).toBe(0);
	expect(board.counts.idle).toBe(1);
	expect(board.sessions[0]).toMatchObject({
		state: "idle",
		effectiveState: "idle",
	});
});

it("keeps automatic container creation behind existing project permission and explicit owner opt-in", async () => {
	const { ada, owner, queued, tediClient } = fixture();
	await expect(ada.classifyRequests({ enabled: true })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		tediClient.classifyRequests({ enabled: true }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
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
	const { owner, ada, sqlite } = fixture();
	const id = "00000000-0000-4000-8000-000000000099";
	await expect(
		ada.classifyRequests({ enabled: false, intakeProjectId: id }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		owner.classifyRequests({ intakeProjectId: id }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(projects).values({
		id,
		orgId: "other-org",
		key: "INTAKE",
		name: "Intake",
		createdAt: "2026-10-10T10:00:00Z",
	});
	await expect(
		owner.classifyRequests({ intakeProjectId: id }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await db.update(projects).set({ orgId: ORG_ID });
	expect(
		await owner.classifyRequests({ enabled: false, intakeProjectId: id }),
	).toEqual({ queued: false, intakeProjectId: id });
});

it("reports fresh membership fences for an immediate filing pass without claiming it ran", async () => {
	const { owner, ada, queued, sqlite } = fixture();
	await expect(
		ada.classifyRequests({ enabled: true, runNow: true }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(await owner.classifyRequests({ enabled: true, runNow: true })).toEqual(
		{ queued: false, pass: { state: "inactive_owner" } },
	);
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(organizationMembers).values({
		id: "member-owner",
		organizationId: ORG_ID,
		userId: "owner",
		descopeUserId: "owner-sub",
		email: "owner@example.test",
		status: "active",
		role: "viewer",
	});
	expect(await owner.classifyRequests({ runNow: true })).toEqual({
		queued: false,
		pass: { state: "permission_denied" },
	});
	expect(queued).toHaveLength(0);
});

it("returns an immediate empty pass and surfaces storage failures instead of reporting queue success", async () => {
	const { owner, queued, sqlite } = fixture();
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(organizationMembers).values({
		id: "member-owner",
		organizationId: ORG_ID,
		userId: "owner",
		descopeUserId: "owner-sub",
		email: "owner@example.test",
		status: "active",
		role: "owner",
	});
	expect(await owner.classifyRequests({ enabled: true, runNow: true })).toEqual(
		{ queued: false, pass: { state: "processed", pending: 0 } },
	);
	sqlite.exec("DROP TABLE projects");
	await expect(owner.classifyRequests({ runNow: true })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
		message: "no such table: projects",
	});
	expect(queued).toHaveLength(0);
});

it("keeps OpenCode reports private to the reporting user", async () => {
	const { ada, grace } = fixture();
	const input = {
		...report,
		harness: "opencode" as const,
		sessionKey: "ses_ea08bec38ffeGv2rruD2pzxAuC",
	};
	const saved = await ada.report(input);
	expect(saved.session.harness).toBe("opencode");
	expect((await ada.list({})).sessions).toHaveLength(1);
	expect((await grace.list({})).sessions).toEqual([]);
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
		const { ada, grace, otherTenant, tediClient } = fixture();
		const first = observation();
		await ada.report({ ...report, observation: first });
		await ada.report({
			...report,
			observation: {
				...first,
				id: crypto.randomUUID(),
				trigger: "UserPromptSubmit",
			},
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
		const { ada, sqlite } = fixture();
		await ada.report({ ...report, state: "done", observation: observation() });
		let page = await ada.listOperations({});
		expect(page.rows).toHaveLength(1);
		expect(page.canonical).toEqual([]);
		sqlite
			.prepare(
				"UPDATE user_configs SET value=json_set(value, '$.rows[0].at', '2000-01-01T00:00:00.000Z') WHERE namespace='office.operations.v1'",
			)
			.run();
		page = await ada.listOperations({});
		expect(page.rows).toEqual([]);
	});
	it("projects only canonical receipt metadata, isolates recipients, and preserves automatic Work closure provenance", async () => {
		const { ada, grace, db, sqlite } = fixture();
		const now = new Date().toISOString();
		const workItemId = "33333333-3333-4333-8333-333333333333";
		const requestId = "44444444-4444-4444-8444-444444444444";
		const responseId = "55555555-5555-4555-8555-555555555555";
		const attemptId = "66666666-6666-4666-8666-666666666666";
		await db.insert(workItems).values({
			admissionSpecRevision: "test",
			id: workItemId,
			orgId: ORG_ID,
			title: "Private test result",
			disposition: "completed",
			createdAt: now,
			updatedAt: now,
			completedAt: now,
		});
		await ada.report({ ...report, workItemId });
		await db.insert(workAttempts).values({
			id: attemptId,
			workItemId,
			orgId: ORG_ID,
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "agent-session",
			externalSessionKey: report.sessionKey,
			runtimeState: "finished",
			outcome: "succeeded",
			attemptNumber: 1,
			startedAt: now,
			heartbeatAt: now,
			finishedAt: now,
			summary: "secret-result-note",
		});
		await db.insert(workEvents).values({
			id: "closure",
			orgId: ORG_ID,
			workItemId,
			eventType: "work.completed",
			actorType: "system",
			actorId: "tedix",
			actorSessionId: null,
			occurredAt: now,
		});
		await db.insert(organizationMembers).values({
			id: "member-ada",
			organizationId: ORG_ID,
			userId: "ada",
			descopeUserId: "ada-sub",
			email: "ada@example.test",
			status: "active",
		});
		sqlite.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','${ORG_ID}','agent','Agent','oauth_client','client-1','user','ada');
			INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('agent-session','${ORG_ID}','agent','${report.sessionKey}','${report.harness}','fixture','fixture','fixture','fixture','explicit','${now}','${now}');`);
		await db.insert(workInteractions).values({
			id: requestId,
			orgId: ORG_ID,
			workItemId,
			kind: "question",
			subject: "secret-subject",
			prompt: "secret-prompt",
			creatorType: "external_agent",
			creatorId: "agent",
			creatorSessionId: "agent-session",
			creatorExternalSessionKey: report.sessionKey,
			targetType: "user",
			targetId: "ada",
			createdAt: now,
			metadata: { sessionId: report.sessionKey, host: report.harness },
		});
		await db.insert(workInteractionResponses).values({
			id: responseId,
			orgId: ORG_ID,
			interactionId: requestId,
			resolvedRequestVersion: 2,
			resolutionFence: "fence",
			responderType: "user",
			responderId: "ada",
			body: "secret-answer",
			responseKind: "answer",
			resolvesRequest: true,
			respondedAt: now,
		});
		await db.insert(workInteractionDeliveries).values({
			orgId: ORG_ID,
			responseId,
			interactionId: requestId,
			deliveredAt: now,
			deliveredVia: "hook",
			acknowledgedAt: null,
			updatedAt: now,
		});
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
			sessionKey: report.sessionKey,
		});
		for (const text of [
			"secret-result-note",
			"secret-subject",
			"secret-prompt",
			"secret-answer",
		])
			expect(JSON.stringify(page)).not.toContain(text);
		expect((await grace.listOperations({})).canonical).toEqual([]);
		const acknowledgedAt = new Date(Date.parse(now) + 1000).toISOString();
		await db.update(workInteractionDeliveries).set({ acknowledgedAt });
		const acknowledged = await ada.listOperations({});
		expect(
			acknowledged.canonical
				.filter((row) => row.source === "reply")
				.map((row) => row.stage)
				.sort(),
		).toEqual(["acknowledged", "delivered", "queued", "saved"]);
		expect(
			acknowledged.canonical.find((row) => row.stage === "delivered")?.at,
		).toBe(acknowledgedAt);
		await db.update(workInteractionDeliveries).set({ deliveredVia: "handoff" });
		const handoff = await ada.listOperations({});
		expect(
			handoff.canonical
				.filter((row) => row.source === "reply")
				.map((row) => row.stage)
				.sort(),
		).toEqual(["handed_off", "saved"]);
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
