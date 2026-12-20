import { coreTable } from "../core-store/client";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	organizations,
	type OrganizationMetadata,
} from "../schema/organizations";
import { setProviderOnboardingConfiguration } from "./organizations/provider-settings";
const config: NonNullable<OrganizationMetadata["providerOnboarding"]> = {
	enabled: true,
	providerAppId: "app",
	providerApiKeyId: "key",
	allowedOrigin: "https://host.example",
	hostTenantArgument: "companyId",
	hostTenantNamespace: "host",
	ownerUserId: "owner",
	ownerEmail: "owner@example.com",
	billingPlanKey: "business",
};
describe("provider onboarding metadata", () => {
	it("updates only the target's protected metadata path and preserves unrelated data", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db.insert(coreTable(db, organizations)).values([
			{
				id: "provider",
				name: "Provider",
				slug: "provider",
				descopeTenantId: "provider",
				metadata: { industryVertical: "automotive" },
			},
			{ id: "other", name: "Other", slug: "other", descopeTenantId: "other" },
		]);
		await expect(
			setProviderOnboardingConfiguration(db, "provider", config),
		).resolves.toEqual({ id: "provider" });
		await setProviderOnboardingConfiguration(db, "provider", {
			...config,
			enabled: false,
		});
		const rows = await db
			.select({ id: organizations.id, metadata: organizations.metadata })
			.from(coreTable(db, organizations));
		expect(rows.find((row) => row.id === "provider")?.metadata).toEqual({
			industryVertical: "automotive",
			providerOnboarding: { ...config, enabled: false },
		});
		expect(
			rows.find((row) => row.id === "other")?.metadata?.providerOnboarding,
		).toBeUndefined();
		await expect(
			setProviderOnboardingConfiguration(db, "missing", config),
		).resolves.toBeNull();
	});
});
