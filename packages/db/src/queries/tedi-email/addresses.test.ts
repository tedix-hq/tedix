import { describe, expect, it } from "vite-plus/test";
import { createMailboxFixture } from "../../test/tedi-email";
import {
	createTediEmailAddress,
	deleteTediEmailAddress,
	getTediEmailAddressById,
	listTediEmailAddressRequests,
	TediEmailAddressConflictError,
	TediEmailAddressInvalidError,
	updateTediEmailAddressStatus,
} from "./addresses";

async function fixture() {
	const store = await createMailboxFixture();
	await store.engine.exec(`
		INSERT INTO tedi_email_addresses (id, organization_id, tedi_id, address, local_part, domain, kind, status)
		VALUES ('addr-1', 'org-1', 'tedi-1', 'worker@tedix.tech', 'worker', 'tedix.tech', 'primary', 'reserved');
	`);
	return store;
}

describe("tedi email address tenant-scoped writes", () => {
	it("updates routing policy without touching status when status is omitted", async () => {
		const { db } = await fixture();
		const row = await updateTediEmailAddressStatus(db, {
			id: "addr-1",
			tediId: "tedi-1",
			organizationId: "org-1",
			routingPolicy: { allowedSenders: ["@example.com"] },
		});
		expect(row).toMatchObject({
			status: "reserved",
			routingPolicy: { allowedSenders: ["@example.com"] },
		});
	});

	it("deletes only inside the owning tedi and organization", async () => {
		const { db } = await fixture();
		await expect(
			deleteTediEmailAddress(db, {
				id: "addr-1",
				tediId: "tedi-1",
				organizationId: "org-9",
			}),
		).resolves.toBeNull();
		await expect(
			deleteTediEmailAddress(db, {
				id: "addr-1",
				tediId: "tedi-1",
				organizationId: "org-1",
			}),
		).resolves.toMatchObject({ id: "addr-1", address: "worker@tedix.tech" });
		await expect(getTediEmailAddressById(db, "addr-1")).resolves.toBeNull();
	});
});

describe("listTediEmailAddressRequests", () => {
	it("returns the real match count when the page limit is smaller", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO tedi_email_addresses (id, organization_id, tedi_id, address, local_part, domain, kind, status)
			SELECT 'bulk-' || i, 'org-1', 'tedi-1', 'bulk' || i || '@tedix.tech', 'bulk' || i, 'tedix.tech', 'alias', 'reserved'
			FROM generate_series(0, 148) AS i;
			INSERT INTO tedi_email_addresses (id, organization_id, tedi_id, address, local_part, domain, status)
			VALUES ('active-1', 'org-1', 'tedi-1', 'active@tedix.tech', 'active', 'tedix.tech', 'active');
		`);

		const result = await listTediEmailAddressRequests(db, {
			organizationId: "org-1",
			status: "reserved",
			limit: 50,
		});

		expect(result.addresses).toHaveLength(50);
		expect(result.total).toBe(150);
	});
});

describe("createTediEmailAddress failures", () => {
	const input = {
		tediId: "tedi-1",
		organizationId: "org-1",
		kind: "primary" as const,
	};

	it("reports a conflict only for a real duplicate and is idempotent for the owner", async () => {
		const { db } = await fixture();
		await expect(
			createTediEmailAddress(db, { ...input, address: "Worker@tedix.tech" }),
		).resolves.toMatchObject({ id: "addr-1" });
		await expect(
			createTediEmailAddress(db, {
				...input,
				tediId: "tedi-2",
				address: "worker@tedix.tech",
			}),
		).rejects.toBeInstanceOf(TediEmailAddressConflictError);
	});

	it("rethrows a non-unique insert failure instead of reporting a conflict", async () => {
		const { db } = await fixture();
		const failure = new Error("network connection lost");
		const broken = Object.create(db, {
			insert: {
				value: () => {
					throw failure;
				},
			},
		});
		await expect(
			createTediEmailAddress(broken, {
				...input,
				address: "worker@tedix.tech",
			}),
		).rejects.toBe(failure);
	});

	it("rejects an address without a domain", async () => {
		const { db } = await fixture();
		await expect(
			createTediEmailAddress(db, { ...input, address: "worker" }),
		).rejects.toBeInstanceOf(TediEmailAddressInvalidError);
	});
});
