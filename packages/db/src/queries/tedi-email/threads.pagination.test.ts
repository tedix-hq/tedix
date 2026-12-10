import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { tediEmailMessages, tediEmailThreads } from "../../schema/tedi-email";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { listTediEmailThreads } from "./threads";

it("keeps an email thread cursor scoped to its organization and tedi through timestamp ties", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec("PRAGMA foreign_keys = OFF");
		sqlite.exec(schemaDdl(tediEmailThreads, tediEmailMessages));
		const at = "2026-10-23T12:00:00Z";
		const insert = sqlite.prepare(
			"INSERT INTO tedi_email_threads (id, organization_id, tedi_id, subject_norm, last_message_at) VALUES (?, ?, ?, 'example', ?)",
		);
		insert.run("a", "org-1", "tedi-1", at);
		insert.run("b|thread", "org-1", "tedi-1", at);
		insert.run("c", "org-1", "tedi-1", at);
		insert.run("z-foreign-org", "org-2", "tedi-1", at);
		insert.run("bb-foreign-tedi", "org-1", "tedi-2", at);

		const db = createDbClient(createD1Facade(sqlite));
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
	} finally {
		sqlite.close();
	}
});
