import { createRouterClient, ORPCError } from "@orpc/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedUnchecked,
} from "../../../../test/core-postgres";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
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
vi.mock("../work-interactions", async () => {
	const { os } = await import("@orpc/server");
	return {
		getProcedure: os.handler(() => mocks.detail()),
	};
});
vi.mock("../work-interactions-delivery", async () => {
	const { os } = await import("@orpc/server");
	return {
		listUndeliveredProcedure: os
			.$context<BaseContext>()
			.handler(async ({ input }) => {
				const { requestId } = input as { requestId?: string };
				const { data } = await mocks.answers();
				return {
					data: data.filter(
						(answer: { requestId: string }) =>
							requestId === undefined || answer.requestId === requestId,
					),
				};
			}),
	};
});
// A pool close needs a real timer, and these cases run on fake ones.
vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: async () => ({ db: core.db, close: async () => {} }),
}));
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	installCoreChangeSink,
	noteWorkItemChange,
} from "@tedix/db/core-store/work-change";
import { waitProcedure } from "./wait";

const id = "11111111-1111-4111-8111-111111111111";
const orgId = "22222222-2222-4222-8222-222222222222";
const interactionId = "33333333-3333-4333-8333-333333333333";
const foreignWorkId = "44444444-4444-4444-8444-444444444444";
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let context: BaseContext;
function client() {
	return createRouterClient({ wait: waitProcedure }, { context });
}
beforeEach(async () => {
	core = await migratedCoreFixture();
	await core.engine
		.exec(`INSERT INTO organizations(id,name,slug) VALUES ('${orgId}','Example','example'),('other-org','Other','other');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES ('member','${orgId}','person-subject','person','person@example.test','member','active');
		INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES
			('${id}','${orgId}','Example','2026-11-20T12:00:00Z','test'),
			('other','${orgId}','Other Work','2026-11-20T12:00:00Z','test'),
			('${foreignWorkId}','other-org','Foreign Work','2026-11-20T12:00:00Z','test')`);
	context = {
		db: core.db,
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
	mocks.reads = 0;
});
afterEach(() => {
	mocks.afterRead = undefined;
	vi.useRealTimers();
	installCoreChangeSink();
});
/**
 * Fake timers do not wait for Postgres. The test session sends queries in call
 * order, so a probe query returns only after every read the wait already sent.
 */
async function settle() {
	for (let round = 0; round < 5; round++) {
		await core.engine.query("SELECT 1");
		await vi.advanceTimersByTimeAsync(0);
	}
}
async function advance(ms: number) {
	await settle();
	await vi.advanceTimersByTimeAsync(ms);
	await settle();
}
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
		await event(eventId);
		noteWorkItemChange(orgId, id);
	});
async function event(eventId: string, itemId = id, organization = orgId) {
	await core.engine.query(
		"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES($1,$2,$3,'work.completed','user','person','{}','2026-11-20T12:00:00Z')",
		[eventId, organization, itemId],
	);
}
async function ask(
	requestId: string,
	workItemId = id,
	expiresAt: string | null = null,
) {
	await core.engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,target_type,target_id,creator_type,creator_id,created_at,expires_at) VALUES($1,$2,$3,'question','Proceed?','Proceed?','user','person','user','person','2026-11-20T12:00:00Z',$4)",
		[requestId, orgId, workItemId, expiresAt],
	);
}
it("one pending call wakes on an answer and its cursor does not replay it", async () => {
	vi.useFakeTimers();
	await ask(interactionId);
	const pending = client().wait({ id, timeoutMs: 5000 });
	await advance(0);
	await core.engine.query(
		"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,responded_at) VALUES('answer',$1,$2,2,'fence','user','person','Yes','answer','2026-11-20T12:00:00Z')",
		[orgId, interactionId],
	);
	await advance(1000);
	const result = await pending;
	expect(result).toMatchObject({
		reason: "changed",
		changes: [{ kind: "response", id: "answer", type: "answer" }],
	});
	expect(
		await client().wait({ id, cursor: result.cursor, timeoutMs: 0 }),
	).toMatchObject({ reason: "timeout", changes: [], cursor: result.cursor });
});
it("returns a timeout after the requested duration", async () => {
	vi.useFakeTimers();
	const pending = client().wait({ id, timeoutMs: 1500 });
	await advance(1499);
	expect(await Promise.race([pending, "waiting"])).toBe("waiting");
	await advance(1);
	expect(await pending).toMatchObject({
		reason: "timeout",
		changes: [],
		cursor: { workItemId: id },
	});
});
it("pages all events and messages without skipping changes or crossing tenants", async () => {
	// Admission is not under test; only this case needs an Attempt.
	await seedUnchecked(
		core.engine,
		`INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at)
		VALUES ('attempt','${orgId}','${id}','tedi','tedi','running',1,'2026-11-20T12:00:00Z','2026-11-20T12:00:00Z')`,
	);
	const baseline = await client().wait({ id, timeoutMs: 0 });
	const events = Array.from({ length: 101 }, (_, index) => `event-${index}`);
	for (const eventId of events) await event(eventId);
	await event("other-task", "other");
	await seedUnchecked(
		core.engine,
		`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at)
		VALUES('other-org','other-org','${id}','work.completed','user','person','{}','2026-11-20T12:00:00Z')`,
	);
	await core.engine.query(
		"INSERT INTO work_attempt_messages(id,org_id,work_item_id,attempt_id,kind,body,sender_type,sender_id,created_at) VALUES('message',$1,$2,'attempt','follow_up','Continue','user','person','2026-11-20T12:00:00Z')",
		[orgId, id],
	);
	const first = await client().wait({
		id,
		cursor: baseline.cursor,
		timeoutMs: 0,
	});
	const second = await client().wait({
		id,
		cursor: first.cursor,
		timeoutMs: 0,
	});
	expect(second.reason).toBe("changed");
	expect([...first.changes, ...second.changes]).toEqual(
		expect.arrayContaining([
			...events.map((id) => ({ kind: "event", id, type: "work.completed" })),
			{ kind: "message", id: "message", type: "follow_up" },
		]),
	);
	expect(first.changes.length + second.changes.length).toBe(events.length + 1);
});
it("refuses missing read scope, another organization and another task's cursor", async () => {
	context.apiKey!.scopes = ["mcp:work.write"];
	await expect(client().wait({ id, timeoutMs: 0 })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	context.apiKey!.scopes = ["mcp:work.read"];
	await expect(
		client().wait({ id: foreignWorkId, timeoutMs: 0 }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		client().wait({
			id,
			timeoutMs: 0,
			cursor: { workItemId: foreignWorkId, event: 0, message: 0, response: 0 },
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
	await advance(0);
	const reads = mocks.reads;
	expect(reads).toBeGreaterThan(0);
	controller.abort(new Error("Cancelled"));
	await rejection;
	await advance(5000);
	expect(mocks.reads).toBe(reads);
});

it("wakes on cancellation and expiry without an answer, and scopes the watched request to its Work", async () => {
	vi.useFakeTimers();
	const expiringId = "55555555-5555-4555-8555-555555555555";
	const foreignId = "66666666-6666-4666-8666-666666666666";
	await ask(interactionId);
	const pending = client().wait({ id, interactionId, timeoutMs: 5000 });
	await advance(0);
	await core.engine.query(
		"UPDATE work_interactions SET status='cancelled', version=version+1, resolution_fence='fence', cancelled_at=$1 WHERE id=$2",
		[new Date().toISOString(), interactionId],
	);
	await advance(1000);
	expect(await Promise.race([pending, "waiting"])).toMatchObject({
		reason: "changed",
		changes: [
			{ kind: "event", id: interactionId, type: "interaction.cancelled" },
		],
	});
	await ask(expiringId, id, new Date(Date.now() + 1000).toISOString());
	const expiry = client().wait({
		id,
		interactionId: expiringId,
		timeoutMs: 5000,
	});
	await advance(1000);
	expect(await Promise.race([expiry, "waiting"])).toMatchObject({
		reason: "changed",
		changes: [{ kind: "event", id: expiringId, type: "interaction.expired" }],
	});
	await ask(foreignId, "other");
	expect(
		await client().wait({ id, interactionId: foreignId, timeoutMs: 0 }),
	).toMatchObject({ cursor: { interaction: null } });
});

it("wakes a session wait only for its own answer and preserves canonical access denial", async () => {
	vi.useFakeTimers();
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
	const otherAnswer = {
		responseId: "other-answer",
		requestId: "other-request",
	};
	mocks.answers.mockResolvedValue({ data: [otherAnswer] });
	const pending = client().wait({ interactionId, timeoutMs: 5000 });
	await advance(1000);
	expect(await Promise.race([pending, "waiting"])).toBe("waiting");
	mocks.answers.mockResolvedValue({
		data: [otherAnswer, { responseId, requestId: interactionId }],
	});
	await advance(2000);
	expect(await Promise.race([pending, "waiting"])).toMatchObject({
		reason: "changed",
		changes: [{ kind: "response", id: responseId, type: "answer" }],
	});
	mocks.detail.mockRejectedValueOnce(new ORPCError("FORBIDDEN"));
	await expect(
		client().wait({ interactionId, timeoutMs: 0 }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("a write that commits just after the wait's read still wakes it", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const baseline = await client().wait({ id, timeoutMs: 0 });
	// The read has taken its snapshot; the write lands before the wait sleeps.
	mocks.afterRead = () => write("late");
	const pending = client().wait({
		id,
		cursor: baseline.cursor,
		timeoutMs: 20_000,
	});
	await advance(0);
	expect(await Promise.race([pending, "waiting"])).toMatchObject({
		reason: "changed",
		changes: [{ kind: "event", id: "late" }],
	});
});
it("a write from a Worker that does not announce is seen within 10 s", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const pending = client().wait({ id, timeoutMs: 25_000 });
	await advance(0);
	await event("unannounced");
	await advance(10_000);
	expect(await Promise.race([pending, "waiting"])).toMatchObject({
		reason: "changed",
		changes: [{ kind: "event", id: "unannounced" }],
	});
});

it("wakes on a committed comment while the writer's scope is still running", async () => {
	vi.useFakeTimers();
	connectSignalHub();
	const pending = client().wait({ id, timeoutMs: 5_000 });
	await advance(0);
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
		await advance(0);
		expect(await Promise.race([pending, "waiting"])).toMatchObject({
			reason: "changed",
			changes: [{ kind: "event", id: "comment-1", type: "comment" }],
		});
	});
});
