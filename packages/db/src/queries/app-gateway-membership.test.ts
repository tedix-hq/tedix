import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	buildAddGatewayTediStatement,
	setAppGatewayMembership,
} from "./app-gateway-membership";

const EXISTING = {
	appId: "00000000-0000-4000-8000-000000000001",
	slug: "existing",
};
const ACME = { appId: "00000000-0000-4000-8000-000000000002", slug: "acme" };
const DRIVE = { appId: "00000000-0000-4000-8000-000000000003", slug: "drive" };

async function fixture(
	aggregateApps: unknown[] = [
		{ ...EXISTING, prefix: "keep", toolIds: ["read"] },
	],
) {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	const metadata = {
		custom: { untouched: true },
		mcpConfig: {
			authMode: "authenticated",
			codeMode: true,
			aggregateTedis: [{ slug: "restricted", surface: "collaboration" }],
			inactiveAggregateApps: [],
			toolScopes: { read: ["apps:read"] },
			aggregateApps,
		},
	};
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example')",
	);
	await engine.query(
		"INSERT INTO apps (id, organization_id, name, slug, metadata, updated_at) VALUES ('gateway', 'org', 'Gateway', 'gateway', $1::jsonb, 'before')",
		[JSON.stringify(metadata)],
	);
	const read = async () => {
		const {
			rows: [row],
		} = await engine.query<{ metadata: typeof metadata }>(
			"SELECT metadata FROM apps WHERE id = 'gateway'",
		);
		return row!.metadata;
	};
	return { db, read, metadata };
}
describe("atomic gateway membership", () => {
	it("adds concurrent tedis without duplicating or widening configured entries", async () => {
		const { db, read, metadata } = await fixture();
		await Promise.all([
			buildAddGatewayTediStatement(db, "org", "gateway", "writer"),
			buildAddGatewayTediStatement(db, "org", "gateway", "editor"),
			buildAddGatewayTediStatement(db, "org", "gateway", "writer"),
			buildAddGatewayTediStatement(db, "org", "gateway", "restricted"),
		]);
		const current = await read();
		expect(current).toEqual({
			...metadata,
			mcpConfig: {
				...metadata.mcpConfig,
				aggregateTedis: expect.arrayContaining([
					{ slug: "restricted", surface: "collaboration" },
					{ slug: "writer", surface: "full" },
					{ slug: "editor", surface: "full" },
				]),
			},
		});
		expect(current.mcpConfig.aggregateTedis).toHaveLength(3);
	});
	it("adds concurrently without losing other members or settings", async () => {
		const { db, read, metadata } = await fixture();
		await Promise.all([
			setAppGatewayMembership(db, "org", "gateway", ACME, true),
			setAppGatewayMembership(db, "org", "gateway", DRIVE, true),
		]);
		expect(await read()).toEqual({
			...metadata,
			mcpConfig: {
				...metadata.mcpConfig,
				aggregateApps: [...metadata.mcpConfig.aggregateApps, ACME, DRIVE],
			},
		});
	});
	it("is idempotent and preserves existing per-app restrictions", async () => {
		const { db, read, metadata } = await fixture();
		await setAppGatewayMembership(db, "org", "gateway", EXISTING, true);
		expect(await read()).toEqual(metadata);
		await setAppGatewayMembership(db, "org", "gateway", ACME, false);
		expect(await read()).toEqual(metadata);
		await setAppGatewayMembership(db, "org", "gateway", EXISTING, false);
		expect((await read()).mcpConfig.aggregateApps).toEqual([]);
		expect((await read()).mcpConfig.toolScopes).toEqual(
			metadata.mcpConfig.toolScopes,
		);
		await setAppGatewayMembership(db, "org", "gateway", EXISTING, true);
		expect(await read()).toEqual(metadata);
	});
	it("matches an old slug-only entry and stamps the app id onto it", async () => {
		const { db, read } = await fixture([{ slug: "existing", prefix: "keep" }]);
		await setAppGatewayMembership(db, "org", "gateway", EXISTING, true);
		expect((await read()).mcpConfig.aggregateApps).toEqual([
			{ ...EXISTING, prefix: "keep" },
		]);
	});
	it("still finds an entry by id after the app was renamed", async () => {
		const { db, read } = await fixture([{ ...EXISTING, prefix: "keep" }]);
		const renamed = { appId: EXISTING.appId, slug: "existing-renamed" };
		await setAppGatewayMembership(db, "org", "gateway", renamed, true);
		expect((await read()).mcpConfig.aggregateApps).toEqual([
			{ ...renamed, prefix: "keep" },
		]);
		await setAppGatewayMembership(db, "org", "gateway", renamed, false);
		expect((await read()).mcpConfig.aggregateApps).toEqual([]);
		expect((await read()).mcpConfig.inactiveAggregateApps).toEqual([
			{ ...renamed, prefix: "keep" },
		]);
	});
	it("does not treat another app that took the old slug as the member", async () => {
		const { db, read, metadata } = await fixture();
		const impostor = {
			appId: "00000000-0000-4000-8000-000000000009",
			slug: "existing",
		};
		await setAppGatewayMembership(db, "org", "gateway", impostor, false);
		expect(await read()).toEqual(metadata);
	});
	it("cannot mutate a different tenant's gateway", async () => {
		const { db, read, metadata } = await fixture();
		expect(
			await setAppGatewayMembership(db, "foreign", "gateway", ACME, true),
		).toEqual([]);
		expect(await read()).toEqual(metadata);
	});
});
