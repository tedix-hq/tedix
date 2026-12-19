import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { ensureProviderInstallationGateway } from "./provider-installation-gateway";

const mocks = vi.hoisted(() => ({
	source: vi.fn(),
	tedi: vi.fn(),
	apps: vi.fn(),
	create: vi.fn(),
	update: vi.fn(),
	tools: vi.fn(),
	acquire: vi.fn(),
	release: vi.fn(),
	servers: vi.fn(),
	register: vi.fn(),
	grant: vi.fn(),
	sync: vi.fn(),
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppByIdForOrganization: mocks.source,
	getAppMetadataJson: (app: { metadata: unknown }) => app.metadata,
	createAppWithId: mocks.create,
	updateAppMetadata: mocks.update,
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppsByOrganization: mocks.apps,
}));
vi.mock("@tedix/db/queries/app-gating", () => ({
	getPortableWebMcpToolAdmissions: mocks.tools,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/tedi-runtime-leases", () => ({
	tryAcquireTediRuntimeLease: mocks.acquire,
	releaseTediRuntimeLease: mocks.release,
}));
vi.mock("@tedix/auth/aih-mcp-server", () => ({
	loadAllDescopeMcpServers: mocks.servers,
	registerDescopeMcpResource: mocks.register,
}));
vi.mock("@tedix/auth/client", () => ({ getManagementClient: () => ({}) }));
vi.mock("@tedix/auth/fga-app-access", () => ({
	grantAppOperator: mocks.grant,
}));
vi.mock("../lib/tedi-aih-client-sync", () => ({
	ensureTediAihClientForApp: mocks.sync,
}));
const SOURCE_ID = "50000000-0000-4000-8000-000000000001";
const installation = {
	id: "11111111-1111-4111-8111-111111111111",
	status: "active",
	providerOrganizationId: "provider",
	providerAppId: SOURCE_ID,
	customerOrganizationId: "customer",
	primaryTediId: "worker",
	hostTenantNamespace: "vendor",
} as Parameters<typeof ensureProviderInstallationGateway>[1];
const context = {
	db: {},
	env: {
		DESCOPE_PROJECT_ID: "project",
		DESCOPE_MANAGEMENT_KEY: "key",
		SECRETS_MASTER_KEY: "secret",
	},
} as BaseContext;
let rows: Array<any>;
beforeEach(() => {
	vi.resetAllMocks();
	rows = [];
	mocks.source.mockResolvedValue({
		id: SOURCE_ID,
		slug: "provider-source",
		organizationId: "provider",
		visibility: "private",
	});
	mocks.tedi.mockResolvedValue({
		id: "worker",
		name: "Worker",
		slug: "worker",
		organizationId: "customer",
		descopeUserId: "identity",
		status: "active",
	});
	mocks.apps.mockImplementation(async () => rows);
	mocks.create.mockImplementation(async (_db, row) => {
		rows.push(row);
		return row;
	});
	mocks.update.mockImplementation(async (_db, id, metadata) => {
		const row = rows.find((x) => x.id === id);
		row.metadata = { ...row.metadata, ...metadata };
		return row;
	});
	mocks.tools.mockResolvedValue([
		{ toolId: "read_record", writeCapability: "read" },
		{ toolId: "delete_record", writeCapability: "destructive" },
		{ toolId: "edit_record", writeCapability: "write" },
	]);
	mocks.acquire.mockResolvedValue(true);
	mocks.servers.mockResolvedValue([]);
	mocks.register.mockResolvedValue({ id: "resource" });
	mocks.sync.mockResolvedValue({ status: "created" });
});
describe("installation gateway provisioning", () => {
	it("creates a single read-only source gateway and exact worker assignment, converging on retry", async () => {
		await ensureProviderInstallationGateway(context, installation);
		await ensureProviderInstallationGateway(context, installation);
		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(mocks.register).toHaveBeenCalledTimes(1);
		expect(rows[0].metadata.mcpConfig.aggregateApps).toEqual([
			{
				appId: SOURCE_ID,
				slug: "provider-source",
				prefix: "vendor",
				readOnly: true,
			},
		]);
		expect(rows[0].metadata.mcpConfig.assignmentConfig.mode).toBe("manual");
		expect(mocks.grant).toHaveBeenLastCalledWith(
			{},
			"identity",
			installation.id,
		);
		expect(mocks.sync).toHaveBeenCalledTimes(2);
		expect(mocks.source).toHaveBeenCalledWith(
			context.db,
			SOURCE_ID,
			"provider",
		);
		expect(mocks.tedi).toHaveBeenCalledWith(context.db, "worker", "customer");
	});
	it("rejects overlapping provisioning before external writes", async () => {
		mocks.acquire.mockResolvedValue(false);
		await expect(
			ensureProviderInstallationGateway(context, installation),
		).rejects.toThrow("in progress");
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.register).not.toHaveBeenCalled();
		expect(mocks.grant).not.toHaveBeenCalled();
	});
	it("preserves paused installation and rejects unavailable/foreign source before writes", async () => {
		await ensureProviderInstallationGateway(context, {
			...installation,
			status: "paused",
		});
		expect(mocks.source).not.toHaveBeenCalled();
		mocks.source.mockResolvedValue(undefined);
		await expect(
			ensureProviderInstallationGateway(context, installation),
		).rejects.toThrow("unavailable");
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("refuses a deterministic gateway whose source was changed", async () => {
		rows = [
			{
				id: installation.id,
				slug: `embedded-gateway-${installation.id}`,
				organizationId: "customer",
				metadata: {
					mcpConfig: {
						aggregateApps: [
							{
								appId: "50000000-0000-4000-8000-000000000002",
								slug: "foreign",
								prefix: "vendor",
							},
						],
					},
				},
			},
		];
		await expect(
			ensureProviderInstallationGateway(context, installation),
		).rejects.toThrow("source identity changed");
		expect(mocks.grant).not.toHaveBeenCalled();
	});
});
