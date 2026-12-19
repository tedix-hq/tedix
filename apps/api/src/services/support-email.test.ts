import { describe, expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { putSupportConfiguration } from "@tedix/db/queries/support/configuration";
import { SupportConfigurationSchema } from "@tedix/api-contract/schemas/support";
import { stageSupportEmail } from "./support-email";
describe("support email mapping stub", () => {
	it("deduplicates concurrent and repeated restricted intake without inferring membership, mirroring a body or waking a tedi", async () => {
		const { db, engine } = await migratedCoreFixture();
		const org = "11111111-1111-4111-8111-111111111111",
			tedi = "22222222-2222-4222-8222-222222222222";
		await engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Support', 'support')",
			[org],
		);
		await engine.query(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1, $2, 'Support', 'support')",
			[tedi, org],
		);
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
			(
				await engine.query(
					"select id,disposition,accountable_owner_type,accountable_owner_id from work_items",
				)
			).rows,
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
