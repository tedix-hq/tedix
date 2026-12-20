import { describe, expect, it } from "vite-plus/test";
import { createMailboxFixture } from "../../test/tedi-email";
import { markTediEmail, TediEmailTargetNotFoundError } from "./threads";

const SCOPE = { tediId: "tedi-1", organizationId: "org-1" };

async function fixture() {
	const { db, engine } = await createMailboxFixture();
	for (const [id, org, tedi] of [
		["own", "org-1", "tedi-1"],
		["other-thread", "org-1", "tedi-1"],
		["other-tedi", "org-1", "tedi-2"],
		["other-org", "org-2", "tedi-1"],
	] as const) {
		await engine.query(
			`INSERT INTO tedi_email_threads
			(id, organization_id, tedi_id, subject_norm, last_message_at, unread_count, updated_at)
			VALUES ($1, $2, $3, 'hello', '2026-10-23T12:00:00Z', 2, 'unchanged')`,
			[id, org, tedi],
		);
		await engine.query(
			`INSERT INTO tedi_email_messages
			(id, thread_id, organization_id, tedi_id, direction, from_addr, to_json, subject, status, updated_at)
			SELECT $1 || suffix, $1, $2, $3, 'inbound', 'ada@example.com', '[]', 'hello', 'received', 'unchanged'
			FROM (VALUES ('-1'), ('-2')) AS messages(suffix)`,
			[id, org, tedi],
		);
	}
	return {
		db,
		engine,
		snapshot: async () => ({
			threads: (
				await engine.query("SELECT * FROM tedi_email_threads ORDER BY id")
			).rows,
			messages: (
				await engine.query("SELECT * FROM tedi_email_messages ORDER BY id")
			).rows,
			events: (
				await engine.query("SELECT * FROM tedi_email_events ORDER BY id")
			).rows,
		}),
	};
}

describe("mailbox-scoped email marking", () => {
	it.each([
		{ threadId: "other-tedi" },
		{ threadId: "other-org" },
		{ threadId: "missing" },
		{ messageId: "other-tedi-1" },
		{ messageId: "other-org-1" },
		{ messageId: "missing" },
		{ threadId: "own", messageId: "other-thread-1" },
		{ threadId: "own", messageId: "other-tedi-1" },
		{ threadId: "own", messageId: "missing" },
		{ threadId: "other-org", messageId: "own-1" },
		{},
	])(
		"rejects an inaccessible or inconsistent target %j before writes",
		async (target) => {
			const { db, snapshot } = await fixture();
			const before = await snapshot();
			await expect(
				markTediEmail(db, { ...SCOPE, ...target, read: true, archived: true }),
			).rejects.toBeInstanceOf(TediEmailTargetNotFoundError);
			expect(await snapshot()).toEqual(before);
		},
	);

	it("marks a whole owned thread and leaves other mailboxes unchanged", async () => {
		const { db, engine, snapshot } = await fixture();
		const before = await snapshot();
		expect(
			await markTediEmail(db, {
				...SCOPE,
				threadId: "own",
				read: true,
				archived: true,
			}),
		).toEqual({
			ok: true,
			threadId: "own",
			unreadCount: 0,
		});
		expect(
			(
				await engine.query(
					"SELECT status, unread_count FROM tedi_email_threads WHERE id = 'own'",
				)
			).rows[0],
		).toEqual({
			status: "archived",
			unread_count: 0,
		});
		const after = await snapshot();
		expect(after.threads.filter((row) => row.id !== "own")).toEqual(
			before.threads.filter((row) => row.id !== "own"),
		);
		expect(after.messages.filter((row) => row.thread_id !== "own")).toEqual(
			before.messages.filter((row) => row.thread_id !== "own"),
		);
		expect(after.events).toHaveLength(1);
		expect(after.events[0]).toMatchObject({
			tedi_id: "tedi-1",
			organization_id: "org-1",
			thread_id: "own",
			event_type: "marked",
			payload_json: { read: true, archived: true },
		});
	});

	it.each([
		{ flags: { archived: true, spam: false }, status: "archived" },
		{ flags: { spam: true, archived: false }, status: "spam" },
	])(
		"keeps the thread status when archive and spam flags are combined: $status",
		async ({ flags, status }) => {
			const { db, engine } = await fixture();
			await markTediEmail(db, { ...SCOPE, threadId: "own", ...flags });
			expect(
				(
					await engine.query(
						"SELECT status FROM tedi_email_threads WHERE id = 'own'",
					)
				).rows[0],
			).toEqual({ status });
		},
	);

	it("resolves a message's thread and supports read and unread marking", async () => {
		const { db, engine } = await fixture();
		expect(
			await markTediEmail(db, { ...SCOPE, messageId: "own-1", read: true }),
		).toEqual({ ok: true, threadId: "own", unreadCount: 1 });
		expect(
			(
				await engine.query(
					"SELECT read_at FROM tedi_email_messages WHERE id = 'own-2'",
				)
			).rows[0],
		).toEqual({ read_at: null });
		expect(
			await markTediEmail(db, {
				...SCOPE,
				threadId: "own",
				messageId: "own-1",
				read: false,
			}),
		).toEqual({ ok: true, threadId: "own", unreadCount: 2 });
	});

	it("does not include foreign mailbox messages in the unread aggregate", async () => {
		const { db, engine } = await fixture();
		// Model a legacy inconsistent link; thread IDs alone cannot establish mailbox ownership.
		await engine.exec(
			"UPDATE tedi_email_messages SET thread_id = 'own' WHERE id = 'other-tedi-1'",
		);
		expect(
			await markTediEmail(db, { ...SCOPE, threadId: "own", spam: true }),
		).toEqual({ ok: true, threadId: "own", unreadCount: 2 });
		expect(
			(
				await engine.query(
					"SELECT updated_at FROM tedi_email_messages WHERE id = 'other-tedi-1'",
				)
			).rows[0],
		).toEqual({ updated_at: "unchanged" });
	});
});
