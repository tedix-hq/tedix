import { createRouterClient } from "@orpc/server";
import type { DbClient } from "@tedix/db/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";

const descope = vi.hoisted(() => ({
	loadAllApplications: vi.fn(),
}));
vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			outboundApplication: {
				loadAllApplications: descope.loadAllApplications,
			},
		},
	}),
}));
const purge = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/mcp-cache-invalidation", () => ({
	purgeMcpAggregateCache: purge,
}));

import {
	relinkConnectionProviderProcedure,
	renameAppSlugProcedure,
} from "./app-reference-maintenance";
import { createAppProcedure } from "./apps-create";
import { provisionAppProcedure } from "./apps-provision";
import { updateAppProcedure, updateByIdOrSlugProcedure } from "./apps-update";

const router = {
	renameSlug: renameAppSlugProcedure,
	relinkConnectionProvider: relinkConnectionProviderProcedure,
};

const ACME = "00000000-0000-4000-8000-00000000ac01";
const SAMPLE = "00000000-0000-4000-8000-000000005a01";
const BASE = "00000000-0000-4000-8000-0000000000b1";
const PROXY = "00000000-0000-4000-8000-0000000000b2";
const GATEWAY = "00000000-0000-4000-8000-0000000000b3";
const SAMPLE_GATEWAY = "00000000-0000-4000-8000-0000000000b4";

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('${ACME}', 'Acme', 'acme'), ('${SAMPLE}', 'Sample', 'sample');
	`);
	const insertApp = (
		id: string,
		organizationId: string,
		slug: string,
		metadata: unknown,
	) =>
		engine.query(
			"INSERT INTO apps (id, organization_id, name, slug, metadata) VALUES ($1, $2, $3, $3, $4)",
			[id, organizationId, slug, JSON.stringify(metadata)],
		);
	// Platform base app (sample org), acme's tenant proxy of it, acme's unified
	// gateway linking the proxy, and sample's gateway linking the base app.
	await insertApp(BASE, SAMPLE, "mailer", { mcpConfig: {} });
	await insertApp(PROXY, ACME, "acme-mailer", {
		mcpConfig: {
			connectionProviderId: "mailer-2",
			aggregateApps: [{ slug: "mailer" }],
		},
	});
	await insertApp(GATEWAY, ACME, "acme-unified", {
		mcpConfig: {
			aggregateApps: [
				{
					slug: "acme-mailer",
					prefix: "mail",
					connectionProviderId: "mailer-2",
				},
				{ slug: "ghost" },
			],
			guidanceSkillApps: ["acme-mailer"],
		},
	});
	await insertApp(SAMPLE_GATEWAY, SAMPLE, "sample-unified", {
		mcpConfig: { aggregateApps: [{ slug: "mailer", appId: BASE }] },
	});
	await engine.exec(`
		INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at, scan_connection_id, scan_organization_id)
			VALUES ('cat-1', 'Mailer', 'mcp', 'now', 'mailer-2', '${ACME}');
	`);
	const rows = async (sql: string, params?: unknown[]) =>
		(await engine.query(sql, params)).rows;
	const snapshot = async () =>
		JSON.stringify([
			await rows("SELECT id, slug, metadata FROM apps ORDER BY id"),
			await rows("SELECT id, scan_connection_id FROM catalog.app_catalog"),
		]);
	const metadata = async (id: string) =>
		(
			(await rows("SELECT metadata FROM apps WHERE id = $1", [id]))[0] as {
				metadata: ReturnType<typeof JSON.parse>;
			}
		).metadata;
	// ctid breaks ties between events written in the same millisecond.
	const auditActions = async () =>
		(
			(await rows(
				"SELECT action FROM audit_events ORDER BY timestamp, ctid",
			)) as { action: string }[]
		).map((row) => row.action);
	return { db, engine, rows, snapshot, metadata, auditActions };
}

function context(db: DbClient, scopes: string[]): BaseContext {
	return {
		authType: "apikey",
		organizationId: ACME,
		userRole: "owner",
		db,
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/apps"),
		apiKey: { id: "key", name: "operator", organizationId: ACME, scopes },
	} as unknown as BaseContext;
}

function client(db: DbClient, scopes = ["platform:admin"]) {
	return createRouterClient(router, { context: context(db, scopes) });
}

beforeEach(() => {
	descope.loadAllApplications.mockReset();
	descope.loadAllApplications.mockResolvedValue({
		ok: true,
		data: [{ id: "mailer-2" }, { id: "mailer-3" }],
	});
	purge.mockClear();
});

describe("app address conflicts", () => {
	it("rejects taken slugs and domains through the app write procedures", async () => {
		const f = await fixture();
		await f.engine.query("UPDATE apps SET primary_domain = $1 WHERE id = $2", [
			"mailer.example",
			BASE,
		]);
		const appsClient = createRouterClient(
			{
				create: createAppProcedure,
				provision: provisionAppProcedure,
				update: updateAppProcedure,
				updateByIdOrSlug: updateByIdOrSlugProcedure,
			},
			{ context: context(f.db, ["apps:write"]) },
		);
		const name = "New Mailer";
		const slug = "mailer";
		for (const write of [
			() => appsClient.create({ name, slug }),
			() => appsClient.provision({ name, slug }),
			() => appsClient.update({ appId: PROXY, slug }),
			() => appsClient.updateByIdOrSlug({ appIdOrSlug: PROXY, slug }),
		]) {
			await expect(write()).rejects.toMatchObject({
				code: "CONFLICT",
				message: 'App with slug "mailer" already exists',
			});
		}
		await expect(
			appsClient.create({ name, slug: "new", primaryDomain: "mailer.example" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: 'App with domain "mailer.example" already exists',
		});
	});
});

describe("rename_app_slug", () => {
	it("renames across organizations and rewrites every link in one batch", async () => {
		const f = await fixture();
		const before = await f.snapshot();
		const dry = await client(f.db).renameSlug({
			appId: PROXY,
			newSlug: "acme-mail",
		});
		expect(dry).toMatchObject({ applied: false, blockers: [] });
		expect(await f.snapshot()).toBe(before);
		expect(dry.changes.map((c) => `${c.recordId}:${c.field}`)).toEqual([
			`${GATEWAY}:metadata.mcpConfig.aggregateApps[0].appId`,
			`${GATEWAY}:metadata.mcpConfig.aggregateApps[0].slug`,
			`${GATEWAY}:metadata.mcpConfig.guidanceSkillApps[0]`,
			`${PROXY}:slug`,
		]);

		const applied = await client(f.db).renameSlug({
			appId: PROXY,
			newSlug: "acme-mail",
			dryRun: false,
		});
		expect(applied.changes).toEqual(dry.changes);
		expect((await f.metadata(GATEWAY)).mcpConfig).toMatchObject({
			aggregateApps: [
				{
					slug: "acme-mail",
					prefix: "mail",
					connectionProviderId: "mailer-2",
					appId: PROXY,
				},
				{ slug: "ghost" },
			],
			guidanceSkillApps: ["acme-mail"],
		});
		expect(
			await f.rows("SELECT slug FROM apps WHERE id = $1", [PROXY]),
		).toEqual([{ slug: "acme-mail" }]);
	});

	it("updates a link held by appId in another organization and pins the tool prefix", async () => {
		const f = await fixture();
		await client(f.db).renameSlug({
			appId: BASE,
			newSlug: "mailer-base",
			dryRun: false,
		});
		// Sample's gateway linked by appId; acme's proxy linked by slug only.
		expect((await f.metadata(SAMPLE_GATEWAY)).mcpConfig.aggregateApps).toEqual([
			{ slug: "mailer-base", appId: BASE, prefix: "mailer" },
		]);
		expect((await f.metadata(PROXY)).mcpConfig.aggregateApps).toEqual([
			{ slug: "mailer-base", appId: BASE, prefix: "mailer" },
		]);
	});

	it("refuses to apply while a slug-only link is ambiguous", async () => {
		const f = await fixture();
		await f.engine.query(
			"INSERT INTO apps (id, organization_id, name, slug) VALUES ($1, $2, 'dup', 'mailer')",
			["00000000-0000-4000-8000-0000000000c9", ACME],
		);
		const before = await f.snapshot();
		const dry = await client(f.db).renameSlug({
			appId: BASE,
			newSlug: "mailer-base",
		});
		expect(dry.blockers).toMatchObject([
			{ appId: PROXY, slug: "mailer", reason: "ambiguous" },
		]);
		await expect(
			client(f.db).renameSlug({
				appId: BASE,
				newSlug: "mailer-base",
				dryRun: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await f.snapshot()).toBe(before);
	});

	it("enforces slug format, reservation and global uniqueness", async () => {
		const f = await fixture();
		await expect(
			client(f.db).renameSlug({ appId: PROXY, newSlug: "Bad_Slug" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client(f.db).renameSlug({ appId: PROXY, newSlug: "sample-unified" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: 'App with slug "sample-unified" already exists',
		});
		await expect(
			client(f.db).renameSlug({ appId: PROXY, newSlug: "tedix-unified" }),
		).rejects.toThrow(/reserved/);
	});
});

describe("relink_connection_provider", () => {
	it("dry run plans every reference; apply writes exactly that plan", async () => {
		const f = await fixture();
		const before = await f.snapshot();
		const dry = await client(f.db).relinkConnectionProvider({
			from: "mailer-2",
			to: "mailer-3",
		});
		expect(dry.changes.map((c) => `${c.recordId}:${c.field}`)).toEqual([
			`${PROXY}:metadata.mcpConfig.connectionProviderId`,
			`${GATEWAY}:metadata.mcpConfig.aggregateApps[0].connectionProviderId`,
			"cat-1:app_catalog.scan_connection_id",
		]);
		expect(await f.snapshot()).toBe(before);
		const otherOrg = await client(f.db).relinkConnectionProvider({
			from: "mailer-2",
			to: "mailer-3",
			organizationId: SAMPLE,
		});
		expect(otherOrg.changes).toEqual([]);

		const applied = await client(f.db).relinkConnectionProvider({
			from: "mailer-2",
			to: "mailer-3",
			dryRun: false,
		});
		expect(applied.changes).toEqual(dry.changes);
		expect((await f.metadata(PROXY)).mcpConfig.connectionProviderId).toBe(
			"mailer-3",
		);
		expect(
			(await f.metadata(GATEWAY)).mcpConfig.aggregateApps[0]
				.connectionProviderId,
		).toBe("mailer-3");
		expect(
			await f.rows("SELECT scan_connection_id FROM catalog.app_catalog"),
		).toEqual([{ scan_connection_id: "mailer-3" }]);
		expect(await f.auditActions()).toEqual([
			"app.connection_provider.relink.planned",
			"app.connection_provider.relink.planned",
			"app.connection_provider.relink.applied",
		]);
	});

	it("refuses a target provider that does not exist and writes nothing", async () => {
		const f = await fixture();
		const before = await f.snapshot();
		await expect(
			client(f.db).relinkConnectionProvider({
				from: "mailer-2",
				to: "mailer-404",
				dryRun: false,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		descope.loadAllApplications.mockResolvedValue({ ok: false });
		await expect(
			client(f.db).relinkConnectionProvider({
				from: "mailer-2",
				to: "mailer-3",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(await f.snapshot()).toBe(before);
	});
});

describe("platform-admin guard", () => {
	it("refuses tenant callers on every procedure before touching storage", async () => {
		const f = await fixture();
		const before = await f.snapshot();
		const tenantOwner = {
			...context(f.db, []),
			authType: "user",
			apiKey: undefined,
			user: { sub: "owner", permissions: ["apps:update"], roles: ["owner"] },
		} as unknown as BaseContext;
		for (const tenant of [
			client(f.db, ["apps:read", "apps:write"]),
			createRouterClient(router, { context: tenantOwner }),
		]) {
			await expect(
				tenant.renameSlug({
					appId: PROXY,
					newSlug: "acme-mail",
					dryRun: false,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				tenant.relinkConnectionProvider({
					from: "mailer-2",
					to: "mailer-3",
					dryRun: false,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(descope.loadAllApplications).not.toHaveBeenCalled();
		expect(await f.snapshot()).toBe(before);
		expect(await f.auditActions()).toEqual([]);
	});
});
