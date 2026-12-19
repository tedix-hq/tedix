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

const mcpServerId = "RS1";
const ciTarget = { mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp" };
const ciApp = {
	id: "app-1",
	slug: "tedix-unified",
	organizationId: "org-1",
	metadata: { mcpConfig: { descopeResourceId: mcpServerId } },
};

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

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(auditEvents));
	db = createDbClient(createD1Facade(sqlite));
	vi.resetAllMocks();
});

afterEach(() => sqlite.close());

async function auditRows() {
	const { data } = await searchAuditEvents(db, { organizationId: "org-1" });
	return data.sort((a, b) => a.action.localeCompare(b.action));
}

describe("Descope helper failures surface as gateway errors", () => {
	const descopeFailure = new Error("Descope 500");

	function expectGatewayFailure(call: Promise<unknown>) {
		return expect(call).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: expect.stringContaining(descopeFailure.message),
		});
	}

	beforeEach(() => {
		mocks.createDescopeMcpServerClient.mockRejectedValue(descopeFailure);
		mocks.deleteDescopeMcpServerClient.mockRejectedValue(descopeFailure);
	});

	it("reports failed create, update and delete without auditing a change", async () => {
		mocks.searchDescopeMcpServerClients.mockResolvedValue([]);
		mocks.updateDescopeMcpServerClient.mockRejectedValue(descopeFailure);
		const client = makeClient();
		const target = { id: "C1", mcpServerId };
		await expectGatewayFailure(
			client.createMcpClient({ name: "client", mcpServerId }),
		);
		await expectGatewayFailure(
			client.updateMcpClient({ ...target, name: "client" }),
		);
		await expectGatewayFailure(client.deleteMcpClient(target));
		expect(await auditRows()).toHaveLength(0);
	});

	it("reports a provider failure during repair", async () => {
		mocks.loadDescopeMcpServer.mockRejectedValue(descopeFailure);
		await expectGatewayFailure(
			makeClient().repairDevtoolDcrClients({ mcpServerId }),
		);
	});

	it("distinguishes a failed exchange from a missing resource audience", async () => {
		const client = makeClient();
		const exchange = { mcpServerId, clientId: "C1", clientSecret: "s" };
		const server = { id: mcpServerId, name: "server" };
		mocks.loadDescopeMcpServer
			.mockResolvedValueOnce({
				...server,
				audienceWhitelist: ["https://mcp.tedix.test"],
			})
			.mockResolvedValueOnce(server);
		mocks.exchangeAihClientCredentials.mockRejectedValue(descopeFailure);

		await expectGatewayFailure(client.exchangeClientCredentials(exchange));
		await expect(
			client.exchangeClientCredentials(exchange),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: expect.stringContaining("missing its Resource audience"),
		});
	});

	it("reports provider failures from CI credential issuance and deletion", async () => {
		mocks.getAppBySlug.mockResolvedValue(ciApp);
		const client = makeClient();
		await expectGatewayFailure(client.issueCiMcpCredential(ciTarget));
		await expectGatewayFailure(
			client.deleteCiMcpCredentialClient({
				...ciTarget,
				clientId: "C1",
				mcpServerId,
			}),
		);
	});

	it("preserves NOT_FOUND for a platform key targeting a missing app", async () => {
		mocks.getAppBySlug.mockResolvedValue(null);
		await expect(
			makeClient().issueCiMcpCredential(ciTarget),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("CI credential authorization", () => {
	it("rejects non-Unified targets before looking up the app", async () => {
		const client = makeClient(["apps:write"]);
		await expect(
			client.issueCiMcpCredential({
				mcpServerUrl: "https://other-app.mcp.tedix.dev/mcp",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.getAppBySlug).not.toHaveBeenCalled();
	});

	it("returns the same denial for missing and out-of-org Unified apps", async () => {
		const client = makeClient(["apps:write"]);
		mocks.getAppBySlug
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ ...ciApp, organizationId: "org-2" });
		const missing = await client
			.issueCiMcpCredential(ciTarget)
			.catch((error: { code: string; message: string }) => ({
				code: error.code,
				message: error.message,
			}));
		expect(missing).toMatchObject({ code: "FORBIDDEN" });
		await expect(client.issueCiMcpCredential(ciTarget)).rejects.toMatchObject(
			missing,
		);
		expect(mocks.createDescopeMcpServerClient).not.toHaveBeenCalled();
	});
});

describe("AIH client change audit", () => {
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
		const target = { mcpServerId, id: registered.id };
		await client.createMcpClient({
			mcpServerId,
			name: registered.name,
			...before,
		});
		await client.updateMcpClient({
			...target,
			name: registered.name,
			...after,
		});
		await client.deleteMcpClient(target);

		const rows = await auditRows();
		expect(rows).toMatchObject([
			{
				action: "aih_mcp_client.created",
				actorId: "key-1",
				actorType: "api_key",
				resourceId: registered.id,
				metadata: {
					mcpServerId,
					clientId: registered.client_id,
					before: null,
					after: before,
				},
			},
			{
				action: "aih_mcp_client.deleted",
				resourceId: registered.id,
				metadata: { before: after, after: null },
			},
			{
				action: "aih_mcp_client.updated",
				resourceId: registered.id,
				metadata: { before, after },
			},
		]);
		expect(JSON.stringify(rows)).not.toContain(credentials.clientSecret);
	});

	it("records one row per repair or prune and none for previews or skipped clients", async () => {
		const pruned = { id: "record-2", name: "Claude Code" };
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: mcpServerId,
			name: "Example",
		});
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{ ...registered, ...before },
			pruned,
		]);
		mocks.updateDescopeMcpServerClient.mockImplementationOnce(
			async (_env, change) => {
				const repaired = { ...registered, ...change };
				mocks.searchDescopeMcpServerClients.mockResolvedValue([repaired]);
				return repaired;
			},
		);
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
		expect(await auditRows()).toMatchObject([
			{
				action: "aih_mcp_client.pruned",
				resourceId: pruned.id,
				metadata: { after: null },
			},
			{
				action: "aih_mcp_client.repaired",
				resourceId: registered.id,
				metadata: { before, after: { scopes: after.scopes } },
			},
		]);
	});
});
