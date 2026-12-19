import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { tedis } from "../../schema/tedis";
import {
	tediEmailAttachments,
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema/tedi-email";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import {
	getTediEmailThread,
	listTediEmailThreads,
	searchTediEmail,
} from "./threads";

const SCOPE = { tediId: "tedi-1", organizationId: "org-1" };
const AT = "2026-10-01T00:00:00Z";

for (const store of ["d1", "postgres"] as const) {
	describe(`tedi email search and hydration: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				})) {
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				}
			}
			await db
				.insert(coreTable(db, organizations))
				.values({ id: SCOPE.organizationId, name: "Example", slug: "example" });
			await db.insert(coreTable(db, tedis)).values({
				id: SCOPE.tediId,
				organizationId: SCOPE.organizationId,
				name: "Tedi",
				slug: "tedi",
			});
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		async function insert(id: string, subject: string, body: string) {
			await db.insert(coreTable(db, tediEmailThreads)).values({
				id,
				...SCOPE,
				subjectNorm: subject.toLowerCase(),
				participants: [],
				lastMessageAt: AT,
			});
			await db.insert(coreTable(db, tediEmailMessages)).values({
				id: `m-${id}`,
				threadId: id,
				...SCOPE,
				direction: "inbound",
				fromAddr: "ada@example.com",
				to: [{ email: "recipient@example.com" }],
				subject,
				textBody: body,
				status: "received",
				createdAt: AT,
			});
		}

		// D1 rejects LIKE patterns beyond 50 bytes; Postgres needs strpos and JSON casts.
		it("lists threads by a long subject query", async () => {
			const subject =
				"Re: Quarterly reconciliation of the Northwind receivables ledger for Fabrikam";
			await insert("subject", subject, "body");
			await insert("short-subject", "Re: Quarterly reconciliation", "body");
			const page = await listTediEmailThreads(db, {
				...SCOPE,
				query: subject.toUpperCase(),
			});
			expect(page.threads.map((thread) => thread.id)).toEqual(["subject"]);
		});

		it("searches long message bodies and JSON recipients without mixing joined fields", async () => {
			const body =
				"Please confirm the fourteen outstanding invoices before Friday's close";
			await insert("body", "hello", body);
			await insert("short-body", "hello", "Please confirm");
			for (const query of [body.toUpperCase(), "RECIPIENT@EXAMPLE.COM"]) {
				const hits = await searchTediEmail(db, { ...SCOPE, query });
				const hit = hits.find((hit) => hit.message.id === "m-body");
				expect(hit?.thread.id).toBe("body");
				expect(hit?.message.to).toEqual([{ email: "recipient@example.com" }]);
				if (query === body.toUpperCase()) expect(hits).toHaveLength(1);
			}
			expect(
				await searchTediEmail(db, {
					...SCOPE,
					organizationId: "other",
					query: body,
				}),
			).toEqual([]);
		});

		it("returns no results for a whitespace-only query", async () => {
			await insert("blank", "hello", "Please confirm");
			expect(await searchTediEmail(db, { ...SCOPE, query: "   " })).toEqual([]);
		});

		it("hydrates latest messages and ordered attachments with constant query counts", async () => {
			await insert("hydrate-a", "hydrate", "body");
			await insert("hydrate-b", "hydrate", "body");
			await db.insert(coreTable(db, tediEmailThreads)).values({
				id: "hydrate-empty",
				...SCOPE,
				subjectNorm: "hydrate",
				lastMessageAt: AT,
			});
			await db.insert(coreTable(db, tediEmailMessages)).values([
				{
					id: "latest-a",
					subject: "hydrate",
					threadId: "hydrate-a",
					...SCOPE,
					direction: "inbound",
					fromAddr: "ada@example.com",
					to: [],
					status: "received",
					createdAt: "2026-10-02T00:00:00Z",
				},
				{
					id: "middle-a",
					subject: "hydrate",
					threadId: "hydrate-a",
					...SCOPE,
					direction: "inbound",
					fromAddr: "ada@example.com",
					to: [],
					status: "received",
					createdAt: "2026-10-01T12:00:00Z",
				},
			]);
			await db.insert(coreTable(db, tediEmailAttachments)).values([
				{
					id: "later",
					messageId: "latest-a",
					createdAt: "2026-10-03T00:00:00Z",
				},
				{ id: "earlier", messageId: "latest-a", createdAt: AT },
				{ id: "old", messageId: "m-hydrate-a", createdAt: AT },
				{ id: "other", messageId: "m-hydrate-b", createdAt: AT },
			]);
			const select = vi.spyOn(db, "select");
			try {
				const page = await listTediEmailThreads(db, {
					...SCOPE,
					query: "hydrate",
				});
				expect(select).toHaveBeenCalledTimes(3);
				expect(
					page.threads.find((thread) => thread.id === "hydrate-a")
						?.latestMessage,
				).toMatchObject({
					id: "latest-a",
					subject: "hydrate",
					attachments: [{ id: "earlier" }, { id: "later" }],
				});
				expect(
					page.threads
						.find((thread) => thread.id === "hydrate-b")
						?.latestMessage?.attachments.map((attachment) => attachment.id),
				).toEqual(["other"]);
				expect(
					page.threads.find((thread) => thread.id === "hydrate-empty")
						?.latestMessage,
				).toBeNull();
				select.mockClear();
				const detail = await getTediEmailThread(db, {
					...SCOPE,
					threadId: "hydrate-a",
				});
				expect(select).toHaveBeenCalledTimes(2);
				expect(
					detail?.messages.map((message) => [
						message.id,
						message.attachments.map((attachment) => attachment.id),
					]),
				).toEqual([
					["m-hydrate-a", ["old"]],
					["middle-a", []],
					["latest-a", ["earlier", "later"]],
				]);
				expect(
					await getTediEmailThread(db, {
						...SCOPE,
						organizationId: "other",
						threadId: "hydrate-a",
					}),
				).toBeNull();
			} finally {
				select.mockRestore();
			}
		});
	});
}
