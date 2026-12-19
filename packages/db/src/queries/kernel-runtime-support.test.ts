import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { getActivePolicyPackDefinition } from "./kernel-runtime-support";

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org', 'org'), ('org-2', 'Other Org', 'other-org')
	`);
	return { db, engine };
}

describe("getActivePolicyPackDefinition", () => {
	it("falls back to the newest published system default for a fresh organization", async () => {
		const { db, engine } = await setup();
		await engine.exec(`
			INSERT INTO policy_packs
				(id, organization_id, name, slug, scope, status, version, target, definition, published_at)
			VALUES
				('system-v1', NULL, 'System Default', 'system-default', 'system', 'active', 1, 'tedi', '{"version":1}', '2026-01-01T00:00:00.000Z'),
				('system-v2', NULL, 'System Default', 'system-default', 'system', 'active', 2, 'tedi', '{"version":2}', '2026-02-01T00:00:00.000Z'),
				('system-v3', NULL, 'System Default', 'system-default', 'system', 'draft', 3, 'tedi', '{"version":3}', '2026-03-01T00:00:00.000Z');
		`);

		expect(await getActivePolicyPackDefinition(db, "org-1")).toEqual({
			version: 2,
		});
	});

	it("keeps an organization policy authoritative over the system default", async () => {
		const { db, engine } = await setup();
		await engine.exec(`
			INSERT INTO policy_packs
				(id, organization_id, name, slug, scope, status, version, target, definition, published_at)
			VALUES
				('system-v2', NULL, 'System Default', 'system-default', 'system', 'active', 2, 'tedi', '{"source":"system"}', '2026-02-01T00:00:00.000Z'),
				('org-v1', 'org-1', 'Org Policy', 'org-policy', 'organization', 'active', 1, 'tedi', '{"source":"organization"}', '2026-03-01T00:00:00.000Z');
		`);

		expect(await getActivePolicyPackDefinition(db, "org-1")).toEqual({
			source: "organization",
		});
		expect(await getActivePolicyPackDefinition(db, "org-2")).toEqual({
			source: "system",
		});
	});

	it("uses the newest active organization policy revision", async () => {
		const { db, engine } = await setup();
		await engine.exec(`
			INSERT INTO policy_packs
				(id, organization_id, name, slug, scope, status, version, target, definition, published_at)
			VALUES
				('org-v1', 'org-1', 'Org Policy', 'org-policy', 'organization', 'active', 1, 'tedi', '{"version":1}', '2026-02-01T00:00:00.000Z'),
				('org-v2', 'org-1', 'Org Policy', 'org-policy', 'organization', 'active', 2, 'tedi', '{"version":2}', '2026-03-01T00:00:00.000Z');
		`);

		expect(await getActivePolicyPackDefinition(db, "org-1")).toEqual({
			version: 2,
		});
	});
});

it("system defaults cannot grant autonomy through either policy slot", async () => {
	const { db, engine } = await setup();
	const definition = JSON.stringify({
		governancePolicy: {
			approvalTtlHours: 12,
			autonomy: { version: 1, maxRisk: "medium" },
		},
		gatingPolicy: { autonomy: { version: 1, maxRisk: "medium" } },
	});
	await engine.query(
		"INSERT INTO policy_packs (id, name, slug, scope, status, version, target, definition, published_at) VALUES ('system', 'System', 'system-default', 'system', 'active', 1, 'tedi', $1, '2026-01-01')",
		[definition],
	);
	expect(await getActivePolicyPackDefinition(db, "org-1")).toEqual({
		governancePolicy: { approvalTtlHours: 12 },
		gatingPolicy: {},
	});
	expect(
		(
			await engine.query(
				"SELECT definition FROM policy_packs WHERE id='system'",
			)
		).rows,
	).toEqual([{ definition: JSON.parse(definition) }]);
});
it("pins organization autonomy to its pack id and version, replacing supplied provenance", async () => {
	const { db, engine } = await setup();
	const definition = JSON.stringify({
		governancePolicy: {
			autonomy: {
				version: 1,
				maxRisk: "medium",
				policyPack: { id: "forged", version: 999 },
			},
		},
	});
	await engine.query(
		"INSERT INTO policy_packs (id, organization_id, name, slug, scope, status, version, target, definition, published_at) VALUES ('org-policy', 'org-1', 'Org', 'org', 'organization', 'active', 7, 'tedi', $1, '2026-01-01T00:00:00.000Z')",
		[definition],
	);
	expect(await getActivePolicyPackDefinition(db, "org-1")).toEqual({
		governancePolicy: {
			autonomy: {
				version: 1,
				maxRisk: "medium",
				policyPack: { id: "org-policy", version: 7 },
			},
		},
	});
});
