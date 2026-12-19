import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { searchAuditEvents } from "@tedix/db/queries/audit";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { descopeAihContractRouter } from "./descope-aih";

const mocks = vi.hoisted(() => ({
	createDescopeMcpServerClient: vi.fn(),
	deleteDescopeMcpServerClient: vi.fn(),
	searchDescopeMcpServerClients: vi.fn(),
	updateDescopeMcpServerClient: vi.fn(),
	loadDescopeMcpServer: vi.fn(),
	exchangeAihClientCredentials: vi.fn(),
	getAppBySlug: vi.fn(),
}));

vi.mock("@tedix/auth/aih-client", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	createDescopeMcpServerClient: mocks.createDescopeMcpServerClient,
	deleteDescopeMcpServerClient: mocks.deleteDescopeMcpServerClient,
	searchDescopeMcpServerClients: mocks.searchDescopeMcpServerClients,
	updateDescopeMcpServerClient: mocks.updateDescopeMcpServerClient,
}));

vi.mock("@tedix/auth/aih-mcp-server", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	loadDescopeMcpServer: mocks.loadDescopeMcpServer,
}));

vi.mock("@tedix/auth/aih-token", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	exchangeAihClientCredentials: mocks.exchangeAihClientCredentials,
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getAppBySlug: mocks.getAppBySlug,
}));

let sqlite: DatabaseSync;
let db: BaseContext["db"];

function makeClient(scopes = ["apps:write", "platform:admin"]) {
	const context = {
		authType: "apikey",
		db,
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P123",
			DESCOPE_MANAGEMENT_KEY: "management-key",
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-1",
		url: new URL("https://api.tedix.test/rpc/descope-aih"),
		apiKey: { id: "key-1", scopes },
		waitUntil: () => {},
	} as unknown as BaseContext;
	return createRouterClient(descopeAihContractRouter, { context });
}

async function rejection(promise: Promise<unknown>) {
	try {
		await promise;
	} catch (error) {
		return error as { code: string; message: string };
	}
	throw new Error("expected rejection");
}

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(auditEvents));
	db = createDbClient(createD1Facade(sqlite));
	vi.resetAllMocks();
	mocks.createDescopeMcpServerClient.mockRejectedValue(
		new Error("Descope 500"),
	);
});

afterEach(() => sqlite.close());

async function auditRows() {
	return (await searchAuditEvents(db, { organizationId: "org-1" })).data;
}

describe("Descope helper failures surface as gateway errors", () => {
	it("createMcpClient keeps the message and reports BAD_GATEWAY", async () => {
		const error = await rejection(
			makeClient().createMcpClient({ name: "client", mcpServerId: "RS1" }),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).toBe("AIH client create failed: Descope 500");
		expect(await auditRows()).toEqual([]);
	});

	it("client update, delete, repair and token exchange report BAD_GATEWAY", async () => {
		const descope500 = new Error("Descope 500");
		mocks.searchDescopeMcpServerClients.mockResolvedValue([]);
		mocks.updateDescopeMcpServerClient.mockRejectedValue(descope500);
		mocks.deleteDescopeMcpServerClient.mockRejectedValue(descope500);
		mocks.loadDescopeMcpServer.mockRejectedValue(descope500);
		const client = makeClient();
		const outcomes = [
			await rejection(
				client.updateMcpClient({ id: "C1", mcpServerId: "RS1", name: "c" }),
			),
			await rejection(client.deleteMcpClient({ id: "C1", mcpServerId: "RS1" })),
			await rejection(client.repairDevtoolDcrClients({ mcpServerId: "RS1" })),
		];

		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: "RS1",
			name: "server",
			audienceWhitelist: ["https://mcp.tedix.test"],
		});
		mocks.exchangeAihClientCredentials.mockRejectedValue(descope500);
		const exchange = { mcpServerId: "RS1", clientId: "C1", clientSecret: "s" };
		outcomes.push(await rejection(client.exchangeClientCredentials(exchange)));

		mocks.loadDescopeMcpServer.mockResolvedValue({ id: "RS1", name: "s" });
		outcomes.push(await rejection(client.exchangeClientCredentials(exchange)));

		expect(outcomes.map((e) => `${e.code}: ${e.message}`)).toEqual([
			"BAD_GATEWAY: AIH client update failed: Descope 500",
			"BAD_GATEWAY: AIH client delete failed: Descope 500",
			"BAD_GATEWAY: AIH devtool client repair failed: Descope 500",
			"BAD_GATEWAY: AIH client credentials exchange failed: Descope 500",
			"BAD_GATEWAY: AIH MCP server is missing its Resource audience",
		]);
		expect(await auditRows()).toEqual([]);
	});

	it("issueCiMcpCredential reports BAD_GATEWAY and passes ORPCErrors through", async () => {
		const mcpServerUrl = "https://tedix-unified.mcp.tedix.dev/mcp";
		mocks.getAppBySlug.mockResolvedValue({
			id: "app-1",
			slug: "tedix-unified",
			organizationId: "org-1",
			metadata: { mcpConfig: { descopeResourceId: "RS1" } },
		});
		const error = await rejection(
			makeClient().issueCiMcpCredential({ mcpServerUrl }),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).toBe(
			"CI MCP credential issuance failed: Descope 500",
		);

		mocks.getAppBySlug.mockResolvedValue(null);
		const notFound = await rejection(
			makeClient().issueCiMcpCredential({ mcpServerUrl }),
		);
		expect(notFound.code).toBe("NOT_FOUND");
	});

	it("deleteCiMcpCredentialClient reports a rejected Descope delete as BAD_GATEWAY", async () => {
		mocks.getAppBySlug.mockResolvedValue({
			id: "app-1",
			slug: "tedix-unified",
			organizationId: "org-1",
			metadata: { mcpConfig: { descopeResourceId: "RS1" } },
		});
		mocks.deleteDescopeMcpServerClient.mockRejectedValue(
			new Error("Descope 500"),
		);
		const error = await rejection(
			makeClient().deleteCiMcpCredentialClient({
				clientId: "client-1",
				mcpServerId: "RS1",
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			}),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).toBe(
			"CI MCP credential client delete failed: Descope 500",
		);
	});

	it("issueCiMcpCredential does not reveal app existence to a non-platform key", async () => {
		const client = makeClient(["apps:write"]);
		const otherOrgApp = {
			id: "app-2",
			slug: "tedix-unified",
			organizationId: "org-2",
			metadata: { mcpConfig: { descopeResourceId: "RS2" } },
		};
		const outcomes = [];
		for (const [mcpServerUrl, app] of [
			["https://missing-app.mcp.tedix.dev/mcp", null],
			[
				"https://other-org-app.mcp.tedix.dev/mcp",
				{ ...otherOrgApp, slug: "other-org-app" },
			],
			["https://tedix-unified.mcp.tedix.dev/mcp", null],
			["https://tedix-unified.mcp.tedix.dev/mcp", otherOrgApp],
		] as const) {
			mocks.getAppBySlug.mockResolvedValue(app);
			const error = await rejection(
				client.issueCiMcpCredential({ mcpServerUrl }),
			);
			outcomes.push(`${error.code}: ${error.message}`);
		}
		expect(outcomes[0]).toMatch(/^FORBIDDEN: /);
		expect(outcomes[1]).toBe(outcomes[0]);
		expect(outcomes[2]).toMatch(/^FORBIDDEN: /);
		expect(outcomes[3]).toBe(outcomes[2]);
		expect(mocks.createDescopeMcpServerClient).not.toHaveBeenCalled();
	});
});

describe("AIH client change audit", () => {
	const mcpServerId = "RS1";
	const before = { scopes: ["tools:read"], tags: ["old"] };
	const after = { scopes: ["tools:write"], tags: ["new"] };
	const registered = {
		id: "record-1",
		client_id: "oauth-client-1",
		name: "Codex",
	};

	it("records create, update and delete without persisting the client secret", async () => {
		const credentials = {
			id: registered.id,
			clientId: registered.client_id,
			clientSecret: "local-test-client-secret",
		};
		mocks.createDescopeMcpServerClient.mockResolvedValue(credentials);
		mocks.searchDescopeMcpServerClients
			.mockResolvedValueOnce([{ ...registered, ...before }])
			.mockResolvedValueOnce([{ ...registered, ...after }]);
		mocks.updateDescopeMcpServerClient.mockResolvedValue({
			...registered,
			...after,
		});
		const client = makeClient();
		await client.createMcpClient({
			mcpServerId,
			name: registered.name,
			...before,
		});
		await client.updateMcpClient({
			mcpServerId,
			id: registered.id,
			name: registered.name,
			...after,
		});
		await client.deleteMcpClient({ mcpServerId, id: registered.id });

		const rows = await auditRows();
		expect(rows).toHaveLength(3);
		const entry = (action: string, before: unknown, after: unknown) => ({
			action: `aih_mcp_client.${action}`,
			actorId: "key-1",
			actorType: "api_key",
			resourceId: registered.id,
			metadata: expect.objectContaining({
				mcpServerId,
				clientId: registered.client_id,
				clientName: registered.name,
				platformAdmin: true,
				before,
				after,
			}),
		});
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining(entry("created", null, before)),
				expect.objectContaining(entry("updated", before, after)),
				expect.objectContaining(entry("deleted", after, null)),
			]),
		);
		expect(JSON.stringify(rows)).not.toContain(credentials.clientSecret);
	});

	it("records one row per repair or prune and none for previews or skipped clients", async () => {
		const repaired = {
			scopes: after.scopes,
			tags: [
				"client:codex",
				"old",
				"purpose:devtool",
				"registration:dcr",
				"server:example",
			],
		};
		const pruned = {
			id: "record-2",
			name: "Claude Code",
			scopes: [],
			tags: [],
		};
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: mcpServerId,
			name: "Example",
		});
		mocks.searchDescopeMcpServerClients
			.mockResolvedValueOnce([{ ...registered, ...before }, pruned])
			.mockResolvedValueOnce([{ ...registered, ...before }, pruned])
			.mockResolvedValueOnce([{ ...registered, ...repaired }]);
		mocks.updateDescopeMcpServerClient.mockResolvedValue({
			...registered,
			...repaired,
		});
		const client = makeClient();
		const input = {
			mcpServerId,
			scopes: after.scopes,
			pruneEmptyScopeClients: true,
		};

		await client.repairDevtoolDcrClients(input);
		expect(await auditRows()).toEqual([]);
		expect(mocks.updateDescopeMcpServerClient).not.toHaveBeenCalled();
		expect(mocks.deleteDescopeMcpServerClient).not.toHaveBeenCalled();

		await client.repairDevtoolDcrClients({ ...input, dryRun: false });
		await client.repairDevtoolDcrClients({ ...input, dryRun: false });
		const rows = await auditRows();
		expect(rows).toHaveLength(2);
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action: "aih_mcp_client.repaired",
					resourceId: registered.id,
					metadata: expect.objectContaining({ before, after: repaired }),
				}),
				expect.objectContaining({
					action: "aih_mcp_client.pruned",
					resourceId: pruned.id,
					metadata: expect.objectContaining({
						before: { scopes: [], tags: [] },
						after: null,
					}),
				}),
			]),
		);
	});
});
