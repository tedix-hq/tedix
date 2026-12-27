import { describe, expect, it } from "vite-plus/test";
import { createMailboxFixture } from "../../test/tedi-email";
import { ingestInboundTediEmail } from "./delivery";
import { getTediEmailThread } from "./threads";

const SCOPE = { tediId: "tedi-1", organizationId: "org-1" };
const ROOT = "<root@acme.example>";

function mail(senderTrust: "trusted" | "untrusted", from: string) {
	return {
		...SCOPE,
		to: "acme@tedix.tech",
		from,
		subject: "Re: Invoice 42",
		textBody: "body",
		senderTrust,
		inReplyTo: ROOT,
		references: [ROOT],
	};
}

// In-Reply-To, References and the subject are written by the sender. A
// stranger naming a verified correspondent's thread must get a thread of its
// own, marked unverified, while the correspondent's own replies still join.
describe("inbound thread selection by sender trust", () => {
	it("keeps an unverified sender out of a trusted thread it names", async () => {
		const { db } = await createMailboxFixture();
		const trusted = await ingestInboundTediEmail(db, {
			...mail("trusted", "ana@acme.example"),
			messageIdHeader: ROOT,
			inReplyTo: null,
			references: [],
		});

		const forged = await ingestInboundTediEmail(db, {
			...mail("untrusted", "stranger@example.net"),
			messageIdHeader: "<forged@example.net>",
		});
		expect(forged.thread.id).not.toBe(trusted.thread.id);
		expect(forged.thread.senderTrust).toBe("untrusted");
		expect(forged.message.threadId).toBe(forged.thread.id);

		// A changed subject rules out the subject fallback: only References match.
		const reply = await ingestInboundTediEmail(db, {
			...mail("trusted", "ana@acme.example"),
			messageIdHeader: "<reply@acme.example>",
			subject: "Payment sent",
			inReplyTo: null,
			references: ["<unknown@acme.example>", ROOT],
		});
		expect(reply.thread.id).toBe(trusted.thread.id);

		const again = await ingestInboundTediEmail(db, {
			...mail("untrusted", "stranger@example.net"),
			messageIdHeader: "<forged-2@example.net>",
		});
		expect(again.thread.id).toBe(forged.thread.id);
	});
});

describe("inbound thread timestamps", () => {
	it("keeps the latest timestamp when an older message arrives late", async () => {
		const { db } = await createMailboxFixture();
		await ingestInboundTediEmail(db, {
			...mail("trusted", "ana@acme.example"),
			messageIdHeader: ROOT,
			receivedAt: "2026-10-23T12:00:00.000Z",
		});
		const delayed = await ingestInboundTediEmail(db, {
			...mail("trusted", "ana@acme.example"),
			messageIdHeader: "<delayed@acme.example>",
			receivedAt: "2026-10-22T12:00:00.000Z",
		});
		expect(delayed.thread.lastMessageAt).toBe("2026-10-23T12:00:00.000Z");
		expect(delayed.thread.unreadCount).toBe(2);
		expect(delayed.message.receivedAt).toBe("2026-10-22T12:00:00.000Z");
	});

	// The newer message goes first: an update computed from the thread row each
	// call read earlier would then store the older timestamp and lose a count.
	it("keeps concurrent arrivals monotonic", async () => {
		const { db } = await createMailboxFixture();
		const root = await ingestInboundTediEmail(db, {
			...mail("trusted", "ana@acme.example"),
			messageIdHeader: ROOT,
			receivedAt: "2026-10-21T12:00:00.000Z",
		});
		await Promise.all(
			["2026-10-23T12:00:00.000Z", "2026-10-22T12:00:00.000Z"].map(
				(receivedAt, index) =>
					ingestInboundTediEmail(db, {
						...mail("trusted", "ana@acme.example"),
						messageIdHeader: `<concurrent-${index}@acme.example>`,
						receivedAt,
					}),
			),
		);
		const stored = await getTediEmailThread(db, {
			...SCOPE,
			threadId: root.thread.id,
		});
		expect(stored?.thread.lastMessageAt).toBe("2026-10-23T12:00:00.000Z");
		expect(stored?.thread.unreadCount).toBe(3);
		expect(
			stored?.messages.map((message) => message.receivedAt).sort(),
		).toEqual([
			"2026-10-21T12:00:00.000Z",
			"2026-10-22T12:00:00.000Z",
			"2026-10-23T12:00:00.000Z",
		]);
	});
});

describe("inbound delivery retries", () => {
	it("leaves nothing behind after a failed write and stores the retry once", async () => {
		const { db } = await createMailboxFixture();
		const delivery = {
			...mail("trusted", "ana@acme.example"),
			messageIdHeader: ROOT,
			deliveryKey: "a".repeat(64),
		};
		// A size the column rejects fails the write after the thread and message.
		await expect(
			ingestInboundTediEmail(db, {
				...delivery,
				attachments: [{ size: Number.MAX_VALUE }],
			}),
		).rejects.toThrow();
		const stored = await ingestInboundTediEmail(db, delivery);
		const again = await ingestInboundTediEmail(db, delivery);

		expect(again).toMatchObject({
			duplicate: true,
			message: { id: stored.message.id },
		});
		const read = await getTediEmailThread(db, {
			...SCOPE,
			threadId: stored.thread.id,
		});
		expect(read?.messages).toHaveLength(1);
		expect(read?.thread.unreadCount).toBe(1);
	});
});
