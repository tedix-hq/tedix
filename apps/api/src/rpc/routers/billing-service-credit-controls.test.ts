import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { billingContractRouter } from "./billing";

const organizationId = "5eed0027-0000-4000-8000-000000000027";

describe("setServiceCreditControls", () => {
	it("stores no controls for an organization without the entitlement", async () => {
		const sqlite = createMigratedSqlite();
		sqlite
			.prepare("INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)")
			.run(organizationId, "Example", "example");
		const client = createRouterClient(billingContractRouter, {
			context: {
				authType: "apikey",
				organizationId,
				userRole: "owner",
				db: createDbClient(createD1Facade(sqlite)),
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
			sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM billing_service_credit_controls",
				)
				.get(),
		).toEqual({ count: 0 });
	});
});
