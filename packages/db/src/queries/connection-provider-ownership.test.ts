import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	createConnectionProviderOwnership,
	deleteConnectionProviderOwnership,
	getConnectionProviderOwnershipForOrganization,
	listConnectionProviderSettings,
	setConnectionProviderAccountMode,
} from "./connection-providers";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'Org A', 'org-a'), ('org-b', 'Org B', 'org-b')",
	);
	return fixture;
}
describe("provider ownership on Postgres", () => {
	it("scopes exact app ids to the owning org and cannot transfer an existing owner", async () => {
		const { db } = await fixture();
		await createConnectionProviderOwnership(db, {
			appId: "own",
			organizationId: "org-a",
		});
		await createConnectionProviderOwnership(db, {
			appId: "own",
			organizationId: "org-b",
		});
		expect(
			await getConnectionProviderOwnershipForOrganization(db, "own", "org-a"),
		).toMatchObject({ appId: "own", organizationId: "org-a" });
		expect(
			await getConnectionProviderOwnershipForOrganization(db, "own", "org-b"),
		).toBeUndefined();
		expect(
			await getConnectionProviderOwnershipForOrganization(
				db,
				"legacy",
				"org-a",
			),
		).toBeUndefined();
		await deleteConnectionProviderOwnership(db, "own");
		expect(
			await getConnectionProviderOwnershipForOrganization(db, "own", "org-a"),
		).toBeUndefined();
	});
	it("requires a real organization and removes ownership when it is deleted", async () => {
		const { db, engine } = await fixture();
		await expect(
			createConnectionProviderOwnership(db, {
				appId: "bad",
				organizationId: "missing",
			}),
		).rejects.toThrow();
		await createConnectionProviderOwnership(db, {
			appId: "own",
			organizationId: "org-a",
		});
		await engine.exec("DELETE FROM organizations WHERE id='org-a'");
		expect(
			await getConnectionProviderOwnershipForOrganization(db, "own", "org-a"),
		).toBeUndefined();
	});
});

describe("provider account settings on Postgres", () => {
	it("upserts account mode within one organization", async () => {
		const { db } = await fixture();
		await setConnectionProviderAccountMode(db, {
			organizationId: "org-a",
			providerId: "calendar",
			accountMode: "single",
		});
		await setConnectionProviderAccountMode(db, {
			organizationId: "org-a",
			providerId: "calendar",
			accountMode: "multiple",
		});
		await setConnectionProviderAccountMode(db, {
			organizationId: "org-b",
			providerId: "calendar",
			accountMode: "single",
		});

		expect(await listConnectionProviderSettings(db, "org-a")).toEqual([
			expect.objectContaining({
				organizationId: "org-a",
				providerId: "calendar",
				accountMode: "multiple",
			}),
		]);
		expect(await listConnectionProviderSettings(db, "org-b")).toEqual([
			expect.objectContaining({ accountMode: "single" }),
		]);
	});
});
