import { migratedCoreFixture } from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { billingContractRouter } from "./billing";

const organizationId = "5eed0027-0000-4000-8000-000000000027";

describe("setServiceCreditControls", () => {
	it("stores no controls for an organization without the entitlement", async () => {
		const core = await migratedCoreFixture();
		await core.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)",
			[organizationId, "Example", "example"],
		);
		const client = createRouterClient(billingContractRouter, {
			context: {
				authType: "apikey",
				organizationId,
				userRole: "owner",
				db: core.db,
				env: { ENVIRONMENT: "test", DB: {} },
				headers: new Headers(),
				url: new URL("https://api.tedix.test/rpc/billing"),
				apiKey: {
					id: "key",
					name: "tenant",
					organizationId,
					scopes: ["billing:write"],
				},
			} as unknown as BaseContext,
		});

		await expect(
			client.setServiceCreditControls({ serviceKey: "seo", enabled: false }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			(
				await core.engine.query(
					"SELECT COUNT(*) AS count FROM billing_service_credit_controls",
				)
			).rows[0],
		).toEqual({ count: 0 });
	});
});
