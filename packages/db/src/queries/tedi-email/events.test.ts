import { describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { tediEmailMessages, tediEmailThreads } from "../../schema/tedi-email";
import { createMailboxFixture } from "../../test/tedi-email";
import { recordTediEmailOutcome } from "./events";
import {
	countRecentInboundTediEmailMessages,
	findUniqueInboundTediEmailMessageIdentityByHeader,
	getInboundTediEmailMessageIdentity,
} from "./messages";

async function fixture() {
	const { db, engine } = await createMailboxFixture();
	async function insert(
		id: string,
		overrides: Partial<typeof tediEmailMessages.$inferInsert> = {},
	) {
		const message: typeof tediEmailMessages.$inferInsert = {
			id,
			threadId: `thread-${id}`,
			organizationId: "org-1",
			tediId: "tedi-1",
			direction: "inbound",
			fromAddr: "sender@example.com",
			to: [],
			subject: "Message",
			status: "received",
			...overrides,
		};
		await db
			.insert(coreTable(db, tediEmailThreads))
			.values({
				id: message.threadId,
				organizationId: message.organizationId,
				tediId: message.tediId,
				subjectNorm: "message",
				lastMessageAt: "2026-01-01T00:01:00Z",
			})
			.onConflictDoNothing();
		await db.insert(coreTable(db, tediEmailMessages)).values(message);
	}
	return { db, engine, insert };
}

describe("content-free email outcome receipts", () => {
	it("requires an inbound identity and exact tenant-scoped RFC Message-ID", async () => {
		const { db, insert } = await fixture();
		await insert("a", { messageIdHeader: "<same@example.org>" });
		await insert("b", {
			organizationId: "org-2",
			tediId: "tedi-2",
			messageIdHeader: "<same@example.org>",
		});
		await insert("c", {
			messageIdHeader: "<sent@example.org>",
			direction: "outbound",
		});
		expect(await getInboundTediEmailMessageIdentity(db, "a")).toMatchObject({
			id: "a",
			organizationId: "org-1",
		});
		await expect(
			getInboundTediEmailMessageIdentity(db, "c"),
		).resolves.toBeNull();
		await expect(
			findUniqueInboundTediEmailMessageIdentityByHeader(db, {
				tediId: "tedi-1",
				messageIdHeader: "<same@example.org>",
			}),
		).resolves.toMatchObject({ status: "found", message: { id: "a" } });
		await expect(
			findUniqueInboundTediEmailMessageIdentityByHeader(db, {
				tediId: "tedi-1",
				messageIdHeader: "same@example.org",
			}),
		).resolves.toEqual({ status: "missing" });
		await insert("d", { messageIdHeader: "<same@example.org>" });
		await expect(
			findUniqueInboundTediEmailMessageIdentityByHeader(db, {
				tediId: "tedi-1",
				messageIdHeader: "<same@example.org>",
			}),
		).resolves.toEqual({ status: "ambiguous" });
	});

	it("idempotently records identical observations and rejects contradictory retries", async () => {
		const { db, engine, insert } = await fixture();
		await insert("message-1", { threadId: "thread-1" });
		const message = {
			id: "message-1",
			threadId: "thread-1",
			tediId: "tedi-1",
			organizationId: "org-1",
		};
		const input = {
			kind: "runtime_turn" as const,
			message,
			runId: "run-1",
			result: "completed" as const,
			elapsedMs: 123,
			replied: false,
		};
		const first = await recordTediEmailOutcome(db, input);
		const repeated = await recordTediEmailOutcome(db, input);
		expect(first.duplicate).toBe(false);
		expect(repeated).toEqual({ id: first.id, duplicate: true });
		await expect(
			recordTediEmailOutcome(db, { ...input, replied: true }),
		).rejects.toThrow("Conflicting email outcome observation");
		const { rows } = await engine.query(
			"SELECT event_type, payload_json FROM tedi_email_events",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.event_type).toBe("runtime_turn_outcome");
		expect(rows[0]!.payload_json).toEqual({
			runId: "run-1",
			elapsedMs: 123,
			result: "completed",
			replied: false,
		});
	});

	it("attributes dispatch observations to email ingress", async () => {
		const { db, engine, insert } = await fixture();
		await insert("message-1", { threadId: "thread-1" });
		await recordTediEmailOutcome(db, {
			kind: "worker_dispatch",
			message: {
				id: "message-1",
				threadId: "thread-1",
				tediId: "tedi-1",
				organizationId: "org-1",
			},
			result: "sdk_returned",
			elapsedMs: 42,
		});
		const { rows } = await engine.query(
			"SELECT provider FROM tedi_email_events",
		);
		expect(rows[0]?.provider).toBe("email-ingress");
	});
});

describe("recent inbound volume for sender rate limiting", () => {
	it("counts one tedi's inbound mail inside the window, minus excluded senders", async () => {
		const { db, insert } = await fixture();
		const now = Date.now();
		const at = (minutesAgo: number) =>
			new Date(now - minutesAgo * 60_000).toISOString();
		await insert("a", {
			tediId: "tedi-1",
			direction: "inbound",
			fromAddr: "x@spam.example",
			receivedAt: at(1),
		});
		await insert("b", {
			tediId: "tedi-1",
			direction: "inbound",
			fromAddr: "y@spam.example",
			receivedAt: at(5),
		});
		await insert("c", {
			tediId: "tedi-1",
			direction: "inbound",
			fromAddr: "Ada@Example.COM",
			receivedAt: at(2),
		});
		await insert("d", {
			tediId: "tedi-1",
			direction: "inbound",
			fromAddr: "z@spam.example",
			receivedAt: at(30),
		});
		await insert("e", {
			tediId: "tedi-1",
			direction: "outbound",
			fromAddr: "tedi@tedix.tech",
			receivedAt: at(1),
		});
		await insert("f", {
			tediId: "tedi-2",
			direction: "inbound",
			fromAddr: "x@spam.example",
			receivedAt: at(1),
		});
		const sinceIso = at(10);
		await expect(
			countRecentInboundTediEmailMessages(db, {
				tediId: "tedi-1",
				organizationId: "org-1",
				sinceIso,
			}),
		).resolves.toBe(3);
		await expect(
			countRecentInboundTediEmailMessages(db, {
				tediId: "tedi-1",
				organizationId: "org-1",
				sinceIso,
				excludeFromAddrs: ["ada@example.com"],
			}),
		).resolves.toBe(2);
	});

	it("excludes 20 recent messages from an allowed domain at the end of the allowlist", async () => {
		const { db, insert } = await fixture();
		const addSender = (id: string, fromAddr: string) =>
			insert(id, {
				threadId: "thread-1",
				fromAddr,
				receivedAt: "2026-01-01T00:01:00Z",
			});
		for (let index = 0; index < 20; index++) {
			await addSender(`message-${index}`, "x@trusted.example");
		}
		const longDomain = `${"a".repeat(55)}.example`;
		const params = {
			tediId: "tedi-1",
			organizationId: "org-1",
			sinceIso: "2026-01-01T00:00:00Z",
			excludeFromAddrs: [
				...Array.from(
					{ length: 197 },
					(_, index) => `sender-${index}@example.com`,
				),
				"@other_domain.example",
				`@${longDomain}`,
				"@Trusted.Example",
			],
		};
		await expect(countRecentInboundTediEmailMessages(db, params)).resolves.toBe(
			0,
		);
		await addSender("subdomain", "x@sub.trusted.example");
		await addSender("wildcard-lookalike", "x@other-domain.example");
		await addSender("long-domain", `x@${longDomain}`);
		await expect(countRecentInboundTediEmailMessages(db, params)).resolves.toBe(
			2,
		);
	});
});
