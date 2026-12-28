import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { getTediSubmissionInputEvent } from "./runtime-submission-bridge";
import { organizations } from "../schema-pg/tables/access";
import { tediRuntimeEvents, tedis } from "../schema-pg/tables/tedis";

describe("submission input", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db.insert(organizations).values([
			{ id: "org-a", name: "A", slug: "a" },
			{ id: "org-b", name: "B", slug: "b" },
		]);
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-a",
				organizationId: "org-a",
				name: "A",
				slug: "a",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-b",
				organizationId: "org-a",
				name: "B",
				slug: "b",
			},
		]);
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	it("recovers the earliest received input with decoded JSON only within its organization, tedi and run", async () => {
		const input = { organizationId: "org-a", tediId: "tedi-a", runId: "run-a" };
		const base = {
			...input,
			kind: "message.received" as const,
			runtimeBackend: "codex" as const,
			conversationId: "conversation-a",
			payload: { content: "original", nested: { enabled: true } },
			createdAt: "2026-08-01T00:00:00.000Z",
		};
		await db.insert(tediRuntimeEvents).values([
			{ ...base, id: "other-org", organizationId: "org-b" },
			{ ...base, id: "other-tedi", tediId: "tedi-b" },
			{ ...base, id: "other-run", runId: "run-b" },
			{ ...base, id: "other-kind", kind: "message.completed" },
			{
				...base,
				id: "later",
				createdAt: "2026-08-03T00:00:00.000Z",
				payload: { content: "later" },
			},
			{ ...base, id: "first", createdAt: "2026-08-02T00:00:00.000Z" },
		]);
		expect(await getTediSubmissionInputEvent(db, input)).toEqual({
			conversationId: base.conversationId,
			payload: base.payload,
		});
		expect(
			await getTediSubmissionInputEvent(db, { ...input, runId: "missing" }),
		).toBeUndefined();
	});
});
