import { expect, it } from "vite-plus/test";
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
