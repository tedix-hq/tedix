import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { putSupportConfiguration } from "@tedix/db/queries/support/configuration";
import { SupportConfigurationSchema } from "@tedix/api-contract/schemas/support";
import { stageSupportEmail } from "./support-email";
describe("support email mapping stub", () => {
	it("deduplicates concurrent and repeated restricted intake without inferring membership, mirroring a body or waking a tedi", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		const db = createDbClient(createD1Facade(sqlite));
		const org = "11111111-1111-4111-8111-111111111111",
			tedi = "22222222-2222-4222-8222-222222222222";
		await putSupportConfiguration(
			db,
			SupportConfigurationSchema.parse({
				platformOrgId: org,
				supportTediId: tedi,
				adminUserId: "admin",
			}),
			new Date().toISOString(),
		);
		const input = {
			organizationId: org,
			tediId: tedi,
			messageId: "saved-mail-1",
			threadId: "saved-thread",
			subject: "Connection question",
		};
		expect(
			await stageSupportEmail({ db }, { ...input, tediId: "another-tedi" }),
		).toBeNull();
		const [id, concurrentId] = await Promise.all([
			stageSupportEmail({ db }, input),
			stageSupportEmail({ db }, input),
		]);
		expect(concurrentId).toBe(id);
		expect(await stageSupportEmail({ db }, input)).toBe(id);
		expect(
			sqlite
				.prepare(
					"select id,disposition,accountable_owner_type,accountable_owner_id from work_items",
				)
				.all(),
		).toEqual([
			{
				id,
				disposition: "proposed",
				accountable_owner_type: "user",
				accountable_owner_id: "admin",
			},
		]);
	});
});
