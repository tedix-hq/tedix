import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { withD1Ledger } from "../d1-ledger";
import { policyPacks } from "../schema-pg/tables/organizations";
import { createMigratedPostgres } from "../test/test-postgres";
import { getActiveSystemPolicy } from "./control-plane/system-policy";
import { getInstallationTrustPolicy } from "./installation-trust";

const policy = {
	version: 1,
	aggregate: {
		sharedSourceOrganizationIds: ["org-publisher"],
		aggregateHostOrganizationIds: ["org-host"],
	},
};

async function fixture() {
	const queries: string[] = [];
	const { db, pg, engine, close } = await createMigratedPostgres((query) =>
		queries.push(query),
	);
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-publisher', 'Publisher', 'publisher'), ('org-host', 'Host', 'host')",
	);
	const insert = (overrides: Record<string, unknown> = {}) =>
		pg.insert(policyPacks).values({
			id: "trust-1",
			name: "Installation trust",
			slug: "installation-trust",
			scope: "system",
			organizationId: null,
			target: "shared",
			status: "active",
			version: 1,
			publishedAt: "2026-01-01T00:00:00.000Z",
			publishedBy: "platform-operator",
			definition: { installationTrust: policy },
			...overrides,
		} as typeof policyPacks.$inferInsert);
	return { db, insert, queries };
}

describe("installation trust authority", () => {
	it("shares system heads across slugs only within an invocation", async () => {
		const { db, insert, queries } = await fixture();
		await insert();
		await insert({ id: "other", slug: "other" });
		queries.length = 0;
		await withD1Ledger("request", async () => {
			expect(await getInstallationTrustPolicy(db)).toEqual(policy);
			expect(await getActiveSystemPolicy(db, "other")).not.toBeNull();
			await Promise.all(
				Array.from({ length: 16 }, () => getActiveSystemPolicy(db, "other")),
			);
			expect(queries).toEqual([expect.stringContaining('from "policy_packs"')]);
		});
		await insert({ id: "revoked", version: 2, status: "archived" });
		await withD1Ledger("next request", async () => {
			expect(await getInstallationTrustPolicy(db)).toBeNull();
		});
	});

	it("requires an exact ownerless system publication", async () => {
		for (const overrides of [
			{ organizationId: "org-publisher" },
			{ scope: "organization" },
			{ target: "app" },
			{ status: "draft" },
			{ status: "archived" },
			{ publishedAt: "invalid" },
			{ publishedBy: "" },
		]) {
			const { db, insert } = await fixture();
			await insert(overrides);
			expect(await getInstallationTrustPolicy(db)).toBeNull();
		}
	});

	it("follows the published revision without trusting organization lookalikes", async () => {
		const { db, insert } = await fixture();
		await insert();
		await insert({ id: "trust-2", version: 2 });
		await insert({
			id: "tenant-trust",
			scope: "organization",
			organizationId: "org-host",
			version: 9,
		});
		expect(await getInstallationTrustPolicy(db)).toEqual(policy);
	});

	it("does not revive a previous grant when its head is revoked or malformed", async () => {
		for (const override of [
			{ status: "archived" },
			{ definition: { installationTrust: { ...policy, version: 2 } } },
			{ definition: { installationTrust: policy, unexpectedAuthority: true } },
			{
				definition: {
					installationTrust: {
						...policy,
						aggregate: { ...policy.aggregate, unexpectedAuthority: true },
					},
				},
			},
		]) {
			const { db, insert } = await fixture();
			await insert();
			await insert({ id: "trust-2", version: 2, ...override });
			expect(await getInstallationTrustPolicy(db)).toBeNull();
		}
	});

	it("keeps reading published revisions with retired scan data and an approval posture", async () => {
		const { db, insert } = await fixture();
		await insert({
			definition: {
				installationTrust: {
					...policy,
					catalogScan: {
						endpoints: [{ url: "https://old-tools.example/mcp" }],
					},
				},
				governancePolicy: { requireExplicitThirdPartyApprovalPolicy: false },
			},
		});
		expect(await getInstallationTrustPolicy(db)).toEqual(policy);
	});
});
