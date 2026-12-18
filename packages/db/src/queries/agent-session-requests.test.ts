import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { createDbQueryClient } from "../query-client";
import {
	agentSessionRequests,
	agentSessionEvents,
} from "../schema/agent-session-requests";
import { createD1Facade } from "../test/d1-facade";
import { createMemoryEventBodies } from "../test/memory-event-bodies";
import {
	listAgentSessionRequests,
	listAgentSessionRequestProjects,
	recordAgentSessionEvents,
	recordAgentSessionRequests,
	type RecordAgentSessionEventsParams,
} from "./agent-session-requests";
import {
	listAgentSessionActivity,
	listAgentSessionActivityCoverage,
	getAgentSessionActivitySnapshot,
	getPreviousAgentSessionTurn,
	listRecentAgentSessionTurns,
	getAgentSessionRequestPrompts,
	updateAgentSessionRequests,
} from "./agent-session-turn-reads";
import {
	retryFailedAgentSessionEvents,
	rebuildFailedAgentSession,
} from "./agent-session-retry";
import {
	listPendingAgentSessionEvents,
	listPendingAgentSessionEventOwners,
	claimAgentSessionEvent,
	settleAgentSessionEvent,
} from "./agent-session-event-queue";
import {
	getAgentSessionLessonReflection,
	recordAgentSessionLessonReflection,
	hasAgentSessionLessonCoverage,
	recordAgentSessionLessonCoverage,
} from "./agent-session-reflections";

const ORG = "org-example";
const eventBodies = createMemoryEventBodies();
const USER = "user-ada";
const OTHER_USER = "user-grace";
const T0 = "2026-10-06T10:00:00.000Z";
const T1 = "2026-10-06T10:05:00.000Z";

type Db = ReturnType<typeof fixture>;
type EventInput = RecordAgentSessionEventsParams["events"][number];

function fixture() {
	return createDbQueryClient(
		createD1Facade(createMigratedSqlite({ foreignKeys: false })),
	);
}

function record(
	db: Db,
	overrides: Partial<Parameters<typeof recordAgentSessionRequests>[1]> = {},
) {
	return recordAgentSessionRequests(db, {
		organizationId: ORG,
		eventBodies,
		userId: USER,
		harness: "claude-code",
		sessionKey: "session-1",
		repository: "example/app",
		sourceAt: T0,
		sourceKey: "message-1",
		requests: [
			{ kind: "request", text: "Add a dark mode toggle" },
			{ kind: "question", text: "Why does the build take four minutes?" },
		],
		now: T0,
		...overrides,
	});
}

function list(
	db: Db,
	options: Partial<Parameters<typeof listAgentSessionRequests>[1]> = {},
) {
	return listAgentSessionRequests(db, {
		organizationId: ORG,
		eventBodies,
		userId: USER,
		...options,
	});
}

function addEvents(
	db: Db,
	events: Array<Partial<EventInput> & { sourceKey: string }>,
	{ organizationId = ORG, userId = USER, now = T0 } = {},
) {
	return recordAgentSessionEvents(db, {
		eventBodies,
		organizationId,
		userId,
		now,
		events: events.map((event) => ({
			harness: "claude-code",
			sessionKey: "session-1",
			repository: null,
			kind: "turn",
			body: event.sourceKey,
			activity: null,
			sourceAt: T0,
			...event,
		})),
	});
}

function pending(
	db: Db,
	options: Partial<Parameters<typeof listPendingAgentSessionEvents>[1]> = {},
) {
	return listPendingAgentSessionEvents(db, {
		organizationId: ORG,
		eventBodies,
		userId: USER,
		now: T1,
		limit: 10,
		...options,
	});
}

function setEvents(
	db: Db,
	sourceKey: string,
	values: Partial<typeof agentSessionEvents.$inferInsert>,
) {
	return db
		.update(agentSessionEvents)
		.set(values)
		.where(eq(agentSessionEvents.sourceKey, sourceKey));
}

describe("agent session request ledger", () => {
	it("isolates lesson receipts by organization, owner, harness, session, event and input", async () => {
		const db = fixture();
		await addEvents(db, [
			{ sourceKey: "event-1", body: "saved upload", activity: "Failed upload" },
		]);
		const [event] = await db.select().from(agentSessionEvents);
		const scope = {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			harness: "claude-code" as const,
			sessionKey: "session-1",
			id: event!.id,
			inputKey: "exact-input",
		};
		await recordAgentSessionLessonReflection(db, {
			...scope,
			response: '{"lessons":[]}',
		});
		await recordAgentSessionLessonCoverage(db, scope);
		const covered = (override = {}) =>
			hasAgentSessionLessonCoverage(db, {
				...scope,
				ids: [scope.id],
				...override,
			});
		expect(await covered()).toBe(true);
		expect(await covered({ ids: [] })).toBe(false);
		expect(await covered({ inputKey: "changed-input" })).toBe(false);
		for (const override of [
			{ organizationId: "other-org" },
			{ userId: OTHER_USER },
			{ harness: "codex" as const },
			{ sessionKey: "other-session" },
			{ id: "other-event" },
		]) {
			expect(
				await covered({ ...override, ids: [override.id ?? scope.id] }),
			).toBe(false);
			await recordAgentSessionLessonCoverage(db, {
				...scope,
				...override,
				inputKey: "wrong-owner",
			});
			expect(await covered()).toBe(true);
			expect(
				await getAgentSessionLessonReflection(db, { ...scope, ...override }),
			).toBeNull();
			await recordAgentSessionLessonReflection(db, {
				...scope,
				...override,
				response: "wrong-owner",
			});
			expect(await getAgentSessionLessonReflection(db, scope)).toBe(
				'{"lessons":[]}',
			);
		}
		expect(
			await getAgentSessionLessonReflection(db, {
				...scope,
				inputKey: "changed-input",
			}),
		).toBeNull();
	});

	it("amends only the signed-in owner's request without answering it", async () => {
		const db = fixture();
		const [row] = await record(db);
		const amend = (userId: string, evidence: string | null) =>
			updateAgentSessionRequests(db, {
				organizationId: ORG,
				eventBodies,
				userId,
				updates: [
					{
						id: row!.id,
						status: "waiting_on_user",
						text: "Import the remaining fictional notes?",
						evidence,
					},
				],
				now: T1,
			});
		await amend(OTHER_USER, null);
		const before = await list(db);
		expect(before.find((item) => item.id === row!.id)?.text).toBe(
			"Add a dark mode toggle",
		);
		await amend(USER, "9 already imported");
		const after = await list(db);
		expect(after.find((item) => item.id === row!.id)).toMatchObject({
			text: "Import the remaining fictional notes?",
			status: "waiting_on_user",
			evidence: "9 already imported",
		});
	});

	it("records each request once per message, never visible to another person", async () => {
		const db = fixture();
		expect(await record(db)).toHaveLength(2);
		expect(await record(db)).toHaveLength(0);
		await record(db, {
			sourceKey: "message-2",
			requests: [{ kind: "ask", text: "Approve the README publication" }],
		});
		expect((await list(db)).map((row) => [row.kind, row.status])).toEqual([
			["request", "open"],
			["question", "open"],
			["ask", "waiting_on_user"],
		]);
		expect(await list(db, { userId: OTHER_USER })).toEqual([]);
	});

	it("reads the projects of the listed rows only, for their owner", async () => {
		const db = fixture();
		const [first, second] = await record(db);
		await db
			.update(agentSessionRequests)
			.set({ projectId: "project-docs" })
			.where(eq(agentSessionRequests.id, second!.id));
		const ids = [first!.id, second!.id, first!.id];
		const projects = (userId: string) =>
			listAgentSessionRequestProjects(db, {
				organizationId: ORG,
				eventBodies,
				userId,
				ids,
			});
		expect(await projects(USER)).toEqual(
			expect.arrayContaining([
				{ id: first!.id, projectId: null },
				{ id: second!.id, projectId: "project-docs" },
			]),
		);
		expect(await projects(OTHER_USER)).toEqual([]);
	});

	it("reads newest first and filters by status-change time before limiting", async () => {
		const db = fixture();
		const old = (await record(db))[0]!;
		await record(db, {
			sourceKey: "message-2",
			sourceAt: T1,
			requests: [{ kind: "request", text: "Newer but unchanged" }],
		});
		const newest = { limit: 1, newestFirst: true };
		expect((await list(db, newest)).map((row) => row.text)).toEqual([
			"Newer but unchanged",
		]);
		await updateAgentSessionRequests(db, {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			updates: [{ id: old.id, status: "done", evidence: "Verified result" }],
			now: "2026-10-07T00:00:00.000Z",
		});
		const rows = await list(db, {
			...newest,
			changedSince: "2026-10-07T00:00:00.000Z",
		});
		expect(rows.map((row) => row.id)).toEqual([old.id]);
	});

	it("filters by status and session", async () => {
		const db = fixture();
		const [first] = await record(db);
		await record(db, { sessionKey: "session-2", sourceKey: "message-2" });
		await updateAgentSessionRequests(db, {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			updates: [{ id: first!.id, status: "done", evidence: "abc1234" }],
			now: T1,
		});
		const open = await list(db, {
			statuses: ["open"],
			harness: "claude-code",
			sessionKey: "session-1",
		});
		expect(open.map((row) => row.text)).toEqual([
			"Why does the build take four minutes?",
		]);
		const [done] = await list(db, { statuses: ["done"] });
		expect(done).toMatchObject({ evidence: "abc1234", statusChangedAt: T1 });
	});
});

it("reads the preceding turn only from the same owner, harness and session, before the user reply", async () => {
	const db = fixture();
	const T4 = "2026-10-06T10:04:00.000Z";
	const between = "2026-10-06T10:04:40.000Z";
	for (const [organizationId, userId, sessionKey, harness, kind, at, body] of [
		[ORG, USER, "chat-a", "claude-code", "turn", T0, "Older question."],
		[
			ORG,
			USER,
			"chat-a",
			"claude-code",
			"turn",
			T4,
			"Choose option one or two.",
		],
		[ORG, USER, "chat-a", "claude-code", "turn", T1, "Future result."],
		[
			ORG,
			USER,
			"chat-a",
			"claude-code",
			"prompt",
			"2026-10-06T10:04:30.000Z",
			"User prompt is not agent context.",
		],
		["org-other", USER, "chat-a", "claude-code", "turn", between, "Other org."],
		[
			ORG,
			OTHER_USER,
			"chat-a",
			"claude-code",
			"turn",
			between,
			"Other person.",
		],
		[ORG, USER, "chat-b", "claude-code", "turn", between, "Other chat."],
		[ORG, USER, "chat-a", "codex", "turn", between, "Other harness."],
	] as const)
		await addEvents(
			db,
			[{ sessionKey, harness, kind, sourceAt: at, body, sourceKey: body }],
			{ organizationId, userId, now: at },
		);
	const read = {
		organizationId: ORG,
		eventBodies,
		userId: USER,
		harness: "claude-code" as const,
		sessionKey: "chat-a",
		before: T1,
	};
	expect(await getPreviousAgentSessionTurn(db, read)).toBe(
		"Choose option one or two.",
	);
	expect(
		await getPreviousAgentSessionTurn(db, { ...read, kind: "prompt" }),
	).toBe("User prompt is not agent context.");
	expect(
		await getPreviousAgentSessionTurn(db, { ...read, before: T0 }),
	).toBeNull();
	expect(await listRecentAgentSessionTurns(db, read)).toEqual([
		{
			id: expect.any(String),
			body: "Older question.",
			activity: null,
			sourceAt: T0,
		},
		{
			id: expect.any(String),
			body: "Choose option one or two.",
			activity: null,
			sourceAt: T4,
		},
	]);
});

it("retries only the owner's exact failed events and preserves their source", async () => {
	const db = fixture();
	const put = (
		organizationId: string,
		userId: string,
		sourceKey: string,
		sessionKey: string,
		sourceAt = T0,
	) =>
		addEvents(
			db,
			[{ sessionKey, sourceAt, sourceKey, body: "Original redacted source" }],
			{ organizationId, userId },
		);
	await put(ORG, USER, "failed", "chat-a");
	await put(ORG, OTHER_USER, "failed", "chat-a");
	await put("org-other", USER, "failed", "chat-a");
	await setEvents(db, "failed", { status: "failed", attempts: 3 });
	await put(ORG, USER, "done", "other-chat", T1);
	await put(ORG, OTHER_USER, "foreign-later", "chat-a", T1);
	for (const key of ["done", "foreign-later"])
		await setEvents(db, key, { status: "processed", attempts: 1 });
	await put(ORG, USER, "pending", "pending-chat");
	expect(
		await retryFailedAgentSessionEvents(db, {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			sourceKeys: ["failed", "done", "pending"],
		}),
	).toBe(1);
	const all = await db.select().from(agentSessionEvents);
	const own = (r: (typeof all)[number]) =>
		r.organizationId === ORG && r.userId === USER;
	const retried = all.find((r) => own(r) && r.sourceKey === "failed")!;
	expect(retried).toMatchObject({ status: "pending", attempts: 0 });
	expect((await eventBodies.read(retried, retried.bodyR2Key!)).body).toBe(
		"Original redacted source",
	);
	expect(
		all
			.filter((r) => r.sourceKey === "failed" && !own(r))
			.map((r) => [r.status, r.attempts]),
	).toEqual([
		["failed", 3],
		["failed", 3],
	]);
	expect(all.find((r) => r.sourceKey === "done")).toMatchObject({
		status: "processed",
		attempts: 1,
	});
	expect(all.find((r) => r.sourceKey === "pending")).toMatchObject({
		status: "pending",
		attempts: 0,
	});
});

it("refuses to rewind past a later processed or leased event in that session", async () => {
	const db = fixture();
	await addEvents(
		db,
		[T0, T1].map((sourceAt, i) => ({ sourceAt, sourceKey: `event-${i}` })),
	);
	await setEvents(db, "event-0", { status: "failed", attempts: 3 });
	await setEvents(db, "event-1", { status: "processed" });
	const retry = () =>
		retryFailedAgentSessionEvents(db, {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			sourceKeys: ["event-0"],
		});
	expect(await retry()).toBe(0);
	await setEvents(db, "event-1", { status: "pending", claimedAt: T1 });
	expect(await retry()).toBe(0);
	await setEvents(db, "event-1", { claimedAt: null });
	expect(await retry()).toBe(1);
});

it("recovers original prompts without later goals or another owner's events", async () => {
	const db = fixture();
	const original = "Review the authentication integration and report findings.";
	for (const [organizationId, userId, sessionKey, harness, sourceAt, body] of [
		[ORG, USER, "session-1", "claude-code", T0, original],
		[ORG, USER, "session-1", "claude-code", T1, "Now implement and deploy."],
		["org-other", USER, "session-1", "claude-code", T0, "Other org"],
		[ORG, OTHER_USER, "session-1", "claude-code", T0, "Other owner"],
		[ORG, USER, "session-other", "claude-code", T0, "Other session"],
		[ORG, USER, "session-1", "codex", T0, "Other harness"],
	] as const)
		await addEvents(
			db,
			[
				{
					sessionKey,
					harness,
					sourceAt,
					body,
					kind: "prompt",
					sourceKey: body,
				},
			],
			{ organizationId, userId, now: sourceAt },
		);
	// 55 rows also spans several multi-row INSERT chunks.
	const requests = Array.from({ length: 55 }, (_, i) => ({
		kind: "request" as const,
		text: `Review item ${i}`,
	}));
	const own = await record(db, { requests });
	expect(own).toHaveLength(55);
	const other = await record(db, { userId: OTHER_USER });
	const prompts = (ids: string[]) =>
		getAgentSessionRequestPrompts(db, {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			ids,
		});
	const found = await prompts([...own, ...other].map((row) => row.id));
	expect(found).toHaveLength(55);
	expect(found.every((row) => row.message === original)).toBe(true);
	expect(await prompts([])).toEqual([]);
});

for (const store of ["d1", "postgres"] as const)
	it(`scopes and paginates ${store} activity across late backfills with daily coverage`, async () => {
		let db: Db;
		if (store === "d1") {
			db = createDbQueryClient(createD1Facade(createMigratedSqlite()));
		} else {
			const fixture = await createPGliteFacade();
			db = fixture.db;
			onTestFinished(fixture.close);
			for (const migration of readMigrationFiles({
				migrationsFolder: fileURLToPath(
					new URL("../../drizzle-pg", import.meta.url),
				),
			}))
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		}
		await db
			.insert(coreTable(db, organizations))
			.values([ORG, "other-org"].map((id) => ({ id, name: id, slug: id })));
		const events = coreTable(db, agentSessionEvents);
		const owner = { organizationId: ORG, userId: USER, eventBodies };
		const snapshot = () => getAgentSessionActivitySnapshot(db, owner);
		const add = (
			sourceKey: string,
			sourceAt: string,
			options: Parameters<typeof addEvents>[2] = {},
			activity: string | null = null,
		) =>
			addEvents(
				db,
				[
					{
						harness: "codex",
						sessionKey: "chat",
						sourceKey,
						sourceAt,
						activity,
					},
				],
				{ now: T1, ...options },
			);
		const activity = (
			options: Partial<Parameters<typeof listAgentSessionActivity>[1]> & {
				snapshotId: number;
			},
		) =>
			listAgentSessionActivity(db, {
				...owner,
				since: "2026-10-06T00:00:00.000Z",
				until: T1,
				...options,
			});
		const coverage = (snapshotId: number) =>
			listAgentSessionActivityCoverage(db, {
				...owner,
				since: "2026-10-05T00:00:00.000Z",
				until: "2026-10-07T00:00:00.000Z",
				snapshotId,
			});
		expect(await snapshot()).toBe(0);
		await add("old", T0);
		await add("own", T1);
		await add("own-same-time", T1, {}, "second digest");
		await add("other-user", T1, { userId: OTHER_USER });
		await add("other-org", T1, { organizationId: "other-org" });
		const snapshotId = await snapshot();
		const first = await activity({ snapshotId, limit: 1 });
		expect(first.data).toHaveLength(1);
		expect(first.data[0]).not.toHaveProperty("userId");
		expect(first.nextCursor).not.toBeNull();
		await add("late-backfill", "2026-10-06T10:04:30Z", {
			now: "2026-10-06T10:10:00Z",
		});
		const second = await activity({
			snapshotId,
			cursor: first.nextCursor!,
			limit: 2,
		});
		expect(
			[...first.data, ...second.data].map((row) => row.body).sort(),
		).toEqual(["old", "own", "own-same-time"]);
		expect(second.nextCursor).toBeNull();
		await db
			.update(events)
			.set({ activity: null, status: "processed" })
			.where(eq(events.sourceKey, "own-same-time"));
		const freshSnapshotId = await snapshot();
		expect(
			await activity({ snapshotId: freshSnapshotId, limit: 10 }),
		).toMatchObject({
			data: expect.arrayContaining([
				expect.objectContaining({
					body: "late-backfill",
					sourceAt: "2026-10-06T10:04:30.000Z",
				}),
			]),
		});
		expect(await coverage(snapshotId)).toEqual([
			{ date: "2026-10-06", eventCount: 3, activityDigestCount: 1 },
		]);
		expect(await coverage(freshSnapshotId)).toEqual([
			{ date: "2026-10-06", eventCount: 4, activityDigestCount: 1 },
		]);
		await expect(
			db
				.update(events)
				.set({ sequence: sql`${events.sequence} + 100` })
				.where(eq(events.sourceKey, "late-backfill")),
		).rejects.toThrow();
		expect(await snapshot()).toBe(freshSnapshotId);
		await db.delete(events).where(eq(events.sourceKey, "late-backfill"));
		await add("after-deletion", T0);
		expect(await snapshot()).toBeGreaterThan(freshSnapshotId);
		expect(
			(
				await activity({
					snapshotId: freshSnapshotId,
					since: "2026-10-05T00:00:00.000Z",
				})
			).data
				.map((row) => row.body)
				.sort(),
		).toEqual(["old", "own", "own-same-time"]);
		expect(
			await activity({
				snapshotId,
				since: T1,
				until: "2026-10-07T00:00:00.000Z",
			}),
		).toEqual({ data: [], nextCursor: null });
	});

for (const requestCount of [0, 1])
	it(`rebuilds a failed owner session atomically with ${requestCount} derived rows`, async () => {
		const db = fixture();
		for (const [organizationId, userId, sessionKey] of [
			[ORG, USER, "session-1"],
			[ORG, OTHER_USER, "session-1"],
			["org-other", USER, "session-1"],
			[ORG, USER, "other-session"],
		] as const) {
			await addEvents(
				db,
				[T0, T1].map((sourceAt, i) => ({
					sessionKey,
					body: "Immutable source",
					sourceAt,
					sourceKey: `${organizationId}/${userId}/${sessionKey}-${i}`,
				})),
				{ organizationId, userId },
			);
			if (requestCount)
				await record(db, {
					organizationId,
					userId,
					sessionKey,
					sourceKey: `request-${sessionKey}`,
					requests: [{ kind: "request", text: "Keep this outcome" }],
				});
		}
		await db
			.update(agentSessionEvents)
			.set({ status: "failed", attempts: 3 })
			.where(eq(agentSessionEvents.sourceAt, T0));
		const before = await db.select().from(agentSessionEvents);
		const options = {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			harness: "claude-code" as const,
			sessionKey: "session-1",
			expectedEvents: 2,
			expectedRequests: requestCount,
		};
		expect((await pending(db)).map((event) => event.sessionKey).sort()).toEqual(
			["other-session", "session-1"],
		);
		for (const mismatch of [
			{ expectedEvents: 3 },
			{ expectedRequests: requestCount + 1 },
			{ userId: "missing-user" },
		])
			expect(
				await rebuildFailedAgentSession(db, { ...options, ...mismatch }),
			).toBe(0);
		expect(await db.select().from(agentSessionEvents)).toEqual(before);
		const target = `${ORG}/${USER}/session-1-1`;
		await setEvents(db, target, { status: "processed", claimedAt: T1 });
		expect(await rebuildFailedAgentSession(db, options)).toBe(0);
		expect((await db.select().from(agentSessionRequests)).length).toBe(
			requestCount * 4,
		);
		await setEvents(db, target, { claimedAt: null });
		expect(await rebuildFailedAgentSession(db, options)).toBe(2);
		const after = await db.select().from(agentSessionEvents);
		for (const e of before) {
			const actual = after.find((r) => r.id === e.id)!;
			if (
				e.organizationId === ORG &&
				e.userId === USER &&
				e.sessionKey === "session-1"
			)
				expect(actual).toEqual({
					...e,
					status: "pending",
					attempts: 0,
					claimedAt: null,
					processedAt: null,
				});
			else expect(actual).toEqual(e);
		}
		expect((await db.select().from(agentSessionRequests)).length).toBe(
			requestCount * 3,
		);
		expect(await rebuildFailedAgentSession(db, options)).toBe(0);
	});

it("unblocks a session only after bounded retries, retaining the failed event", async () => {
	const db = fixture();
	const owner = { organizationId: ORG, userId: USER };
	await addEvents(
		db,
		[T0, T1].map((sourceAt, index) => ({
			harness: "codex" as const,
			sessionKey: "poison-session",
			kind: "prompt" as const,
			body: index ? "Later request" : "Poison event retained for audit",
			sourceAt,
			sourceKey: `poison-${index}`,
		})),
	);
	const all = await db.select().from(agentSessionEvents);
	const first = all.find((event) => event.sourceAt === T0)!;
	const second = all.find((event) => event.sourceAt === T1)!;
	const list = () => pending(db);
	const claim = (id: string) =>
		claimAgentSessionEvent(db, { ...owner, id, now: T1 });
	const owners = (now = T1) => listPendingAgentSessionEventOwners(db, now);
	for (let attempt = 1; attempt <= 3; attempt++) {
		expect((await list()).map((event) => event.id)).toEqual([first.id]);
		expect(await claim(second.id)).toBe(false);
		expect(await claim(first.id)).toBe(true);
		expect(await list()).toEqual([]);
		await settleAgentSessionEvent(db, {
			...owner,
			id: first.id,
			now: T1,
			processed: false,
		});
	}
	const terminal = {
		...first,
		status: "failed",
		attempts: 3,
		processedAt: T1,
	};
	// A terminal failure is retried by the sweep only after an hour's rest.
	expect(await owners()).toEqual([owner]);
	await setEvents(db, second.sourceKey, { status: "processed" });
	expect(await owners()).toEqual([]);
	await setEvents(db, second.sourceKey, { status: "failed", processedAt: T1 });
	expect(await owners()).toEqual([]);
	expect(await owners("2026-10-06T11:05:00.000Z")).toEqual([owner]);
	expect(await owners("2026-10-09T10:06:00.000Z")).toEqual([]);
	await setEvents(db, second.sourceKey, {
		status: "pending",
		processedAt: null,
	});
	expect((await list()).map((event) => event.id)).toEqual([second.id]);
	expect(await claim(first.id)).toBe(false);
	expect(await claim(second.id)).toBe(true);
	expect(
		await retryFailedAgentSessionEvents(db, {
			...owner,
			sourceKeys: [first.sourceKey],
		}),
	).toBe(0);
	await settleAgentSessionEvent(db, {
		...owner,
		id: second.id,
		now: T1,
		processed: true,
	});
	expect(await list()).toEqual([]);
	const final = await db.select().from(agentSessionEvents);
	expect(final).toHaveLength(2);
	expect(final).toEqual(
		expect.arrayContaining([
			terminal,
			{ ...second, status: "processed", attempts: 1, processedAt: T1 },
		]),
	);
});

it("seeks past terminal failures but not pending retries or fresh leases in deep backlogs", async () => {
	const db = fixture();
	for (const sessionKey of ["failed", "leased", "ready"])
		await addEvents(
			db,
			Array.from({ length: sessionKey === "ready" ? 2 : 1000 }, (_, i) => ({
				harness: "codex" as const,
				sessionKey,
				kind: "prompt" as const,
				sourceAt: new Date(Date.parse(T0) + i * 1000).toISOString(),
				sourceKey: `${sessionKey}-${i}`,
			})),
		);
	const all = await db.select().from(agentSessionEvents);
	const head = (sessionKey: string) =>
		all.find((e) => e.sessionKey === sessionKey && e.sourceAt === T0)!;
	await setEvents(db, "failed-0", { status: "failed", attempts: 3 });
	expect(
		await claimAgentSessionEvent(db, {
			organizationId: ORG,
			eventBodies,
			userId: USER,
			id: head("leased").id,
			now: T1,
		}),
	).toBe(true);
	expect((await pending(db)).map((e) => e.id)).toEqual([
		head("ready").id,
		all.find((e) => e.sourceKey === "failed-1")!.id,
	]);
	expect(await listPendingAgentSessionEventOwners(db, T1)).toEqual([
		{ organizationId: ORG, userId: USER },
	]);
	expect(await pending(db, { userId: OTHER_USER })).toEqual([]);
	expect(
		(await pending(db, { now: "2026-10-06T10:08:00.000Z" }))
			.map((e) => e.sessionKey)
			.sort(),
	).toEqual(["failed", "leased", "ready"]);
	expect(await db.select().from(agentSessionEvents)).toHaveLength(2002);
});

it("recovers distinct owners across organizations while excluding fresh leases and processed history", async () => {
	const db = fixture();
	for (const [organizationId, userId, status, claimedAt] of [
		["org-a", "user-a", "pending", null],
		["org-a", "user-b", "pending", T1],
		["org-b", "user-a", "processed", null],
		["org-b", "user-b", "pending", T0],
	] as const) {
		const sourceKey = `${organizationId}/${userId}`;
		await addEvents(db, [{ harness: "codex", kind: "prompt", sourceKey }], {
			organizationId,
			userId,
		});
		await setEvents(db, sourceKey, { status, claimedAt });
	}
	expect(await listPendingAgentSessionEventOwners(db, T1)).toEqual([
		{ organizationId: "org-a", userId: "user-a" },
		{ organizationId: "org-b", userId: "user-b" },
	]);
});

it("bounds recursive seeks by owner and session and predecessor reads by source time", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const queries: string[] = [];
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare: (query) => {
				queries.push(query);
			},
		}),
	);
	for (const organizationId of [ORG, "org-other"])
		for (const userId of [USER, OTHER_USER])
			for (const harness of ["claude-code", "codex"] as const)
				for (const sessionKey of ["first", "last"])
					await addEvents(
						db,
						Array.from({ length: 100 }, (_, i) => ({
							harness,
							sessionKey,
							kind: "prompt" as const,
							sourceAt: new Date(Date.parse(T0) + i * 1000).toISOString(),
							sourceKey: `${harness}-${sessionKey}-${i}`,
						})),
						{ organizationId, userId },
					);
	queries.length = 0;
	const owner = { organizationId: ORG, userId: USER };
	const heads = await pending(db);
	expect(heads.map((e) => `${e.harness}/${e.sessionKey}`).sort()).toEqual([
		"claude-code/first",
		"claude-code/last",
		"codex/first",
		"codex/last",
	]);
	expect(heads.every((e) => e.sourceAt === T0)).toBe(true);
	await claimAgentSessionEvent(db, { ...owner, id: heads[0]!.id, now: T1 });
	expect(await listPendingAgentSessionEventOwners(db, T1)).toHaveLength(4);
	const plan = (query: string) =>
		sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...Array.from(query.matchAll(/\?/g), () => ""))
			.map((row) => String(row.detail))
			.join("\n");
	const predecessor =
		"earlier_session_event USING COVERING INDEX idx_agent_session_events_pending_heads (organization_id=? AND user_id=? AND status=? AND harness=? AND session_key=? AND source_at<?)";
	const listing = plan(queries[0]!);
	expect(listing).toContain(
		"idx_agent_session_events_pending_heads (organization_id=? AND user_id=? AND status=? AND harness=? AND session_key>?",
	);
	expect(listing).toContain(predecessor);
	expect(plan(queries[1]!)).toContain(predecessor);
	expect(plan(queries[2]!)).toContain("organization_id=? AND user_id>?");
});

it("preserves sparse D1 insertion watermarks during the sequence migration", () => {
	const migration = new URL(
		"../../drizzle/20261126222945_agent-session-event-sequence/migration.sql",
		import.meta.url,
	);
	const sqlite = createMigratedSqlite({
		beforeMigration: "20261126222945_agent-session-event-sequence",
	});
	sqlite.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-sequence', 'Sequence', 'sequence')",
	);
	const insert = sqlite.prepare(
		"INSERT INTO agent_session_events (rowid, id, organization_id, user_id, harness, session_key, kind, body, source_at, source_key, status) VALUES (?, ?, 'org-sequence', 'user', 'codex', 'chat', 'turn', 'body', '2026-11-20T00:00:00.000Z', ?, 'pending')",
	);
	insert.run(41, "first", "first");
	insert.run(93, "second", "second");
	sqlite.exec(readFileSync(migration, "utf8"));
	expect(
		sqlite
			.prepare(
				"SELECT id, sequence FROM agent_session_events ORDER BY sequence",
			)
			.all(),
	).toEqual([
		{ id: "first", sequence: 41 },
		{ id: "second", sequence: 93 },
	]);
	expect(() =>
		sqlite.exec(
			"UPDATE agent_session_events SET rowid = 10 WHERE id = 'first'",
		),
	).toThrow("immutable");
});
