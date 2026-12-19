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
import { createApiKey } from "@tedix/db/queries/api-keys/lifecycle";
import { apiKeys } from "@tedix/db/schema/api-keys";
import * as agentTables from "@tedix/db/schema/external-agent-identity";
import { principalIdentities } from "@tedix/db/schema/principal-identities";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { issueExternalAgentWorkloadGrant } from "@tedix/auth/workload-identity";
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
	searchDescopeMcpServerClients: mocks.search,
	getDescopeMcpServerClientSecret: mocks.secret,
}));
vi.mock("@tedix/auth/aih-mcp-server", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-mcp-server")>()),
	loadDescopeMcpServer: mocks.load,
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
function client(
	extraHeaders: Record<string, string> = {},
	extraEnv: Record<string, unknown> = {},
) {
	const ctx = {
		db,
		env: {
			PLATFORM_SERVICE_TOKEN: "fixture-signing",
			SECRETS_MASTER_KEY: "fixture-grant-secret",
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "Pfixture",
			DESCOPE_MANAGEMENT_KEY: "fixture-management",
			...extraEnv,
		} as unknown as CloudflareEnv,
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
	it("refuses a session the organization store has ended", async () => {
		const entry = vi.fn().mockResolvedValue({ allowed: false, state: "ended" });
		const grant = await issueExternalAgentWorkloadGrant({
			secret: "fixture-grant-secret",
			organizationId: ORG,
			principalId: PRINCIPAL,
			sessionId: SESSION,
			exchangeId: "fixture-exchange",
			scopes: INPUT.scopes,
			expiresAt: Math.floor(Date.now() / 1_000) + 60,
		});
		await expect(
			client(
				{ "X-Tedix-External-Agent-Workload-Grant": grant },
				{
					ORGANIZATION_INTERACTION_PILOT: ORG,
					WORKSPACE_RUNTIME: { organizationAgentSessionEntry: entry },
				},
			).issueMcpCredential(INPUT),
		).rejects.toThrow("Active session not found");
		expect(entry).toHaveBeenCalledWith({
			orgId: ORG,
			principalId: PRINCIPAL,
			sessionId: SESSION,
		});
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("logs why the organization store could not confirm the session", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const entry = vi.fn().mockRejectedValue(new TypeError("binding missing"));
		const grant = await issueExternalAgentWorkloadGrant({
			secret: "fixture-grant-secret",
			organizationId: ORG,
			principalId: PRINCIPAL,
			sessionId: SESSION,
			exchangeId: "fixture-exchange",
			scopes: INPUT.scopes,
			expiresAt: Math.floor(Date.now() / 1_000) + 60,
		});
		await expect(
			client(
				{ "X-Tedix-External-Agent-Workload-Grant": grant },
				{
					ORGANIZATION_INTERACTION_PILOT: ORG,
					WORKSPACE_RUNTIME: { organizationAgentSessionEntry: entry },
				},
			).issueMcpCredential(INPUT),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		const logged = warn.mock.calls.filter(
			([line]) => line?.event === "agent_session_entry_unconfirmed",
		);
		expect(logged).toEqual([
			[
				expect.objectContaining({
					organizationId: ORG,
					exception: expect.objectContaining({ type: "TypeError" }),
				}),
			],
		]);
		warn.mockRestore();
	});
	it("survives a failing exchange counter without a 500", async () => {
		const grant = await issueExternalAgentWorkloadGrant({
			secret: "fixture-grant-secret",
			organizationId: ORG,
			principalId: PRINCIPAL,
			sessionId: SESSION,
			exchangeId: "fixture-exchange",
			scopes: INPUT.scopes,
			expiresAt: Math.floor(Date.now() / 1_000) + 60,
		});
		const consume = vi.fn().mockRejectedValue(new Error("internal error"));
		const counter = {
			MACHINE_CONNECTIONS: {
				getByName: () => ({ consumeExternalAgentExchange: consume }),
			},
		};
		const issue = () =>
			client(
				{ "X-Tedix-External-Agent-Workload-Grant": grant },
				counter,
			).issueMcpCredential(INPUT);
		const codeOf = (promise: Promise<unknown>) =>
			promise.then(
				() => "OK",
				(error: { code?: string }) => error.code,
			);
		const limits = () =>
			sqlite
				.prepare(
					"SELECT request_count AS n FROM external_agent_exchange_limits",
				)
				.get();

		// Retried once, then charged to the shared table; issuance continues.
		await issue().catch(() => undefined);
		expect(mocks.load).toHaveBeenCalled();
		expect(consume).toHaveBeenCalledTimes(2);
		expect(limits()).toEqual({ n: 1 });

		// A minute the counter already reserved stays closed.
		sqlite.exec("UPDATE external_agent_exchange_limits SET request_count = 30");
		expect(await codeOf(issue())).toBe("TOO_MANY_REQUESTS");

		sqlite.exec("DROP TABLE external_agent_exchange_limits");
		expect(await codeOf(issue())).toBe("SERVICE_UNAVAILABLE");
	});
});
