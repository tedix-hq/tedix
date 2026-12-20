import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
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
const owner = { organizationId: ORG, userId: USER };
const session = { harness: "claude-code", sessionKey: "session-1" } as const;
const otherScopes = {
	"other-org": { organizationId: "other-org" },
	"other-user": { userId: OTHER_USER },
	"other-harness": { harness: "codex" },
	"other-session": { sessionKey: "other-session" },
} as const;

type Db = DbQueryClient;
type EventInput = RecordAgentSessionEventsParams["events"][number];

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'org-example', 'org-example'), ('other-org', 'other-org', 'other-org'), ('org-other', 'org-other', 'org-other'), ('org-a', 'org-a', 'org-a'), ('org-b', 'org-b', 'org-b');
		INSERT INTO projects (id, org_id, key, name, created_at) VALUES ('project-docs', 'org-example', 'DOCS', 'Docs', '2026-10-06T10:00:00.000Z');
	`);
	return db;
}

function record(
	db: Db,
	overrides: Partial<Parameters<typeof recordAgentSessionRequests>[1]> = {},
) {
	return recordAgentSessionRequests(db, {
		...owner,
		...session,
		eventBodies,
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
		...owner,
		eventBodies,
		...options,
	});
}

function addEvents(
	db: Db,
	events: Array<Partial<EventInput> & { sourceKey: string }>,
	overrides: Partial<typeof owner & { now: string }> = {},
) {
	return recordAgentSessionEvents(db, {
		...owner,
		eventBodies,
		now: T0,
		...overrides,
		events: events.map((event) => ({
			...session,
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
		...owner,
		eventBodies,
		now: T1,
		limit: 10,
		...options,
	});
}

function updateRequests(
	db: Db,
	updates: Parameters<typeof updateAgentSessionRequests>[1]["updates"],
	overrides: Partial<typeof owner & { now: string }> = {},
) {
	return updateAgentSessionRequests(db, {
		...owner,
		eventBodies,
		updates,
		now: T1,
		...overrides,
	});
}

async function addOutOfScopeEvents(
	db: Db,
	kind: EventInput["kind"],
	sourceAt: string,
) {
	for (const [sourceKey, scope] of Object.entries(otherScopes)) {
		const { organizationId, userId, harness, sessionKey } = {
			...owner,
			...session,
			...scope,
		};
		await addEvents(db, [{ sourceKey, kind, sourceAt, harness, sessionKey }], {
			organizationId,
			userId,
		});
	}
}

function setEvents(
	db: Db,
	sourceKey: string,
	values: Partial<typeof agentSessionEvents.$inferInsert>,
) {
	return db
		.update(coreTable(db, agentSessionEvents))
		.set(values)
		.where(eq(coreTable(db, agentSessionEvents).sourceKey, sourceKey));
}

describe("agent session request ledger", () => {
	it("isolates lesson receipts by organization, owner, harness, session, event and input", async () => {
		const db = await fixture();
		await addEvents(db, [{ sourceKey: "event-1" }]);
		const [event] = await db.select().from(coreTable(db, agentSessionEvents));
		const scope = {
			...owner,
			...session,
			eventBodies,
			id: event!.id,
			inputKey: "exact-input",
		};
		await recordAgentSessionLessonReflection(db, {
			...scope,
			response: '{"lessons":[]}',
		});
		await recordAgentSessionLessonCoverage(db, scope);
		const covered = (
			override: Partial<
				Parameters<typeof hasAgentSessionLessonCoverage>[1]
			> = {},
		) =>
			hasAgentSessionLessonCoverage(db, {
				...scope,
				ids: [scope.id],
				...override,
			});
		expect(await covered()).toBe(true);
		expect(await covered({ ids: [] })).toBe(false);
		expect(await covered({ inputKey: "changed-input" })).toBe(false);
		expect(await covered({ ids: ["other-event"] })).toBe(false);
		for (const override of [
			...Object.values(otherScopes),
			{ id: "other-event" },
		]) {
			if (!("id" in override)) expect(await covered(override)).toBe(false);
			expect(
				await getAgentSessionLessonReflection(db, { ...scope, ...override }),
			).toBeNull();
			await recordAgentSessionLessonReflection(db, {
				...scope,
				...override,
				response: "wrong-owner",
			});
		}
		expect(await getAgentSessionLessonReflection(db, scope)).toBe(
			'{"lessons":[]}',
		);
		expect(
			await getAgentSessionLessonReflection(db, {
				...scope,
				inputKey: "changed-input",
			}),
		).toBeNull();
	});

	it("batches request amendments only for the signed-in owner", async () => {
		const db = await fixture();
		const [request, question] = await record(db);
		const amendment = {
			id: request!.id,
			text: "Import the remaining fictional notes?",
			status: "waiting_on_user" as const,
			evidence: "9 already imported",
		};
		const resolution = {
			id: question!.id,
			status: "done" as const,
			evidence: null,
		};
		const updates = [amendment, resolution];
		await updateRequests(db, updates, { userId: OTHER_USER });
		await updateRequests(db, updates, { organizationId: "other-org" });
		expect(await list(db)).toEqual([request, question]);

		await updateRequests(db, updates);
		expect(await list(db)).toMatchObject(updates);
	});

	it("records each request once per message, never visible to another person", async () => {
		const db = await fixture();
		await record(db);
		expect(await record(db)).toEqual([]);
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
		expect(await list(db, { organizationId: "other-org" })).toEqual([]);
	});

	it("reads the projects of the listed rows only, for their owner", async () => {
		const db = await fixture();
		const [, second] = await record(db);
		await db
			.update(coreTable(db, agentSessionRequests))
			.set({ projectId: "project-docs" })
			.where(eq(coreTable(db, agentSessionRequests).id, second!.id));
		const projects = (userId: string) =>
			listAgentSessionRequestProjects(db, {
				organizationId: ORG,
				eventBodies,
				userId,
				ids: [second!.id, second!.id],
			});
		expect(await projects(USER)).toEqual([
			{ id: second!.id, projectId: "project-docs" },
		]);
		expect(await projects(OTHER_USER)).toEqual([]);
	});

	it("reads newest first and filters by status-change time before limiting", async () => {
		const db = await fixture();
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
		const changedSince = "2026-10-07T00:00:00.000Z";
		await updateRequests(db, [{ id: old.id, status: "done", evidence: null }], {
			now: changedSince,
		});
		const rows = await list(db, {
			...newest,
			changedSince,
		});
		expect(rows.map((row) => row.id)).toEqual([old.id]);
	});

	it("filters by status and session", async () => {
		const db = await fixture();
		const [first] = await record(db);
		await record(db, { sessionKey: "session-2", sourceKey: "message-2" });
		await updateRequests(db, [
			{ id: first!.id, status: "done", evidence: null },
		]);
		const open = await list(db, {
			statuses: ["open"],
			...session,
		});
		expect(open.map((row) => row.text)).toEqual([
			"Why does the build take four minutes?",
		]);
	});
});

it("reads the preceding turn only from the same owner, harness and session, before the user reply", async () => {
	const db = await fixture();
	const latest = "2026-10-06T10:04:00.000Z";
	await addEvents(db, [
		{ sourceKey: "Older question." },
		{ sourceKey: "Choose option one or two.", sourceAt: latest },
		{ sourceKey: "At reply cutoff.", sourceAt: T1 },
		{
			sourceKey: "User prompt.",
			kind: "prompt",
			sourceAt: "2026-10-06T10:04:30.000Z",
		},
	]);
	await addOutOfScopeEvents(db, "turn", "2026-10-06T10:04:40.000Z");
	const read = {
		...owner,
		...session,
		eventBodies,
		before: T1,
	};
	expect(await getPreviousAgentSessionTurn(db, read)).toBe(
		"Choose option one or two.",
	);
	expect(
		await getPreviousAgentSessionTurn(db, { ...read, kind: "prompt" }),
	).toBe("User prompt.");
	expect(
		(await listRecentAgentSessionTurns(db, read)).map((turn) => turn.body),
	).toEqual(["Older question.", "Choose option one or two."]);
});

it("retries only the owner's exact failed events and preserves their source", async () => {
	const db = await fixture();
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
	const all = await db.select().from(coreTable(db, agentSessionEvents));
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
	const db = await fixture();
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
	const db = await fixture();
	const original = "Review the integration and report findings.";
	await addEvents(db, [
		{ sourceKey: "a-original", body: original, kind: "prompt" },
		{ sourceKey: "later", kind: "prompt", sourceAt: T1 },
	]);
	await addOutOfScopeEvents(db, "prompt", T0);
	// Cross D1's insert and prompt lookup limits.
	const requests = Array.from({ length: 55 }, (_, i) => ({
		kind: "request" as const,
		text: `Review item ${i}`,
	}));
	const own = await record(db, { requests });
	expect(own).toHaveLength(55);
	const other = await record(db, { userId: OTHER_USER });
	const found = await getAgentSessionRequestPrompts(db, {
		...owner,
		eventBodies,
		ids: [...own, ...other].map((row) => row.id),
	});
	expect(found.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
		own
			.map(({ id }) => ({ id, message: original }))
			.sort((a, b) => a.id.localeCompare(b.id)),
	);
});

for (const store of ["d1", "postgres"] as const)
	it(`scopes and paginates ${store} activity across late backfills with daily coverage`, async () => {
		let db: Db;
		if (store === "d1") {
			db = createDbQueryClient(createD1Facade(createMigratedSqlite()));
		} else {
			const fixture = await createMigratedPostgres();
			db = fixture.db;
			onTestFinished(fixture.close);
		}
		await db
			.insert(coreTable(db, organizations))
			.values([ORG, "other-org"].map((id) => ({ id, name: id, slug: id })));
		const events = coreTable(db, agentSessionEvents);
		const reader = { ...owner, eventBodies };
		const snapshot = () => getAgentSessionActivitySnapshot(db, reader);
		const dayStart = "2026-10-06T00:00:00.000Z";
		const dayEnd = "2026-10-07T00:00:00.000Z";
		const activity = (
			options: Partial<Parameters<typeof listAgentSessionActivity>[1]> & {
				snapshotId: number;
			},
		) =>
			listAgentSessionActivity(db, {
				...reader,
				since: dayStart,
				until: T1,
				...options,
			});
		const coverage = (snapshotId: number) =>
			listAgentSessionActivityCoverage(db, {
				...reader,
				since: dayStart,
				until: dayEnd,
				snapshotId,
			});
		await addEvents(db, [
			{ sourceKey: "old" },
			{ sourceKey: "own", sourceAt: T1 },
			{ sourceKey: "own-same-time", sourceAt: T1, activity: "second digest" },
		]);
		await addEvents(db, [{ sourceKey: "other-user", sourceAt: T1 }], {
			userId: OTHER_USER,
		});
		await addEvents(db, [{ sourceKey: "other-org", sourceAt: T1 }], {
			organizationId: "other-org",
		});
		const snapshotId = await snapshot();
		const first = await activity({ snapshotId, limit: 1 });
		expect(first.data).toHaveLength(1);
		expect(first.data[0]).not.toHaveProperty("userId");
		await addEvents(
			db,
			[{ sourceKey: "late-backfill", sourceAt: "2026-10-06T10:04:30Z" }],
			{
				now: "2026-10-06T10:10:00Z",
			},
		);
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
		await db.delete(events).where(eq(events.sourceKey, "late-backfill"));
		await addEvents(db, [{ sourceKey: "after-deletion" }]);
		expect(
			(await activity({ snapshotId: freshSnapshotId })).data
				.map((row) => row.body)
				.sort(),
		).toEqual(["old", "own", "own-same-time"]);
		expect(
			await activity({
				snapshotId,
				since: T1,
				until: dayEnd,
			}),
		).toEqual({ data: [], nextCursor: null });
	});

it("rebuilds only the failed owner session and leaves both tables intact if the batch is refused", async () => {
	const db = await fixture();
	await addEvents(db, [
		{ sourceKey: "failed" },
		{ sourceKey: "later", sourceAt: T1 },
	]);
	await addOutOfScopeEvents(db, "turn", T0);
	await setEvents(db, "failed", {
		status: "failed",
		attempts: 3,
		processedAt: T0,
	});
	await setEvents(db, "later", {
		status: "processed",
		attempts: 1,
		processedAt: T1,
		claimedAt: T1,
	});
	const derived = await record(db);
	for (const [sourceKey, scope] of Object.entries(otherScopes))
		await record(db, { ...scope, sourceKey });
	const readEvents = () =>
		db
			.select()
			.from(coreTable(db, agentSessionEvents))
			.orderBy(coreTable(db, agentSessionEvents).sourceKey);
	const readRequests = () =>
		db
			.select()
			.from(coreTable(db, agentSessionRequests))
			.orderBy(coreTable(db, agentSessionRequests).sourceKey);
	const beforeRequests = await readRequests();
	const options = {
		...owner,
		...session,
		expectedEvents: 2,
		expectedRequests: derived.length,
	};
	const rebuild = (override: Partial<typeof options> = {}) =>
		rebuildFailedAgentSession(db, { ...options, ...override });

	const leasedEvents = await readEvents();
	expect(await rebuild()).toBe(0);
	expect(await readEvents()).toEqual(leasedEvents);
	expect(await readRequests()).toEqual(beforeRequests);

	await setEvents(db, "later", { claimedAt: null });
	const beforeEvents = await readEvents();
	expect(await rebuild({ expectedEvents: 3 })).toBe(0);
	expect(await rebuild({ expectedRequests: 0 })).toBe(0);
	expect(await readEvents()).toEqual(beforeEvents);
	expect(await readRequests()).toEqual(beforeRequests);

	expect(await rebuild()).toBe(2);
	expect(await readEvents()).toEqual(
		beforeEvents.map((event) =>
			event.sourceKey === "failed" || event.sourceKey === "later"
				? { ...event, status: "pending", attempts: 0, processedAt: null }
				: event,
		),
	);
	expect(await readRequests()).toEqual(
		beforeRequests.filter(
			(request) => !derived.some(({ id }) => id === request.id),
		),
	);
});

it("replays a failed event when there are no derived requests to delete", async () => {
	const db = await fixture();
	await addEvents(db, [{ sourceKey: "failed" }]);
	await setEvents(db, "failed", { status: "failed", attempts: 3 });
	const options = {
		...owner,
		...session,
		expectedEvents: 1,
		expectedRequests: 0,
	};
	expect(await rebuildFailedAgentSession(db, options)).toBe(1);
	expect(await rebuildFailedAgentSession(db, options)).toBe(0);
});

it("unblocks a session only after bounded retries, retaining the failed event", async () => {
	const db = await fixture();
	await addEvents(db, [
		{ sourceKey: "poison", body: "Poison event retained for audit" },
		{ sourceKey: "successor", sourceAt: T1 },
	]);
	const [first, second] = await db
		.select()
		.from(coreTable(db, agentSessionEvents))
		.orderBy(coreTable(db, agentSessionEvents).sourceAt);
	const claim = (id: string) =>
		claimAgentSessionEvent(db, { ...owner, id, now: T1 });
	const owners = (now = T1) => listPendingAgentSessionEventOwners(db, now);
	expect(await claim(second!.id)).toBe(false);
	for (let attempt = 1; attempt <= 3; attempt++) {
		expect((await pending(db)).map((event) => event.id)).toEqual([first!.id]);
		expect(await claim(first!.id)).toBe(true);
		await settleAgentSessionEvent(db, {
			...owner,
			id: first!.id,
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
	expect((await pending(db)).map((event) => event.id)).toEqual([second!.id]);
	expect(await claim(first!.id)).toBe(false);
	// A terminal failure is retried by the sweep only after an hour's rest.
	await setEvents(db, second!.sourceKey, { status: "failed", processedAt: T1 });
	expect(await owners()).toEqual([]);
	expect(await owners("2026-10-06T11:05:00.000Z")).toEqual([owner]);
	expect(await owners("2026-10-09T10:06:00.000Z")).toEqual([]);
	await setEvents(db, second!.sourceKey, {
		status: "pending",
		processedAt: null,
	});
	expect(await claim(second!.id)).toBe(true);
	await settleAgentSessionEvent(db, {
		...owner,
		id: second!.id,
		now: T1,
		processed: true,
	});
	expect(await pending(db)).toEqual([]);
	expect(
		await db
			.select()
			.from(coreTable(db, agentSessionEvents))
			.orderBy(coreTable(db, agentSessionEvents).sourceAt),
	).toEqual([
		terminal,
		{ ...second, status: "processed", attempts: 1, processedAt: T1 },
	]);
});

it("seeks past terminal failures but not pending retries or fresh leases in deep backlogs", async () => {
	const db = await fixture();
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
	await addEvents(db, [{ sourceKey: "other-harness", sessionKey: "ready" }]);
	await addEvents(db, [{ sourceKey: "other-user" }], { userId: OTHER_USER });
	await addEvents(db, [{ sourceKey: "other-org" }], {
		organizationId: "other-org",
	});
	const [leased] = await db
		.select()
		.from(coreTable(db, agentSessionEvents))
		.where(eq(coreTable(db, agentSessionEvents).sourceKey, "leased-0"));
	await setEvents(db, "failed-0", { status: "failed", attempts: 3 });
	expect(
		await claimAgentSessionEvent(db, { ...owner, id: leased!.id, now: T1 }),
	).toBe(true);
	const ready = (await pending(db)).map((event) => event.sourceKey);
	expect(ready.slice(0, 2).sort()).toEqual(["other-harness", "ready-0"]);
	expect(ready.slice(2)).toEqual(["failed-1"]);
	expect(
		(await pending(db, { now: "2026-10-06T10:08:00.000Z" }))
			.map((e) => e.sourceKey)
			.sort(),
	).toEqual(["failed-1", "leased-0", "other-harness", "ready-0"]);
});

it("recovers distinct owners across organizations while excluding fresh leases and processed history", async () => {
	const db = await fixture();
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
	await addEvents(db, [{ sourceKey: "head" }]);
	queries.length = 0;
	const [head] = await pending(db);
	await claimAgentSessionEvent(db, { ...owner, id: head!.id, now: T1 });
	await listPendingAgentSessionEventOwners(db, T1);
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
