import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createApiKey } from "@tedix/db/queries/api-keys";
import { apiKeys } from "@tedix/db/schema/api-keys";
import * as agentTables from "@tedix/db/schema/external-agent-identity";
import { principalIdentities } from "@tedix/db/schema/principal-identities";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	remove: vi.fn(),
	load: vi.fn(),
	search: vi.fn(),
	secret: vi.fn(),
}));
vi.mock("@tedix/auth/aih-client", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-client")>()),
	createDescopeMcpServerClient: mocks.create,
	deleteDescopeMcpServerClient: mocks.remove,
	loadDescopeMcpServer: mocks.load,
	searchDescopeMcpServerClients: mocks.search,
	getDescopeMcpServerClientSecret: mocks.secret,
}));
import { externalAgentIdentityContractRouter } from "./external-agent-identity";
import {
	forgetMcpServerClients,
	forgetMcpServerRegistrations,
} from "../../lib/provider-facts-cache";
const ORG = "00000000-0000-4000-8000-000000000001";
const PRINCIPAL = "00000000-0000-4000-8000-000000000002";
const SESSION = "00000000-0000-4000-8000-000000000003";
const NOW = "2030-01-01T00:00:00.000Z";
const DEADLINE = "2030-01-01T00:02:00.000Z";
const INPUT = {
	organizationId: ORG,
	principalId: PRINCIPAL,
	sessionId: SESSION,
	scopes: ["mcp:work.read"],
	mcpServerUrl: "https://example.mcp.tedix.dev/mcp",
};
let sqlite: DatabaseSync;
let db: ReturnType<typeof createDbClient>;
let rawKey: string;
let keyId: string;
let pending: Promise<unknown>[];
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
	vi.clearAllMocks();
	forgetMcpServerRegistrations();
	forgetMcpServerClients();
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		[apiKeys, principalIdentities, ...Object.values(agentTables)]
			.flatMap(tableDdl)
			.join(";"),
	);
	db = createDbClient(createD1Facade(sqlite));
	pending = [];
	const key = await createApiKey(db, {
		organizationId: ORG,
		name: "Fixture enrollment key",
		expiresAt: DEADLINE,
	});
	rawKey = key.rawKey;
	keyId = key.apiKey.id;
	await db.insert(agentTables.externalAgentPrincipals).values({
		id: PRINCIPAL,
		organizationId: ORG,
		key: "fixture-cloud",
		displayName: "Cloud fixture",
		status: "active",
		credentialBindingType: "api_key",
		credentialBindingId: keyId,
		createdByType: "user",
		createdById: "fixture-owner",
		metadata: { platform: "codex-cloud", allowedScopes: ["mcp:work.read"] },
	});
	await db.insert(agentTables.externalAgentSessions).values({
		id: SESSION,
		organizationId: ORG,
		principalId: PRINCIPAL,
		externalSessionKey: "codex:fixture",
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "fixture",
		modelId: "fixture",
		modelVersion: "1",
		identitySource: "explicit",
		status: "active",
		creditEligible: true,
		startedAt: NOW,
		lastSeenAt: NOW,
	});
	mocks.load.mockResolvedValue({
		id: "fixture-resource",
		approvedScopes: { connectionsScopes: [{ name: "mcp:work.read" }] },
	});
});
afterEach(async () => {
	await Promise.all(pending);
	sqlite.close();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});
function client(extraHeaders: Record<string, string> = {}) {
	const ctx = {
		db,
		env: {
			PLATFORM_SERVICE_TOKEN: "fixture-signing",
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "Pfixture",
			DESCOPE_MANAGEMENT_KEY: "fixture-management",
		} as CloudflareEnv,
		headers: new Headers({
			"X-API-Key": rawKey,
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-external-agent-session-exchange",
			...extraHeaders,
		}),
		url: new URL("https://api/rpc/externalAgentIdentity/issueMcpCredential"),
		waitUntil: (p: Promise<unknown>) => {
			pending.push(p);
		},
	} as BaseContext;
	vi.spyOn(db.query.apps, "findFirst").mockResolvedValue({
		organizationId: ORG,
		slug: "example",
		metadata: { mcpConfig: { descopeResourceId: "fixture-resource" } },
	} as never);
	return createRouterClient(externalAgentIdentityContractRouter, {
		context: ctx,
	});
}
describe("session token exchange", () => {
	it("does not register a fallback client on resource lookup failure or an empty scope request", async () => {
		await expect(
			client().issueMcpCredential({ ...INPUT, scopes: [] }),
		).rejects.toThrow();
		mocks.load.mockRejectedValueOnce(new Error("provider unavailable"));
		await expect(client().issueMcpCredential(INPUT)).rejects.toThrow();
		expect(mocks.create).not.toHaveBeenCalled();
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM external_agent_mcp_credentials")
				.get(),
		).toEqual({ n: 0 });
	});
});
