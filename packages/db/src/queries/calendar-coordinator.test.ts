import { createMigratedPostgres } from "../test/test-postgres";
import { describe, it, expect, onTestFinished } from "vite-plus/test";
import {
	acquireCalendarCoordinatorLease,
	createCalendarCoordinator,
	disableCalendarCoordinator,
	getCalendarCoordinator,
	putCalendarCoordinatorMutation,
	renewCalendarCoordinatorLease,
	updateCalendarCoordinator,
} from "./calendar-coordinator";
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id, name, slug) VALUES ('org', 'org', 'org');
		INSERT INTO os_workspaces (id,organization_id,name,visibility,owner_user_id,created_by_kind,created_by_id) VALUES ('workspace','org','Calendar','private','owner','user','owner');`);
	return db;
}
const row = {
	id: "config",
	organizationId: "org",
	workspaceId: "workspace",
	ownerUserId: "owner",
	revision: 1,
	mode: "active" as const,
	configuration: "{}",
	ownershipSeed: "seed",
	updatedAt: "now",
};
describe("calendar execution lease", () => {
	it("isolates organizations and admits only one exact configuration revision", async () => {
		const db = await fixture();
		await createCalendarCoordinator(db, row);
		const scope = { organizationId: "org", configurationId: "config" };
		expect(
			await getCalendarCoordinator(db, { ...scope, organizationId: "other" }),
		).toBeUndefined();
		expect(
			await acquireCalendarCoordinatorLease(db, scope, 2, "bad", 1000),
		).toBeUndefined();
		const lease = await acquireCalendarCoordinatorLease(
			db,
			scope,
			1,
			"lease",
			1000,
		);
		expect(lease!.fence).toBe(1);
		expect(
			await acquireCalendarCoordinatorLease(db, scope, 1, "other", 1001),
		).toBeUndefined();
		expect(
			await updateCalendarCoordinator(
				db,
				scope,
				1,
				{ mode: "preview", configuration: "{}" },
				1001,
			),
		).toBeUndefined();
	});
	it("revocation invalidates both renewal and ledger writes, including old fence", async () => {
		const db = await fixture();
		await createCalendarCoordinator(db, row);
		const scope = { organizationId: "org", configurationId: "config" };
		const lease = await acquireCalendarCoordinatorLease(
			db,
			scope,
			1,
			"lease",
			1000,
		);
		const mutation = {
			id: "m",
			organizationId: "org",
			configurationId: "config",
			planId: "p",
			actionId: "m",
			state: "intent" as const,
			mutation: "{}",
			updatedAt: "now",
		};
		expect(
			await putCalendarCoordinatorMutation(
				db,
				scope,
				"lease",
				lease!.fence,
				mutation,
				1001,
			),
		).toHaveLength(1);
		await disableCalendarCoordinator(db, scope, 1, "{}");
		expect(
			await renewCalendarCoordinatorLease(
				db,
				scope,
				1,
				"lease",
				lease!.fence,
				1002,
			),
		).toBeUndefined();
		expect(
			await putCalendarCoordinatorMutation(
				db,
				scope,
				"lease",
				lease!.fence,
				mutation,
				1002,
			),
		).toHaveLength(0);
	});
	it("expired leases cannot write even when their identifiers still match", async () => {
		const db = await fixture();
		await createCalendarCoordinator(db, row);
		const scope = { organizationId: "org", configurationId: "config" };
		const lease = await acquireCalendarCoordinatorLease(
			db,
			scope,
			1,
			"lease",
			1000,
		);
		expect(
			await putCalendarCoordinatorMutation(
				db,
				scope,
				"lease",
				lease!.fence,
				{
					id: "m",
					organizationId: "org",
					configurationId: "config",
					planId: "p",
					actionId: "m",
					state: "intent",
					mutation: "{}",
					updatedAt: "now",
				},
				121001,
			),
		).toHaveLength(0);
	});
});
