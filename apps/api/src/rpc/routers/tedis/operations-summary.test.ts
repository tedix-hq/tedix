import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { getDelegationProfile } from "@tedix/db/queries/earned-delegation/delegation-profile";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, test, vi } from "vite-plus/test";
import { userContext } from "../../test-context";
import { listOperationsSummariesProcedure } from "./operations-summary";

vi.mock(
	import("@tedix/db/queries/earned-delegation/delegation-profile"),
	async (original) => {
		const module = await original();
		return {
			...module,
			getDelegationProfile: vi.fn(module.getDelegationProfile),
		};
	},
);

test("bounds query fan-out while returning the full roster in order without IDs", async () => {
	const orgId = "org-test";
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insert = sqlite.prepare(
		"INSERT INTO tedis(id, organization_id, name, slug, status) VALUES (?, ?, ?, ?, 'active')",
	);
	for (let index = 0; index < 53; index++) {
		const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
		insert.run(id, orgId, `Tedi ${index}`, `tedi-${index}`);
	}
	const db = createDbClient(createD1Facade(sqlite));
	const roster = await getTedisByOrganization(db, orgId);
	const client = createRouterClient(
		{ list: listOperationsSummariesProcedure },
		{
			context: userContext({ db, organizationId: orgId, userRole: "owner" }),
		},
	);

	const profile = vi.mocked(getDelegationProfile);
	const loadProfile = profile.getMockImplementation()!;
	let inFlight = 0;
	let peak = 0;
	profile.mockImplementation(async (...args) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		try {
			return await loadProfile(...args);
		} finally {
			inFlight--;
		}
	});

	const { data } = await client.list();
	expect(peak).toBeLessThanOrEqual(4);
	expect(data.map(({ tediId }) => tediId)).toEqual(roster.map(({ id }) => id));
});
