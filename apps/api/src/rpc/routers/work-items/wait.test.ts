import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	workEvents,
	workAttemptMessages,
	workItemComments,
} from "@tedix/db/schema/work-items";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import {
	workInteractions,
	workInteractionResponses,
} from "@tedix/db/schema/work-factory";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	item: vi.fn(),
	detail: vi.fn(),
	answers: vi.fn(),
	reads: 0,
	afterRead: undefined as undefined | (() => Promise<void>),
}));
vi.mock("@tedix/db/queries/work-items/wait", async (original) => {
	const real =
		await original<typeof import("@tedix/db/queries/work-items/wait")>();
	return {
		readWorkWaitPage: async (
			...args: Parameters<typeof real.readWorkWaitPage>
		) => {
			mocks.reads++;
			const page = await real.readWorkWaitPage(...args);
			const hook = mocks.afterRead;
			mocks.afterRead = undefined;
			await hook?.();
			return page;
		},
	};
});
vi.mock("@tedix/db/queries/work-items/crud", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/work-items/crud")>()),
	getWorkItemById: mocks.item,
}));
vi.mock("../work-interactions", async () => {
	const { os } = await import("@orpc/server");
	return {
		getProcedure: os.handler(() => mocks.detail()),
		listUndeliveredProcedure: os.handler(() => mocks.answers()),
	};
});
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	installCoreChangeSink,
	noteWorkItemChange,
} from "@tedix/db/core-store/work-change";
import { waitProcedure } from "./wait";

const id = "11111111-1111-4111-8111-111111111111";
const orgId = "22222222-2222-4222-8222-222222222222";
let sqlite: DatabaseSync;
let context: BaseContext;
function client() {
	return createRouterClient({ wait: waitProcedure }, { context });
}
beforeEach(() => {
	sqlite = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
	sqlite.exec(`
		CREATE TABLE organizations (id TEXT PRIMARY KEY);
		CREATE TABLE work_items (id TEXT, org_id TEXT, UNIQUE(org_id,id));
		CREATE TABLE work_attempts (id TEXT PRIMARY KEY, org_id TEXT, work_item_id TEXT);
		CREATE TABLE work_cases (id TEXT, org_id TEXT, UNIQUE(org_id,id));
		CREATE TABLE projects (id TEXT, org_id TEXT, UNIQUE(org_id,id));
	`);
	sqlite.prepare("INSERT INTO organizations VALUES (?)").run(orgId);
	sqlite.prepare("INSERT INTO organizations VALUES (?)").run("other-org");
	for (const [item, org] of [
		[id, orgId],
		["other", orgId],
		[id, "other-org"],
	])
		sqlite.prepare("INSERT INTO work_items VALUES (?,?)").run(item, org);
	sqlite
		.prepare("INSERT INTO work_attempts VALUES ('attempt',?,?)")
		.run(orgId, id);
	sqlite.exec(
		schemaDdl(
			workEvents,
			workAttemptMessages,
			workItemComments,
			workInteractions,
			workInteractionResponses,
		),
	);
	context = {
		db: createDbClient(createD1Facade(sqlite)),
		env: {},
		headers: new Headers(),
		authType: "apikey",
		organizationId: orgId,
		apiKey: {
			id: "test-key",
			name: "reader",
			organizationId: orgId,
			scopes: ["mcp:work.read"],
		},
	} as BaseContext;
	mocks.item.mockResolvedValue({ id, orgId });
	mocks.reads = 0;
});
afterEach(() => {
	vi.useRealTimers();
	installCoreChangeSink();
	sqlite.close();
});
/**
 * Stands in for the MACHINE_CONNECTIONS objects: each subscription is a
 * socket, and an announcement messages every socket open for its name.
 */
function connectSignalHub() {
	const sockets = new Map<string, Set<EventTarget>>();
	context.env = {
		MACHINE_CONNECTIONS: {
			idFromName: (name: string) => name,
			get: (name: string) => ({
				fetch: async () => {
					const socket = Object.assign(new EventTarget(), {
						accept() {},
						close() {
							sockets.get(name)?.delete(socket);
						},
					});
					sockets.set(name, (sockets.get(name) ?? new Set()).add(socket));
					return { status: 101, webSocket: socket };
				},
			}),
		},
	} as unknown as BaseContext["env"];
	installCoreChangeSink((changes) => {
		for (const change of changes) {
			if ("workspaceId" in change) continue;
			for (const socket of sockets.get(
				`work-change:${change.orgId}:${change.workItemId}`,
			) ?? [])
				socket.dispatchEvent(new Event("message"));
		}
	});
}
/** A writer's scope: the write, its note, and the announcement once it settles. */
const write = (eventId: string) =>
	withCoreStore({}, async () => {
		event(eventId);
		noteWorkItemChange(orgId, id);
	});
function event(eventId: string, itemId = id, organization = orgId) {
	sqlite
		.prepare(
			"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES(?,?,?,'work.completed','user','person','{}','2026-11-20T12:00:00Z')",
		)
		.run(eventId, organization, itemId);
}
function response(responseId: string) {
	sqlite
		.prepare(
			"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,responded_at) VALUES(?,?,'question',1,'fence','user','person','Yes','answer','2026-11-20T12:00:00Z')",
		)
		.run(responseId, orgId);
}
it("one pending call wakes on an answer and its cursor does not replay it", async () => {
	vi.useFakeTimers();
	sqlite
		.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,target_type,target_id,creator_type,creator_id,created_at) VALUES('question',?,?,'question','Proceed?','Proceed?','user','person','user','person','2026-11-20T12:00:00Z')",
		)
		.run(orgId, id);
	let settled = false;
	const pending = client()
		.wait({ id, timeoutMs: 5000 })
		.then((result) => {
			settled = true;
			return result;
		});
	await vi.advanceTimersByTimeAsync(100);
	expect(settled).toBe(false);
	response("answer");
	await vi.advanceTimersByTimeAsync(1000);
	const result = await pending;
	expect(result).toMatchObject({
		reason: "changed",
		changes: [{ kind: "response", id: "answer", type: "answer" }],
	});
	expect(
		await client().wait({ id, cursor: result.cursor, timeoutMs: 0 }),
	).toMatchObject({ reason: "timeout", changes: [], cursor: result.cursor });
});
it("returns a clear timeout and a reusable cursor after the requested duration", async () => {
	vi.useFakeTimers();
	let settled = false;
	const pending = client()
		.wait({ id, timeoutMs: 1500 })
		.then((result) => {
			settled = true;
			return result;
		});
	await vi.advanceTimersByTimeAsync(1499);
	expect(settled).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	expect(await pending).toMatchObject({
		reason: "timeout",
		changes: [],
		cursor: { workItemId: id },
	});
});
it("pages all events and messages without skipping changes or crossing tenants", async () => {
	const baseline = await client().wait({ id, timeoutMs: 0 });
	for (let i = 0; i < 101; i++) event(`event-${i}`);
	event("other-task", "other");
	event("other-org", id, "other-org");
	sqlite
		.prepare(
			"INSERT INTO work_attempt_messages(id,org_id,work_item_id,attempt_id,kind,body,sender_type,sender_id,created_at) VALUES('message',?,?,'attempt','follow_up','Continue','user','person','2026-11-20T12:00:00Z')",
		)
		.run(orgId, id);
	const first = await client().wait({
		id,
		cursor: baseline.cursor,
		timeoutMs: 0,
	});
	expect(first.changes).toHaveLength(101);
	expect(first.changes.at(-1)).toEqual({
		kind: "message",
		id: "message",
		type: "follow_up",
	});
	const second = await client().wait({
		id,
		cursor: first.cursor,
		timeoutMs: 0,
	});
	expect(second.changes).toEqual([
		{ kind: "event", id: "event-100", type: "work.completed" },
	]);
});
it("refuses missing read scope, another organization and another task's cursor", async () => {
	context.apiKey!.scopes = ["mcp:work.write"];
	await expect(client().wait({ id, timeoutMs: 0 })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	context.apiKey!.scopes = ["mcp:work.read"];
	mocks.item.mockResolvedValueOnce({ id, orgId: "other-org" });
	await expect(client().wait({ id, timeoutMs: 0 })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		client().wait({
			id,
			timeoutMs: 0,
			cursor: { workItemId: orgId, event: 0, message: 0, response: 0 },
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
it("cancels a pending wait without continuing database reads", async () => {
	vi.useFakeTimers();
	const controller = new AbortController();
	const pending = client().wait(
		{ id, timeoutMs: 5000 },
		{ signal: controller.signal },
	);
	const rejection = expect(pending).rejects.toThrow("Cancelled");
	await vi.advanceTimersByTimeAsync(10);
	const reads = mocks.item.mock.calls.length;
	controller.abort(new Error("Cancelled"));
	await rejection;
	await vi.advanceTimersByTimeAsync(5000);
	expect(mocks.item.mock.calls.length).toBe(reads);
});

it("wakes on cancellation and expiry without an answer, and scopes the watched request to its Work", async () => {
	vi.useFakeTimers();
	const interactionId = "33333333-3333-4333-8333-333333333333";
	sqlite
		.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,target_type,target_id,creator_type,creator_id,created_at) VALUES(?,?,?,'question','Proceed?','Proceed?','user','person','user','person','2026-11-20T12:00:00Z')",
		)
		.run(interactionId, orgId, id);
	const baseline = await client().wait({ id, interactionId, timeoutMs: 0 });
	const pending = client().wait({
		id,
		interactionId,
		cursor: baseline.cursor,
		timeoutMs: 5000,
	});
	await vi.advanceTimersByTimeAsync(100);
	sqlite
		.prepare(
			"UPDATE work_interactions SET status='cancelled', version=version+1 WHERE id=?",
		)
		.run(interactionId);
	await vi.advanceTimersByTimeAsync(1000);
	expect(await pending).toMatchObject({
		reason: "changed",
		changes: [
			{ kind: "event", id: interactionId, type: "interaction.cancelled" },
		],
	});
	sqlite
		.prepare(
			"UPDATE work_interactions SET status='open', expires_at=? WHERE id=?",
		)
		.run(new Date(Date.now() + 1000).toISOString(), interactionId);
	const open = await client().wait({ id, interactionId, timeoutMs: 0 });
	const expiry = client().wait({
		id,
		interactionId,
		cursor: open.cursor,
		timeoutMs: 5000,
	});
	await vi.advanceTimersByTimeAsync(1000);
	expect(await expiry).toMatchObject({
		reason: "changed",
		changes: [
			{ kind: "event", id: interactionId, type: "interaction.expired" },
		],
	});
	sqlite
		.prepare("UPDATE work_interactions SET work_item_id='other' WHERE id=?")
		.run(interactionId);
	expect(
		await client().wait({ id, interactionId, timeoutMs: 0 }),
	).toMatchObject({ cursor: { interaction: null } });
});

it("the same wait wakes on an older session answer and preserves canonical access denial", async () => {
	vi.useFakeTimers();
	const interactionId = "33333333-3333-4333-8333-333333333333";
	const responseId = "44444444-4444-4444-8444-444444444444";
	mocks.detail.mockResolvedValue({
		request: {
			id: interactionId,
			version: 1,
			metadata: { sessionId: "session" },
		},
		effectiveState: "open",
		latestDraft: null,
	});
	mocks.answers.mockResolvedValue({ data: [] });
	const baseline = await client().wait({ interactionId, timeoutMs: 0 });
	const pending = client().wait({
		interactionId,
		cursor: baseline.cursor,
		timeoutMs: 5000,
	});
	await vi.advanceTimersByTimeAsync(100);
	mocks.answers.mockResolvedValue({ data: [{ responseId }] });
	await vi.advanceTimersByTimeAsync(1000);
	expect(await pending).toMatchObject({
		reason: "changed",
		changes: [{ kind: "response", id: responseId, type: "answer" }],
	});
	const { ORPCError } = await import("@orpc/server");
	mocks.detail.mockRejectedValueOnce(new ORPCError("FORBIDDEN"));
	await expect(
		client().wait({ interactionId, timeoutMs: 0 }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("a write that commits just after the wait's read still wakes it", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const baseline = await client().wait({ id, timeoutMs: 0 });
	mocks.reads = 0;
	// The read has taken its snapshot; the write lands before the wait sleeps.
	mocks.afterRead = () => write("late");
	let settled = false;
	const pending = client()
		.wait({ id, cursor: baseline.cursor, timeoutMs: 20_000 })
		.then((result) => {
			settled = true;
			return result;
		});
	await vi.advanceTimersByTimeAsync(10);
	expect(settled).toBe(true);
	expect(await pending).toMatchObject({
		reason: "changed",
		changes: [{ kind: "event", id: "late" }],
	});
	expect(mocks.reads).toBe(2);
});
it("a subscribed wait wakes on a write and otherwise reads every 10 s", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const baseline = await client().wait({ id, timeoutMs: 0 });
	mocks.reads = 0;
	const pending = client().wait({
		id,
		cursor: baseline.cursor,
		timeoutMs: 25_000,
	});
	await vi.advanceTimersByTimeAsync(5_000);
	await write("woken");
	const woken = await pending;
	expect(woken.changes).toEqual([
		{ kind: "event", id: "woken", type: "work.completed" },
	]);
	expect(mocks.reads).toBe(2);
	mocks.reads = 0;
	const idle = client().wait({ id, cursor: woken.cursor, timeoutMs: 25_000 });
	await vi.advanceTimersByTimeAsync(25_000);
	expect(await idle).toMatchObject({ reason: "timeout", changes: [] });
	// Reads at 0, 10 and 20 s; none at the deadline.
	expect(mocks.reads).toBe(3);
});
it("a write from a Worker that does not announce is seen within 10 s", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const baseline = await client().wait({ id, timeoutMs: 0 });
	let settled = false;
	const pending = client()
		.wait({ id, cursor: baseline.cursor, timeoutMs: 25_000 })
		.then((result) => {
			settled = true;
			return result;
		});
	await vi.advanceTimersByTimeAsync(1_000);
	event("unannounced");
	await vi.advanceTimersByTimeAsync(8_999);
	expect(settled).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	expect(await pending).toMatchObject({
		reason: "changed",
		changes: [{ kind: "event", id: "unannounced" }],
	});
});

it("wakes on a committed comment while the writer's scope is still running", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const baseline = await client().wait({ id, timeoutMs: 0 });
	const pending = client().wait({
		id,
		cursor: baseline.cursor,
		timeoutMs: 5_000,
	});
	await vi.advanceTimersByTimeAsync(0);
	await withCoreStore({}, async () => {
		await addWorkItemComment(context.db, {
			id: "comment-1",
			orgId,
			workItemId: id,
			authorType: "user",
			authorId: "person",
			body: "A committed comment",
			createdAt: new Date().toISOString(),
			recordActivity: true,
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.reads).toBe(3);
	});
	expect(await pending).toMatchObject({
		reason: "changed",
		changes: [{ kind: "event", id: "comment-1", type: "comment" }],
	});
});
