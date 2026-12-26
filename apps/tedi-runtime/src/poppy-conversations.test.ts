import assert from "node:assert/strict";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { Database } from "bun:sqlite";
import { createDurableSqliteFixture } from "@tedix/db/test/durable-sqlite-fixture";
import { PoppyConversations, type PoppyReply } from "./poppy-conversations";
import { handlePoppyRuntime, poppyTurn, PoppyRuntime } from "./poppy-runtime";

const db = new Database(":memory:");
const storage = createDurableSqliteFixture(
	db as unknown as Parameters<typeof createDurableSqliteFixture>[0],
);
let store = new PoppyConversations(storage);
const owner = {
	organizationId: "org-example",
	clientId: "https://agent.example/client",
	userId: "visitor",
	version: "1.0",
	sessionId: "first",
};
const post = (id: string, context?: Record<string, JsonValue>) => ({
	id,
	message: {
		author: { type: "agent" },
		text: "Question",
		...(context ? { context } : {}),
	},
});
type ReadView = {
	conversation_id: string;
	error: string;
	cursor: string;
	working: boolean;
	handoff: string;
	responder: string;
	closed: boolean;
	has_more: boolean;
	events: Array<{
		type: string;
		message?: {
			id: string;
			as_of_request?: string;
			author: { type: string };
			text?: string;
		};
	}>;
};
const view = (receipt: PoppyReply) => receipt.body as ReadView;
const send = (path: string, body: JsonValue) =>
	store.request(owner, "POST", path, body);
const read = (cid: string, cursor: string | null = null) =>
	view(store.read(owner, cid, cursor));

// Ownership and idempotency survive a restart and a change of agent session.
const opening = post("request1", { locale: "en", user_available: true });
const created = store.request(owner, "POST", "", opening, "Public hours: 9–5.");
assert.equal(created.httpStatus, 201);
const cid = view(created).conversation_id;
store = new PoppyConversations(storage);
const resumedOwner = { ...owner, sessionId: "new", agentId: "another" };
assert.deepEqual(store.request(resumedOwner, "POST", "", opening), created);
const missing = store.read(owner, "missing", null);
for (const foreignOwner of [
	{ ...owner, organizationId: "another-org" },
	{ ...owner, clientId: "https://other.example/client" },
	{ ...owner, userId: "another" },
]) {
	assert.deepEqual(store.read(foreignOwner, cid, null), missing);
}
assert.equal(
	view(store.read({ ...owner, version: "1.1" }, cid, null)).error,
	"version_mismatch",
);
assert.equal(view(send("", post("request1"))).error, "request_id_conflict");
assert.equal(
	view(send(`${cid}/messages`, opening)).error,
	"request_id_conflict",
);
assert.equal(send("", post("bad+id")).httpStatus, 400);

// Each job sees its accepted context and the preceding reply; a duplicate finish emits no reply.
send(
	`${cid}/messages`,
	post("request2", { locale: "fr", user_available: null }),
);
assert.equal(read(cid).working, true);
const firstJob = store.nextJob(cid)!;
assert.deepEqual(firstJob.context, { locale: "en", user_available: true });
const turn = poppyTurn(firstJob);
// A one-answer turn never counts as cut off by a step limit.
assert.equal(turn.maxSteps, null);
assert.deepEqual(turn.tools, {});
assert.match(turn.system, /Public hours: 9–5\./);
assert.match(turn.guardedUserText, /<<<external_poppy-conversation>>>/);
assert.equal(turn.freshHistory, true);
store.finish(firstJob, "We open at 9.");
store.finish(firstJob, "Duplicate reply must not appear");

const secondJob = store.nextJob(cid)!;
assert.deepEqual(secondJob.context, { locale: "fr" });
assert.match(JSON.stringify(secondJob.history), /We open at 9\./);
store.finish(secondJob, "We close at 5.");
const settled = read(cid);
assert.equal(settled.working, false);
assert.deepEqual(
	settled.events.map((event) => event.message?.as_of_request).filter(Boolean),
	["request1", "request2"],
);
assert.deepEqual(read(cid, settled.cursor).events, []);
assert.equal(read(cid, "fake").error, "invalid_cursor");

// A handoff reply settles only messages covered by its desk, even if more arrived while it was open.
const handoff = { id: "handoff" };
assert.equal(send(`${cid}/handoff`, post(handoff.id)).httpStatus, 400);
assert.equal(send(`${cid}/handoff`, handoff).httpStatus, 202);
const pending = read(cid);
assert.equal(pending.handoff, "pending");
assert.equal(pending.responder, "agent");
send(`${cid}/handoff`, { id: "handoff_again" });
const desks = store.desks(owner, cid);
assert.equal(desks.length, 1);
send(`${cid}/messages`, post("during_handoff"));
store.humanReply(
	owner,
	cid,
	desks[0]!.interactionId,
	"Alex here. How can I help?",
);
const joined = read(cid);
assert.equal(joined.handoff, "none");
assert.equal(joined.responder, "human");
assert.equal(joined.events.at(-1)?.message?.author.type, "human");
assert.equal(joined.working, true);
assert.equal(
	store.nextJob(cid),
	null,
	"joining moves the newer message off the model queue",
);

const answerPendingDesk = () => {
	const desk = store.desks(owner, cid).find((entry) => entry.pending)!;
	store.humanReply(owner, cid, desk.interactionId, "I can answer that.");
	assert.equal(read(cid).working, false);
};
answerPendingDesk();
send(`${cid}/messages`, post("for_human"));
assert.equal(read(cid).working, true);
assert.equal(store.nextJob(cid), null, "new messages go straight to the human");
answerPendingDesk();

// Direct conversations pause the parent, have their own event feed, and close with it.
const direct = (id: string, parent = cid) => ({
	...post(id),
	parent_conversation_id: parent,
});
const opened = send("", direct("direct1"));
const child = view(opened).conversation_id;
assert.equal(read(cid).events.at(-1)?.type, "direct_opened");
assert.deepEqual(
	read(child).events.map((event) => event.message?.id),
	["direct1"],
);
assert.equal(
	view(send(`${cid}/messages`, post("blocked"))).error,
	"direct_conversation_open",
);
assert.equal(
	view(send("", direct("direct2"))).error,
	"direct_conversation_open",
);
assert.equal(view(send("", direct("nested", child))).error, "invalid_request");
assert.deepEqual(
	store.request(
		{ ...owner, userId: "stranger" },
		"POST",
		"",
		direct("foreign"),
	),
	missing,
);
send(`${child}/close`, { id: "closechild" });
assert.equal(read(cid).events.at(-1)?.type, "direct_closed");
assert.deepEqual(send("", direct("direct1")), opened);

const child2 = view(send("", direct("direct3"))).conversation_id;
send(`${child2}/handoff`, { id: "childhandoff" });
assert.equal(store.desks(owner, cid).filter((desk) => desk.pending).length, 1);
send(`${cid}/close`, { id: "closeparent" });
assert.equal(read(child2).closed, true);
assert.equal(
	store.desks(owner, cid).some((desk) => desk.pending),
	false,
);
assert.equal(store.nextJob(), null);
const closed = read(cid);
assert.equal(closed.closed, true);
assert.equal(send(`${cid}/close`, { id: "closeagain" }).httpStatus, 202);
assert.deepEqual(read(cid, closed.cursor).events, []);
for (const [action, body] of [
	["messages", post("closed_message")],
	["handoff", { id: "closed_handoff" }],
	["handoff/cancel", { id: "closed_cancel" }],
] as const) {
	assert.equal(
		view(send(`${cid}/${action}`, body)).error,
		"conversation_closed",
	);
}

// A page boundary preserves the remaining message; a cursor cannot cross conversations.
const many = view(send("", post("many0"))).conversation_id;
for (let i = 1; i <= 100; i++) send(`${many}/messages`, post(`many${i}`));
const page = read(many);
assert.equal(page.events.length, 100);
assert.equal(page.has_more, true);
assert.deepEqual(
	read(many, page.cursor).events.map((event) => event.message?.id),
	["many100"],
);
assert.equal(read(many, settled.cursor).error, "invalid_cursor");
send(`${many}/close`, { id: "close_many" });

// The runtime event read observes the reply from a queued message without another POST.
const waiting = view(send("", post("waiting"))).conversation_id;
const poll = (organizationId: string, kick: () => Promise<void>) =>
	handlePoppyRuntime(
		new Request("https://internal/__internal/poppy", {
			method: "POST",
			body: JSON.stringify({
				organizationId,
				identity: owner,
				publicInstructions: "",
				method: "GET",
				path: `${waiting}/events`,
				cursor: read(waiting).cursor,
				wait: 1,
				includeEvents: true,
			}),
		}),
		{ organizationId: owner.organizationId, store, kick },
	);
assert.equal(
	(
		await poll("other", async () =>
			assert.fail("foreign request kicked the queue"),
		)
	).status,
	404,
);
const response = await poll(owner.organizationId, async () => {
	store.finish(store.nextJob(waiting)!, "Answer");
});
assert.equal(response.status, 200);
const result = (await response.json()) as { receipt: PoppyReply };
assert.equal(view(result.receipt).working, false);
assert.deepEqual(
	view(result.receipt).events.map((event) => event.message?.as_of_request),
	["waiting"],
);

// Exhaustion settles only the failed request, including after a runtime restart.
const failId = view(send("", post("willfail"))).conversation_id;
const otherId = view(send("", post("willwork"))).conversation_id;
const failedCursor = read(failId).cursor;
const queued: string[] = [];
let failures = 0;
const host = {
	storage,
	organizationId: () => owner.organizationId,
	queue: async (conversationId: string) => {
		queued.push(conversationId);
	},
	run: async (turn: ReturnType<typeof poppyTurn>) => {
		if (turn.runId === `poppy_${failId}_willfail`) {
			if (++failures === 1) throw Error("provider failure");
			return { assistantText: "", turnError: "provider failure" };
		}
		return { assistantText: "Queued answer", turnError: null };
	},
};
const runtime = new PoppyRuntime(host);
await runtime.kick();
await runtime.kick();
assert.deepEqual(queued.splice(0).sort(), [failId, otherId].sort());
await assert.rejects(runtime.drain(failId), /provider failure/);
await runtime.drain(otherId);
assert.equal(read(otherId).working, false);
const restarted = new PoppyRuntime(host);
for (let attempt = 2; attempt <= 4; attempt++) {
	assert.equal(read(failId, failedCursor).working, true);
	assert.deepEqual(read(failId, failedCursor).events, []);
	await assert.rejects(
		restarted.drain(failId),
		/Company Agent turn unavailable/,
	);
}
await restarted.drain(failId);
const exhausted = read(failId, failedCursor);
assert.equal(failures, 5);
assert.equal(exhausted.working, false);
assert.equal(exhausted.closed, false);
assert.equal(exhausted.events.length, 1);
assert.equal(exhausted.events[0]?.message?.as_of_request, "willfail");
assert.equal(
	exhausted.events[0]?.message?.text,
	"No reply came from the Company Agent. You can try again.",
);
await restarted.kick();
assert.deepEqual(queued, []);
assert.equal(send(`${failId}/messages`, post("tryagain")).httpStatus, 202);
assert.equal(read(failId).working, true);
await restarted.kick();
assert.deepEqual(queued, [failId]);
await restarted.drain(failId);
const recovered = read(failId, exhausted.cursor);
assert.equal(recovered.working, false);
assert.equal(recovered.events.at(-1)?.message?.as_of_request, "tryagain");
assert.equal(recovered.events.at(-1)?.message?.text, "Queued answer");
// Notices and pages: the agent picks them, and each reader gets what it declares.
{
	const messageContent = {
		disclosures: {
			nuts: { text: "Contains peanuts." },
			terms: { text: "Prices include tax.", always: true },
		},
		links: {
			returns: {
				url: "https://company.example/returns",
				title: "Return policy",
			},
		},
	};
	const visitor = { ...owner, userId: "content-visitor" };
	const started = store.request(
		visitor,
		"POST",
		"",
		post("content1"),
		"Public facts.",
		messageContent,
	);
	const conversationId = view(started).conversation_id;
	const job = store.nextJob(conversationId)!;
	assert.match(poppyTurn(job).system, /\[\[notice:nuts\]\]/);
	assert.doesNotMatch(poppyTurn(job).system, /company\.example\/returns/);
	store.finish(
		job,
		"A box of 12 is $18.\n[[notice:nuts]] [[link:returns]] [[link:made-up]]",
	);
	const answer = (declared: Array<"disclosures" | "links">) => {
		const events = view(
			store.read(visitor, conversationId, null, declared),
		).events;
		return events.at(-1)!.message as unknown as Record<string, JsonValue>;
	};
	const both = answer(["disclosures", "links"]);
	assert.equal(both.text, "A box of 12 is $18.");
	assert.deepEqual(both.extensions, {
		disclosures: {
			items: [{ text: "Prices include tax." }, { text: "Contains peanuts." }],
		},
		links: { items: [messageContent.links.returns] },
	});
	const neither = answer([]);
	assert.equal(neither.extensions, undefined);
	assert.equal(
		neither.text,
		"A box of 12 is $18.\n\nPrices include tax.\n\nContains peanuts.\n\nReturn policy: https://company.example/returns",
	);
	const linksOnly = answer(["links"]);
	assert.deepEqual(Object.keys(linksOnly.extensions!), ["links"]);
	assert.match(String(linksOnly.text), /Contains peanuts\./);
}
db.close();
