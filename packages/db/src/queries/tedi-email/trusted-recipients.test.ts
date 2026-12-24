import { describe, expect, it } from "vite-plus/test";
import { createMailboxFixture } from "../../test/tedi-email";
import {
	addTediEmailTrustedRecipient,
	buildListActiveTediEmailTrustedRecipientsStatement,
	listTediEmailTrustedRecipients,
	revokeTediEmailTrustedRecipient,
} from "./trusted-recipients";

const scope = { organizationId: "org-1", tediId: "tedi-1" };

describe("tedi email trusted recipients", () => {
	it("adds idempotently through one batch and lists only the owning tedi", async () => {
		const { db } = await createMailboxFixture();
		const first = await addTediEmailTrustedRecipient(db, {
			...scope,
			address: "partner@example.com",
			createdBy: "user:u1",
		});
		const again = await addTediEmailTrustedRecipient(db, {
			...scope,
			address: "partner@example.com",
			createdBy: "user:u2",
		});
		expect(first.created).toBe(true);
		expect(again).toMatchObject({
			created: false,
			recipient: { id: first.recipient.id, createdBy: "user:u1" },
		});
		await addTediEmailTrustedRecipient(db, {
			organizationId: "org-1",
			tediId: "tedi-2",
			address: "other@example.com",
			createdBy: "user:u1",
		});
		const listed = await listTediEmailTrustedRecipients(db, scope);
		expect(listed.map((row) => row.address)).toEqual(["partner@example.com"]);
		await expect(
			listTediEmailTrustedRecipients(db, { ...scope, organizationId: "org-9" }),
		).resolves.toEqual([]);
	});

	it("revokes only inside scope and allows the address to be added again", async () => {
		const { db } = await createMailboxFixture();
		const { recipient } = await addTediEmailTrustedRecipient(db, {
			...scope,
			address: "partner@example.com",
			createdBy: "user:u1",
		});
		await expect(
			revokeTediEmailTrustedRecipient(db, {
				...scope,
				organizationId: "org-9",
				id: recipient.id,
				revokedBy: "user:u1",
			}),
		).resolves.toBeNull();
		const revoked = await revokeTediEmailTrustedRecipient(db, {
			...scope,
			id: recipient.id,
			revokedBy: "user:u1",
		});
		expect(revoked).toMatchObject({ id: recipient.id, revokedBy: "user:u1" });
		expect(revoked?.revokedAt).toBeTruthy();
		await expect(
			revokeTediEmailTrustedRecipient(db, {
				...scope,
				id: recipient.id,
				revokedBy: "user:u1",
			}),
		).resolves.toBeNull();
		await expect(listTediEmailTrustedRecipients(db, scope)).resolves.toEqual(
			[],
		);
		const readded = await addTediEmailTrustedRecipient(db, {
			...scope,
			address: "partner@example.com",
			createdBy: "user:u1",
		});
		expect(readded.created).toBe(true);
		const history = await listTediEmailTrustedRecipients(db, {
			...scope,
			includeRevoked: true,
		});
		expect(history).toHaveLength(2);
	});

	it("composes the active-list read into a batch", async () => {
		const { db } = await createMailboxFixture();
		await addTediEmailTrustedRecipient(db, {
			...scope,
			address: "partner@example.com",
			createdBy: "user:u1",
		});
		const [mine, theirs] = await db.batch([
			buildListActiveTediEmailTrustedRecipientsStatement(db, scope),
			buildListActiveTediEmailTrustedRecipientsStatement(db, {
				...scope,
				tediId: "tedi-2",
			}),
		]);
		expect(mine.map((row) => row.address)).toEqual(["partner@example.com"]);
		expect(theirs).toEqual([]);
	});
});
