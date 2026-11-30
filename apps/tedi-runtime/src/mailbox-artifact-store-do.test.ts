import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
	DoMailboxArtifactStore,
	MailboxArtifactDeniedError,
	type ArtifactRow,
	type MailboxArtifactAccess,
	type MailboxAttachmentRow,
	type MailboxMessageRow,
	type MailboxThreadRow,
} from "./mailbox-artifact-store-do";

const db = new Database(":memory:");
const runner = {
	sql<T>(
		strings: TemplateStringsArray,
		...values: (string | number | boolean | null)[]
	): T[] {
		return db.query(strings.join("?")).all(...values) as T[];
	},
};
const owner = { orgId: "org-a", tediId: "tedi-a" };
const now = Date.parse("2026-11-30T12:00:00Z");
const access = (over: Partial<MailboxArtifactAccess> = {}) => ({
	...owner,
	entitlementEpoch: 5,
	entitlementExpiresAt: now + 60_000,
	...over,
});
const denied = (fn: () => unknown, code: string) =>
	assert.throws(
		fn,
		(e) => e instanceof MailboxArtifactDeniedError && e.code === code,
	);

const thread = (id: string, over: Partial<MailboxThreadRow> = {}) =>
	({
		id,
		organizationId: owner.orgId,
		tediId: owner.tediId,
		subjectNorm: "secret merger",
		participants: [{ email: "ceo@example.com" }],
		lastMessageAt: "2026-11-01T00:00:00Z",
		status: "open",
		labels: ["private"],
		unreadCount: 3,
		senderTrust: "trusted",
		createdAt: "2026-11-01T00:00:00Z",
		updatedAt: "2026-11-01T00:00:00Z",
		...over,
	}) as MailboxThreadRow;
const message = (id: string, threadId: string) =>
	({
		id,
		threadId,
		organizationId: owner.orgId,
		tediId: owner.tediId,
		direction: "inbound",
		fromAddr: "ceo@example.com",
		to: [{ email: "tedi-a@example.com" }],
		subject: "Secret merger",
		bodyPreview: "the price is",
		htmlR2Key: `mail/${id}.html`,
		rawR2Key: `mail/${id}.eml`,
		status: "received",
		createdAt: "2026-11-01T00:00:00Z",
	}) as MailboxMessageRow;
const attachment = (id: string, messageId: string) =>
	({
		id,
		messageId,
		filename: "a.pdf",
		r2Key: `mail/${id}`,
	}) as MailboxAttachmentRow;
const artifact = (id: string, over: Partial<ArtifactRow> = {}) =>
	({
		id,
		organizationId: owner.orgId,
		tediId: owner.tediId,
		kind: "document",
		name: "plan.md",
		mimeType: "text/markdown",
		uri: `r2://bodies/${id}`,
		sizeBytes: 10,
		metadata: { note: "internal" },
		accessClassification: "explicit_shareable",
		contentDigest: "sha256:abc",
		producerExecutionId: "exec-1",
		accessEnvelope: '{"v":1}',
		publicationState: "ready",
		conversationId: "conv-1",
		runId: "run-1",
		createdAt: "2026-11-02T00:00:00Z",
		...over,
	}) as ArtifactRow;

const history = {
	threads: [
		thread("th-1"),
		thread("th-untrusted", { senderTrust: "untrusted" }),
	],
	messages: [message("msg-1", "th-1")],
	attachments: [attachment("att-1", "msg-1")],
	artifacts: [
		artifact("art-shared"),
		artifact("art-private", { accessClassification: "runtime_private" }),
		artifact("art-pending", { publicationState: "pending" }),
	],
};

let store = new DoMailboxArtifactStore(runner, owner);
const first = store.restoreHistory(access(), { opId: "r1", history }, now);
assert.deepEqual(first.inserted, {
	threads: 2,
	messages: 1,
	attachments: 1,
	artifacts: 3,
});

// Restart: same ids, same rows, R2 pointers untouched; replay and re-copy change nothing.
store = new DoMailboxArtifactStore(runner, owner);
assert.deepEqual(store.counts(access(), now), {
	threads: 2,
	messages: 1,
	attachments: 1,
	artifacts: 3,
});
assert.deepEqual(store.getThread(access(), "th-1", now), history.threads[0]);
const got = store.getMessage(access(), "msg-1", now);
assert.equal(got?.message.rawR2Key, "mail/msg-1.eml");
assert.equal(got?.attachments[0]?.r2Key, "mail/att-1");
assert.equal(
	store.getArtifact(access(), "art-shared", now)?.uri,
	"r2://bodies/art-shared",
);
assert.equal(
	store.restoreHistory(access(), { opId: "r1", history }, now).replayed,
	true,
);
const again = store.restoreHistory(access(), { opId: "r2", history }, now);
assert.equal(again.inserted.threads + again.inserted.artifacts, 0);
assert.equal(again.unchanged.artifacts, 3);

// An id never changes content, and a bad batch writes nothing.
denied(
	() =>
		store.restoreHistory(
			access(),
			{
				opId: "r3",
				history: {
					threads: [thread("th-new")],
					artifacts: [artifact("art-shared", { name: "renamed" })],
				},
			},
			now,
		),
	"row_conflict",
);
assert.equal(store.getThread(access(), "th-new", now), null);
denied(
	() =>
		store.restoreHistory(
			access(),
			{ opId: "r4", history: { messages: [message("msg-x", "th-missing")] } },
			now,
		),
	"orphan_row",
);
denied(
	() =>
		store.restoreHistory(
			access(),
			{
				opId: "r5",
				history: { threads: [thread("th-b", { tediId: "tedi-b" })] },
			},
			now,
		),
	"wrong_tedi",
);

// A classified artifact that is not verified keeps its location withheld.
assert.equal(store.getArtifact(access(), "art-pending", now)?.uri, null);

// Shared summaries: only shareable rows, only the fixed fields.
const shared = store.sharedSummary(access(), now);
assert.deepEqual(
	shared.threads.map((t) => t.id),
	["th-1"],
);
assert.deepEqual(
	shared.artifacts.map((a) => a.id),
	["art-shared"],
);
const text = JSON.stringify(shared);
for (const leak of [
	"merger",
	"ceo@example.com",
	"private",
	"internal",
	"r2://",
	"exec-1",
	"run-1",
	"conv-1",
	"sha256",
	"the price",
])
	assert.equal(text.includes(leak), false, `shared summary leaked ${leak}`);

// Wrong tedi / organization, stale or expired entitlement are denied.
denied(
	() => store.listThreads(access({ tediId: "tedi-b" }), now),
	"wrong_tedi",
);
denied(
	() => store.getArtifact(access({ orgId: "org-b" }), "art-shared", now),
	"wrong_organization",
);
store.listThreads(access({ entitlementEpoch: 7 }), now);
store = new DoMailboxArtifactStore(runner, owner);
denied(
	() => store.sharedSummary(access({ entitlementEpoch: 6 }), now),
	"stale_entitlement",
);
denied(
	() =>
		store.listArtifacts(
			access({ entitlementEpoch: 7, entitlementExpiresAt: now }),
			now,
		),
	"expired_entitlement",
);
store.raiseEntitlementFloor(9);
denied(
	() => store.getMessage(access({ entitlementEpoch: 7 }), "msg-1", now),
	"stale_entitlement",
);
assert.equal(store.listThreads(access({ entitlementEpoch: 9 }), now).length, 2);
