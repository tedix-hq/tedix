import { createDbClient } from "../client";
import { coreTable } from "../core-store/client";
import { providerInstallations } from "../schema/provider-installations";
import { schemaDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createD1Facade } from "../test/d1-facade";
import {
	getProviderInstallation,
	createProviderInstallationIfAbsent,
	iterateProviderAppPortableWebMcpConfigurations,
	listProviderWidgetInstallations,
	updateProviderWidgetAccess,
	listProviderPortableWebMcpConfigurations,
	publishProviderPortableWebMcpProfile,
	provisionProviderInstallation,
	resolveActiveProviderInstallation,
	resolveActiveProviderInstallationForOutcome,
	setProviderInstallationPaused,
} from "./provider-installations";
import { listTediDependents } from "./tedi-dependents";

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('acme-org','Acme','acme'), ('globex-org','Globex','globex'), ('foreign-org','Foreign','foreign');
		INSERT INTO apps (id, organization_id, name, slug) VALUES
			('acme-api-staging','acme-org','Staging','staging'), ('acme-api-other','acme-org','Other','other');
		INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview) VALUES
			('acme-key','acme-org','Acme','fixture-acme','acme'),
			('other-key','acme-org','Other','fixture-other','other'),
			('foreign-key','foreign-org','Foreign','fixture-foreign','foreign');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			VALUES ('globex-workspace','globex-org','Globex','user','test');
		INSERT INTO tedis (id, organization_id, name, slug)
			SELECT id, 'globex-org', id, id FROM (VALUES
				('globex-operator'), ('replacement-tedi'), ('wrong-worker'),
				('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222')
			) AS parents(id);
	`);
	return db;
}

function installation(overrides: Record<string, unknown> = {}) {
	return {
		id: "installation-1",
		providerOrganizationId: "acme-org",
		providerAppId: "acme-api-staging",
		providerApiKeyId: "acme-key",
		externalTenantId: "1",
		customerOrganizationId: "globex-org",
		primaryWorkspaceId: "globex-workspace",
		primaryTediId: "globex-operator",
		allowedOrigin: "https://www.acme.example",
		hostTenantArgument: "companyId",
		hostTenantNamespace: "acme_staging",
		provisionedBy: "operator:test",
		provenance: { pilot: "globex" },
		...overrides,
	};
}

describe("provider installations", () => {
	it("lists only the 200 most recently updated installations and still iterates all installations for an app", async () => {
		const db = await fixture();
		const ids = Array.from({ length: 201 }, (_, index) => {
			return `installation-${String(index).padStart(3, "0")}`;
		});
		for (const [index, id] of ids.entries()) {
			await db.insert(coreTable(db, providerInstallations)).values(
				installation({
					id,
					externalTenantId: id,
					updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, -index)).toISOString(),
				}),
			);
		}
		await db.insert(coreTable(db, providerInstallations)).values([
			installation({
				id: "foreign",
				providerOrganizationId: "foreign-org",
				providerApiKeyId: "foreign-key",
				updatedAt: "2026-02-01T00:00:00.000Z",
			}),
			installation({
				id: "other-app",
				providerAppId: "acme-api-other",
				providerApiKeyId: "other-key",
				updatedAt: "2025-01-01T00:00:00.000Z",
			}),
		]);

		const portable = await listProviderPortableWebMcpConfigurations(
			db,
			"acme-org",
		);
		const widgets = await listProviderWidgetInstallations(db, "acme-org");
		expect(portable.map((row) => row.installationId)).toEqual(
			ids.slice(0, 200),
		);
		expect(widgets.map((row) => row.id)).toEqual(ids.slice(0, 200));

		const reconciledIds = [];
		for await (const row of iterateProviderAppPortableWebMcpConfigurations(
			db,
			"acme-org",
			"acme-api-staging",
		)) {
			reconciledIds.push(row.installationId);
		}
		expect(reconciledIds).toEqual(ids);
	});

	it("uses the organization and update index for D1 list queries", async () => {
		using sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF");
		sqlite.exec(schemaDdl(providerInstallations));
		const listPlans: string[][] = [];
		const listDb = createDbClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					const plan = sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all("acme-org", 200);
					listPlans.push(plan.map((row) => String(row.detail)));
				},
			}),
		);
		await listProviderPortableWebMcpConfigurations(listDb, "acme-org");
		await listProviderWidgetInstallations(listDb, "acme-org");
		const indexSeek = expect.stringContaining(
			"SEARCH provider_installations USING INDEX idx_provider_installation_org_updated_id (provider_organization_id=?)",
		);
		expect(listPlans).toEqual([[indexSeek], [indexSeek]]);
	});

	it("lists an installation as a dependency in the primary tedi's customer organization", async () => {
		const db = await fixture();
		const row = await provisionProviderInstallation(db, installation());

		await expect(
			listTediDependents(db, "globex-org", row.primaryTediId),
		).resolves.toMatchObject([
			{
				key: `installation:${row.id}`,
				kind: "installation",
				label:
					"Primary tedi of an embedded app installation in Globex (active)",
				blocksArchive: true,
			},
		]);
	});

	it("idempotently provisions one target per provider app and external tenant", async () => {
		const db = await fixture();
		const first = await provisionProviderInstallation(db, installation());
		const replay = await provisionProviderInstallation(
			db,
			installation({
				id: "ignored-replay-id",
				primaryTediId: "replacement-tedi",
			}),
		);

		expect(first.id).toBe("installation-1");
		expect(replay).toMatchObject({
			id: "installation-1",
			primaryTediId: "replacement-tedi",
			status: "active",
		});
		expect(
			await getProviderInstallation(db, {
				providerOrganizationId: "acme-org",
				providerAppId: "acme-api-staging",
				externalTenantId: "1",
			}),
		).toMatchObject({ customerOrganizationId: "globex-org" });
	});

	it("resolves only the authenticated provider organization and API key", async () => {
		const db = await fixture();
		await provisionProviderInstallation(db, installation());

		await expect(
			resolveActiveProviderInstallation(db, {
				providerOrganizationId: "acme-org",
				providerApiKeyId: "acme-key",
				externalTenantId: "1",
			}),
		).resolves.toMatchObject({ primaryTediId: "globex-operator" });
		await expect(
			resolveActiveProviderInstallation(db, {
				providerOrganizationId: "acme-org",
				providerApiKeyId: "acme-key",
				externalTenantId: "8042",
			}),
		).resolves.toBeUndefined();
		await expect(
			resolveActiveProviderInstallation(db, {
				providerOrganizationId: "foreign-org",
				providerApiKeyId: "acme-key",
				externalTenantId: "1",
			}),
		).resolves.toBeUndefined();
	});

	it("fails closed while paused and resumes without changing identity", async () => {
		const db = await fixture();
		await provisionProviderInstallation(db, installation());
		await expect(
			setProviderInstallationPaused(db, {
				organizationId: "foreign-org",
				installationId: "installation-1",
				paused: true,
			}),
		).resolves.toBeUndefined();
		await expect(
			resolveActiveProviderInstallation(db, {
				providerOrganizationId: "acme-org",
				providerApiKeyId: "acme-key",
				externalTenantId: "1",
			}),
		).resolves.toMatchObject({ status: "active" });

		await setProviderInstallationPaused(db, {
			organizationId: "acme-org",
			installationId: "installation-1",
			paused: true,
		});

		await expect(
			resolveActiveProviderInstallation(db, {
				providerOrganizationId: "acme-org",
				providerApiKeyId: "acme-key",
				externalTenantId: "1",
			}),
		).resolves.toBeUndefined();
		const resumed = await setProviderInstallationPaused(db, {
			organizationId: "acme-org",
			installationId: "installation-1",
			paused: false,
		});
		expect(resumed).toMatchObject({
			status: "active",
			primaryTediId: "globex-operator",
		});
	});

	it("publishes tenant-scoped profile revisions with compare-and-swap history", async () => {
		const db = await fixture();
		await provisionProviderInstallation(db, installation());
		const profile = {
			version: 1 as const,
			routes: [
				{
					id: "orders",
					match: { routeKey: "orders" },
					tools: [
						{
							callable: "acme_staging.orders_list",
							name: "orders_list",
							description: "List orders",
							inputSchema: {
								type: "object" as const,
								properties: {},
								additionalProperties: false as const,
							},
							annotations: { readOnlyHint: true as const },
						},
					],
				},
			],
		};
		await expect(
			publishProviderPortableWebMcpProfile(db, {
				providerOrganizationId: "foreign-org",
				installationId: "installation-1",
				expectedRevision: 0,
				profile,
				changeSummary: "Foreign write",
				publishedBy: "user:foreign",
			}),
		).resolves.toBeNull();
		await expect(
			publishProviderPortableWebMcpProfile(db, {
				providerOrganizationId: "acme-org",
				installationId: "installation-1",
				expectedRevision: 0,
				profile,
				changeSummary: "Initial routes",
				publishedBy: "user:owner",
			}),
		).resolves.toMatchObject({ revision: 1, profile });
		await expect(
			publishProviderPortableWebMcpProfile(db, {
				providerOrganizationId: "acme-org",
				installationId: "installation-1",
				expectedRevision: 0,
				profile,
				changeSummary: "Stale update",
				publishedBy: "user:owner",
			}),
		).resolves.toBe("conflict");
		await expect(
			listProviderPortableWebMcpConfigurations(db, "acme-org"),
		).resolves.toEqual([
			expect.objectContaining({
				installationId: "installation-1",
				revision: 1,
				profile,
				history: [expect.objectContaining({ changeSummary: "Initial routes" })],
			}),
		]);
	});

	it("lists valid portable WebMCP revisions despite malformed stored history entries", async () => {
		const db = await fixture();
		const profile = { version: 1, routes: [] };
		const first = {
			revision: 1,
			profile,
			changeSummary: "Initial profile",
			publishedAt: "2026-01-01T00:00:00.000Z",
			publishedBy: "user:owner",
		};
		const second = { ...first, revision: 2, changeSummary: "Updated profile" };
		await provisionProviderInstallation(
			db,
			installation({
				provenance: {
					portableWebMcp: {
						revision: 2,
						profile,
						history: [first, null, "invalid", second],
					},
				},
			}),
		);

		await expect(
			listProviderPortableWebMcpConfigurations(db, "acme-org"),
		).resolves.toMatchObject([{ revision: 2, history: [first, second] }]);
	});
});

describe("widget access persistence", () => {
	it("scopes writes and lists to the provider, preserves provenance, and rejects stale revisions", async () => {
		const db = await fixture();
		await provisionProviderInstallation(db, installation());
		const policy = {
			version: 1 as const,
			enabled: false,
			users: "selected" as const,
			allowedUserIds: ["42"],
			deniedUserIds: ["43"],
		};
		expect(
			await updateProviderWidgetAccess(db, {
				organizationId: "foreign",
				installationId: "installation-1",
				expectedRevision: 0,
				policy,
				updatedBy: "admin",
			}),
		).toBeNull();
		expect(await listProviderWidgetInstallations(db, "foreign")).toEqual([]);
		const input = {
			organizationId: "acme-org",
			installationId: "installation-1",
			expectedRevision: 0,
			policy,
			updatedBy: "admin",
		};
		expect(await updateProviderWidgetAccess(db, input)).toMatchObject({
			provenance: {
				pilot: "globex",
				widgetAccess: { revision: 1, policy, updatedBy: "admin" },
			},
		});
		expect(await updateProviderWidgetAccess(db, input)).toBe("conflict");
		const rows = await listProviderWidgetInstallations(db, "acme-org");
		expect(rows[0]?.provenance?.widgetAccessHistory).toHaveLength(1);
	});
});

it("automatic provisioning preserves an existing paused installation", async () => {
	const db = await fixture();
	const first = await createProviderInstallationIfAbsent(db, installation());
	await setProviderInstallationPaused(db, {
		organizationId: "acme-org",
		installationId: first.id,
		paused: true,
	});
	const replay = await createProviderInstallationIfAbsent(
		db,
		installation({
			id: "different-id",
			primaryTediId: "wrong-worker",
			provenance: { replacement: true },
		}),
	);
	expect(replay).toMatchObject({
		id: first.id,
		primaryTediId: "globex-operator",
		status: "paused",
		provenance: { pilot: "globex" },
	});
});

it("authorizes secondary workers only in the current installation policy and tenant boundary", async () => {
	const db = await fixture();
	const primary = "11111111-1111-4111-8111-111111111111";
	const secondary = "22222222-2222-4222-8222-222222222222";
	await provisionProviderInstallation(
		db,
		installation({ primaryTediId: primary }),
	);
	const input = {
		installationId: "installation-1",
		providerAppId: "acme-api-staging",
		customerOrganizationId: "globex-org",
		externalTenantId: "1",
		allowedOrigin: "https://www.acme.example",
		primaryTediId: secondary,
	};
	await expect(
		resolveActiveProviderInstallationForOutcome(db, input),
	).resolves.toBeUndefined();
	const policy = {
		version: 1 as const,
		enabled: true,
		users: "all" as const,
		allowedUserIds: [],
		deniedUserIds: [],
		tediSelection: {
			defaultTediId: primary,
			allowedTediIds: [primary, secondary],
		},
	};
	await updateProviderWidgetAccess(db, {
		organizationId: "acme-org",
		installationId: input.installationId,
		expectedRevision: 0,
		policy,
		updatedBy: "admin",
	});
	await expect(
		resolveActiveProviderInstallationForOutcome(db, input),
	).resolves.toMatchObject({ id: input.installationId });
	for (const boundary of [
		{ customerOrganizationId: "foreign" },
		{ providerAppId: "foreign" },
		{ externalTenantId: "2" },
		{ allowedOrigin: "https://foreign.test" },
	]) {
		await expect(
			resolveActiveProviderInstallationForOutcome(db, {
				...input,
				...boundary,
			}),
		).resolves.toBeUndefined();
	}
	await updateProviderWidgetAccess(db, {
		organizationId: "acme-org",
		installationId: input.installationId,
		expectedRevision: 1,
		policy: {
			...policy,
			tediSelection: { defaultTediId: primary, allowedTediIds: [primary] },
		},
		updatedBy: "admin",
	});
	await expect(
		resolveActiveProviderInstallationForOutcome(db, input),
	).resolves.toBeUndefined();
});
