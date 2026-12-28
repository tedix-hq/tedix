import { expect, it } from "vite-plus/test";
import {
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema-pg/tables/tedi-email";
import { createMailboxFixture } from "../../test/tedi-email";
import { listTediEmailThreads } from "./threads";

it("keeps an email thread cursor scoped to its organization and tedi through timestamp ties", async () => {
	const { db, engine } = await createMailboxFixture();
	const at = "2026-10-23T12:00:00Z";
	await engine.query(
		`INSERT INTO tedi_email_threads (id, organization_id, tedi_id, subject_norm, last_message_at) VALUES
		('a', 'org-1', 'tedi-1', 'example', $1), ('b|thread', 'org-1', 'tedi-1', 'example', $1),
		('c', 'org-1', 'tedi-1', 'example', $1), ('z-foreign-org', 'org-2', 'tedi-1', 'example', $1),
		('bb-foreign-tedi', 'org-1', 'tedi-2', 'example', $1)`,
		[at],
	);
	const input = { organizationId: "org-1", tediId: "tedi-1", limit: 2 };
	const first = await listTediEmailThreads(db, input);
	expect(first.threads.map(({ id }) => id)).toEqual(["c", "b|thread"]);
	expect(first.nextCursor).toBe(`${at}|b|thread`);
	const next = await listTediEmailThreads(db, {
		...input,
		cursor: first.nextCursor!,
	});
	expect(next.threads.map(({ id }) => id)).toEqual(["a"]);
	expect(next.nextCursor).toBeNull();
});

it("returns the newer message when two messages arrive in the same second", async () => {
	const { db } = await createMailboxFixture();
	const scope = { organizationId: "org-1", tediId: "tedi-1" };
	const older = "2026-10-23T12:00:00.100Z";
	const newer = "2026-10-23T12:00:00.200Z";
	await db.insert(tediEmailThreads).values({
		...scope,
		id: "thread",
		subjectNorm: "example",
		lastMessageAt: newer,
	});
	const inbound = {
		...scope,
		threadId: "thread",
		direction: "inbound",
		fromAddr: "sender@example.com",
		to: [],
		subject: "example",
		status: "received",
		createdAt: "2026-10-23 12:00:00",
	} satisfies Omit<typeof tediEmailMessages.$inferInsert, "id">;
	await db.insert(tediEmailMessages).values([
		{ ...inbound, id: "z-older", receivedAt: older },
		{ ...inbound, id: "a-newer", receivedAt: newer },
	]);

	const page = await listTediEmailThreads(db, scope);
	expect(page.threads[0]?.latestMessage?.id).toBe("a-newer");
});
