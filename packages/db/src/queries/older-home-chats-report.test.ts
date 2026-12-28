import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { readOlderHomeChats } from "./older-home-chats-report";

// The plan for moving these chats rests on the counts: a chat counted once per
// access row, or an open approval read as zero, would mislead it.
it("counts each chat once and pages by organization", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	const db = pg.db;
	await db.run(sql`SET session_replication_role = replica`);
	for (let index = 0; index < 9; index++)
		await db.run(
			sql`INSERT INTO organizations (id, name, slug) VALUES (${`org-${index}`}, 'Org', ${`org-${index}`})`,
		);
	for (let index = 1; index < 9; index++)
		await db.run(sql`INSERT INTO kernel_conversations (id, organization_id, conversation_id, last_message_at)
			VALUES (${`main-${index}`}, ${`org-${index}`}, 'home:main', '2026-12-01')`);
	await db.run(sql`INSERT INTO kernel_conversations (id, organization_id, conversation_id, origin, message_count, last_message_at, deleted_at)
		VALUES ('a', 'org-0', 'home:os:a', 'human', 3, '2026-12-01', NULL),
			('b', 'org-0', 'home:cli:b', 'human', 2, '2026-12-01', NULL),
			('c', 'org-0', 'home:agent:c', 'agent', 1, '2026-12-01', NULL),
			('d', 'org-0', 'home:os:d', 'human', 9, '2026-12-01', '2026-12-02')`);
	await db.run(sql`INSERT INTO kernel_conversation_grants (id, organization_id, conversation_id, grantee_descope_user_id, access)
		VALUES ('1', 'org-0', 'home:os:a', 'u1', 'owner'), ('2', 'org-0', 'home:os:a', 'u2', 'read'),
			('3', 'org-0', 'home:cli:b', 'u1', 'owner')`);
	await db.run(sql`INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, status)
		VALUES ('r1', 'org-0', 'home:os:a', 'requires_approval'), ('r2', 'org-0', 'home:os:a', 'requires_approval')`);
	await db.run(sql`INSERT INTO kernel_runtime_events (id, organization_id, conversation_id, kind, payload)
		VALUES ('e1', 'org-0', 'home:os:a', 'message.received', '{"attachments":[{},{}]}'),
			('e2', 'org-0', 'home:os:a', 'message.received', '{"text":"hello"}'),
			('e3', 'org-0', 'home:os:d', 'message.received', '{"attachments":[{}]}')`);

	const first = await readOlderHomeChats(db, {});
	expect(first.rows).toHaveLength(8);
	expect(first).toMatchObject({ complete: false, nextCursor: "org-7" });
	expect(first.rows[0]).toEqual({
		organizationId: "org-0",
		chats: 3,
		messages: 6,
		archived: 0,
		files: 2,
		waiting: 1,
		sharedWithNamedPeople: 1,
		withoutSharingRecord: 1,
		madeInTedixOs: 1,
		madeInCommandLine: 1,
		madeForEvent: 0,
		madeByAgentOrScript: 1,
	});
	expect(
		await readOlderHomeChats(db, { afterOrganizationId: "org-7" }),
	).toMatchObject({
		rows: [{ organizationId: "org-8", chats: 1, files: 0 }],
		complete: true,
		nextCursor: null,
	});
});
