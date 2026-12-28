import { eq } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { organizations, auditEvents } from "../schema-pg/tables/access";
import { updateOrganization } from "./organizations/records";

const occurredAt = new Date("2026-11-01T00:00:00.000Z");
const metadata = { previousValue: "Example", enabled: true, nested: { n: 2 } };

it("stores the exact occurredAt timestamp and JSON metadata inside the update batch", async () => {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db
		.insert(organizations)
		.values({ id: "org-1", name: "Example", slug: "example" });
	const event = {
		id: "audit-1",
		organizationId: "org-1",
		actorId: "admin-1",
		actorType: "user" as const,
		action: "organization.updated",
		resourceType: "organization",
		resourceId: "org-1",
		occurredAt,
		metadata,
		ignoreDuplicates: true,
	};
	await updateOrganization(db, "org-1", { name: "Renamed" }, event);
	// A redelivery with the same deterministic id must not rewrite the row.
	await updateOrganization(
		db,
		"org-1",
		{ name: "Renamed Again" },
		{ ...event, occurredAt: new Date("2026-11-02T00:00:00.000Z") },
	);
	const read = db
		.select()
		.from(auditEvents)
		.where(eq(auditEvents.id, "audit-1"));
	const rows = await read;
	expect(rows).toHaveLength(1);
	expect(rows[0]?.timestamp).toEqual(occurredAt);
	expect(rows[0]?.metadata).toEqual(metadata);
	expect(await db.batch([read])).toEqual([rows]);
});
