import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import { organizations } from "../schema/organizations";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { appTools } from "../schema/tools";
import {
	listAppReferenceMetadataByOrganization,
	listAppReferenceMetadataBySlugs,
} from "./apps";
import { listConnectionToolPoliciesByAppIds } from "./tools/discovery";

function makeReadDb() {
	const selections: string[][] = [];
	let queryCount = 0;
	const node = {
		from: () => node,
		where: async () => {
			queryCount += 1;
			return [];
		},
	};
	return {
		db: {
			select: (selection: Record<string, unknown>) => {
				selections.push(Object.keys(selection));
				return node;
			},
		} as unknown as DbClient,
		selections,
		queryCount: () => queryCount,
	};
}

describe("connection reference bulk queries", () => {
	it("uses a narrow organization-scoped app seed projection", async () => {
		const mock = makeReadDb();
		await listAppReferenceMetadataByOrganization(mock.db, "org-1");

		expect(mock.queryCount()).toBe(1);
		expect(mock.selections).toEqual([
			["id", "slug", "name", "organizationId", "metadata"],
		]);
	});

	it("binds narrow app metadata projections as one JSON id set", async () => {
		const mock = makeReadDb();
		await listAppReferenceMetadataBySlugs(
			mock.db,
			Array.from({ length: 51 }, (_, index) => `app-${index}`),
		);

		expect(mock.queryCount()).toBe(1);
		expect(mock.selections).toEqual([
			["id", "slug", "name", "organizationId", "metadata"],
		]);
	});

	it("reads tool policies beyond 100 ids with a single ID set", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db
			.insert(coreTable(db, organizations))
			.values({ id: "org", name: "Org", slug: "org" });
		const ids = Array.from({ length: 151 }, (_, index) => `app-${index}`);
		for (const appId of [...ids, "outside"]) {
			await db
				.insert(coreTable(db, apps))
				.values({ id: appId, slug: appId, name: appId, organizationId: "org" });
			await db.insert(coreTable(db, appTools)).values({
				id: appId,
				appId,
				toolId: "read",
				title: "Read",
				toolTypeId: "rpc",
				config: {
					auth: {
						type: "oauth",
						connectionId: "connection",
						scope: "tenant",
						credentialScope: "user",
						connectionInstanceId: "00000000-0000-4000-8000-000000000001",
					},
				},
			});
		}
		const rows = await listConnectionToolPoliciesByAppIds(db, ids);
		expect(rows.map((row) => row.appId).sort()).toEqual([...ids].sort());
		expect(rows[0]).toMatchObject({
			toolId: "read",
			authType: "oauth",
			connectionId: "connection",
			connectionScope: "user",
			connectionInstanceId: "00000000-0000-4000-8000-000000000001",
		});
	});

	it("binds narrow tool config projections as one JSON id set", async () => {
		const mock = makeReadDb();
		await listConnectionToolPoliciesByAppIds(
			mock.db,
			Array.from({ length: 51 }, (_, index) => `app-${index}`),
		);

		expect(mock.queryCount()).toBe(1);
		expect(mock.selections).toEqual([
			[
				"appId",
				"toolId",
				"title",
				"meta",
				"authType",
				"connectionId",
				"connectionScope",
				"connectionInstanceId",
			],
		]);
	});
});
