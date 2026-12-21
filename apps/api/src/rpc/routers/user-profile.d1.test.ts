import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, it } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { userProfileContractRouter } from "./user-profile";

// D1 only: the sync_user_profile_to_memberships trigger has no Postgres
// migration yet. The other profile cases run on Postgres in user-profile.test.ts.
const USER_ID = "00000000-0000-4000-8000-000000000001";

const { userContext } = bindTestContexts({
	organizationId: null,
	url: "https://api.tedix.test/rpc/userProfile",
	user: {
		tenantId: null,
		permissions: ["apps:read"],
		sub: "descope-1",
		userId: USER_ID,
	},
});

it("copies a profile name change onto the person's member rows on D1", async () => {
	using sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO users (id,email,name,profile_revision,updated_at)
		VALUES ('${USER_ID}','owner@example.com','Old Name',1,'2026-09-25T00:00:00.000Z');
		INSERT INTO organization_members
			(id,organization_id,user_id,descope_user_id,email,name,role,status)
		VALUES ('member-1','org-1','${USER_ID}','descope-1','owner@example.com','Old Name','owner','active');
	`);
	const client = createRouterClient(userProfileContractRouter, {
		context: userContext({
			db: createDbClient(createD1Facade(sqlite)),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
		}),
	});
	await client.updateMine({ name: "New Name", expectedRevision: 1 });
	expect(
		sqlite
			.prepare("SELECT name FROM organization_members WHERE user_id = ?")
			.all(USER_ID),
	).toEqual([{ name: "New Name" }]);
});
