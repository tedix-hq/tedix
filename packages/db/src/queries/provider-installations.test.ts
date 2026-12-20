import { createDbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type NewProviderInstallation,
	providerInstallations,
} from "../schema/provider-installations";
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

async function fixture(existing?: NewProviderInstallation) {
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
				('globex-operator'), ('replacement-tedi'),
				('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222')
			) AS parents(id);
	`);
	if (existing) await provisionProviderInstallation(db, existing);
	return db;
}

function installation(
	overrides: Partial<NewProviderInstallation> = {},
): NewProviderInstallation {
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
		await db.insert(coreTable(db, providerInstallations)).values([
			...ids.map((id, index) =>
				installation({
					id,
					externalTenantId: id,
					updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, -index)).toISOString(),
				}),
			),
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

		const widgets = await listProviderWidgetInstallations(db, "acme-org");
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

	it("uses the organization and update index for the D1 listing", async () => {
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
		const indexSeek = expect.stringContaining(
			"SEARCH provider_installations USING INDEX idx_provider_installation_org_updated_id (provider_organization_id=?)",
		);
		expect(listPlans).toEqual([[indexSeek]]);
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
				blocksArchive: true,
			},
		]);
	});

	it("updates the same installation on replay but rejects credential reuse for another app", async () => {
		const db = await fixture(installation());
		await provisionProviderInstallation(
			db,
			installation({
				id: "ignored-replay-id",
				primaryTediId: "replacement-tedi",
			}),
		);

		await expect(
			provisionProviderInstallation(
				db,
				installation({
					id: "other-installation",
					providerAppId: "acme-api-other",
				}),
			),
		).rejects.toMatchObject({ cause: { code: "23505" } });
		await expect(
			getProviderInstallation(db, {
				providerOrganizationId: "acme-org",
				providerAppId: "acme-api-staging",
				externalTenantId: "1",
			}),
		).resolves.toMatchObject({
			id: "installation-1",
			primaryTediId: "replacement-tedi",
			customerOrganizationId: "globex-org",
		});
	});

	it("resolves only active installations for the authenticated provider, key, and tenant", async () => {
		const db = await fixture(installation());
		const credential = {
			providerOrganizationId: "acme-org",
			providerApiKeyId: "acme-key",
			externalTenantId: "1",
		};
		for (const mismatch of [
			{ providerOrganizationId: "foreign-org" },
			{ providerApiKeyId: "other-key" },
			{ externalTenantId: "8042" },
		]) {
			await expect(
				resolveActiveProviderInstallation(db, { ...credential, ...mismatch }),
				JSON.stringify(mismatch),
			).resolves.toBeUndefined();
		}

		const pause = {
			organizationId: "acme-org",
			installationId: "installation-1",
			paused: true,
		};
		await expect(
			setProviderInstallationPaused(db, {
				...pause,
				organizationId: "foreign-org",
			}),
		).resolves.toBeUndefined();
		await expect(
			resolveActiveProviderInstallation(db, credential),
		).resolves.toMatchObject({
			id: pause.installationId,
			primaryTediId: "globex-operator",
		});

		await setProviderInstallationPaused(db, pause);
		await expect(
			resolveActiveProviderInstallation(db, credential),
		).resolves.toBeUndefined();
		await setProviderInstallationPaused(db, { ...pause, paused: false });
		await expect(
			resolveActiveProviderInstallation(db, credential),
		).resolves.toMatchObject({
			id: pause.installationId,
			primaryTediId: "globex-operator",
		});
	});

	it("publishes tenant-scoped profile revisions with compare-and-swap history", async () => {
		const db = await fixture(installation());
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
		const input = {
			providerOrganizationId: "acme-org",
			installationId: "installation-1",
			expectedRevision: 0,
			profile,
			changeSummary: "Initial routes",
			publishedBy: "user:owner",
		};
		await expect(
			publishProviderPortableWebMcpProfile(db, {
				...input,
				providerOrganizationId: "foreign-org",
			}),
		).resolves.toBeNull();
		await publishProviderPortableWebMcpProfile(db, input);
		await expect(publishProviderPortableWebMcpProfile(db, input)).resolves.toBe(
			"conflict",
		);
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
		const profile = { version: 1, routes: [] };
		const first = {
			revision: 1,
			profile,
			changeSummary: "Initial profile",
			publishedAt: "2026-01-01T00:00:00.000Z",
			publishedBy: "user:owner",
		};
		const second = { ...first, revision: 2, changeSummary: "Updated profile" };
		const db = await fixture(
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
	it("scopes writes to the provider, preserves provenance, and rejects stale revisions", async () => {
		const db = await fixture(installation());
		const input = {
			organizationId: "acme-org",
			installationId: "installation-1",
			expectedRevision: 0,
			policy: {
				version: 1 as const,
				enabled: false,
				users: "selected" as const,
				allowedUserIds: ["42"],
				deniedUserIds: ["43"],
			},
			updatedBy: "admin",
		};
		await expect(
			updateProviderWidgetAccess(db, {
				...input,
				organizationId: "foreign-org",
			}),
		).resolves.toBeNull();
		await updateProviderWidgetAccess(db, input);
		await expect(updateProviderWidgetAccess(db, input)).resolves.toBe(
			"conflict",
		);
		await expect(
			listProviderWidgetInstallations(db, "acme-org"),
		).resolves.toMatchObject([
			{
				provenance: {
					pilot: "globex",
					widgetAccess: { revision: 1, policy: input.policy },
					widgetAccessHistory: [{ revision: 1 }],
				},
			},
		]);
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
			primaryTediId: "replacement-tedi",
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
	const primary = "11111111-1111-4111-8111-111111111111";
	const secondary = "22222222-2222-4222-8222-222222222222";
	const db = await fixture(installation({ primaryTediId: primary }));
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
	const update = {
		organizationId: "acme-org",
		installationId: input.installationId,
		expectedRevision: 0,
		policy,
		updatedBy: "admin",
	};
	await updateProviderWidgetAccess(db, update);
	await expect(
		resolveActiveProviderInstallationForOutcome(db, input),
	).resolves.toMatchObject({ id: input.installationId });
	for (const boundary of [
		{ customerOrganizationId: "foreign-org" },
		{ providerAppId: "acme-api-other" },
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
		...update,
		expectedRevision: 1,
		policy: {
			...policy,
			tediSelection: { defaultTediId: primary, allowedTediIds: [primary] },
		},
	});
	await expect(
		resolveActiveProviderInstallationForOutcome(db, input),
	).resolves.toBeUndefined();
});
