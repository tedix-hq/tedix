import {
	apps,
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema-pg/core";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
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
import { EXTERNAL_AGENT_EXCHANGES_PER_MINUTE } from "@tedix/db/queries/external-agent-identity/sessions";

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
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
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
	core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG);
	await core.db.insert(apps).values({
		id: "example",
		name: "Example",
		slug: "example",
		organizationId: ORG,
		metadata: { mcpConfig: { descopeResourceId: "fixture-resource" } },
	});

	db = core.db;
	pending = [];
	const key = await createApiKey(db, {
		organizationId: ORG,
		name: "Fixture enrollment key",
		expiresAt: DEADLINE,
	});
	rawKey = key.rawKey;
	keyId = key.apiKey.id;
	await db.insert(externalAgentPrincipals).values({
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
	await db.insert(externalAgentSessions).values({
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

	vi.useRealTimers();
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
	return createRouterClient(externalAgentIdentityContractRouter, {
		context: ctx,
	});
}
function workloadGrant() {
	return issueExternalAgentWorkloadGrant({
		secret: "fixture-grant-secret",
		organizationId: ORG,
		principalId: PRINCIPAL,
		sessionId: SESSION,
		exchangeId: "fixture-exchange",
		scopes: INPUT.scopes,
		expiresAt: Math.floor(Date.now() / 1_000) + 60,
	});
}
describe("session token exchange", () => {
	it("does not register a fallback client when the resource lookup fails", async () => {
		mocks.load.mockRejectedValueOnce(new Error("provider unavailable"));
		await expect(client().issueMcpCredential(INPUT)).rejects.toThrow();
		expect(mocks.create).not.toHaveBeenCalled();
		expect(
			(
				await core.engine.query(
					"SELECT count(*) AS n FROM external_agent_mcp_credentials",
				)
			).rows[0],
		).toEqual({ n: 0 });
	});
	it("refuses a session the organization store has ended or cannot confirm", async () => {
		const grant = await workloadGrant();
		const issue = (entry: ReturnType<typeof vi.fn>) =>
			client(
				{ "X-Tedix-External-Agent-Workload-Grant": grant },
				{
					ORGANIZATION_INTERACTION_PILOT: ORG,
					WORKSPACE_RUNTIME: { organizationAgentSessionEntry: entry },
				},
			).issueMcpCredential(INPUT);
		const ended = vi.fn().mockResolvedValue({ allowed: false, state: "ended" });
		await expect(issue(ended)).rejects.toThrow("Active session not found");
		expect(ended).toHaveBeenCalledWith({
			orgId: ORG,
			principalId: PRINCIPAL,
			sessionId: SESSION,
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			issue(vi.fn().mockRejectedValue(new TypeError("binding missing"))),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("survives a failing exchange counter without a 500", async () => {
		const grant = await workloadGrant();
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
		const limits = async () =>
			(
				await core.engine.query(
					"SELECT request_count AS n FROM external_agent_exchange_limits",
				)
			).rows[0];

		// Retried once, then charged to the shared table; issuance continues.
		await issue().catch(() => undefined);
		expect(mocks.load).toHaveBeenCalled();
		expect(consume).toHaveBeenCalledTimes(2);
		expect(await limits()).toEqual({ n: 1 });

		// A minute the counter already reserved stays closed.
		await core.engine.exec(
			`UPDATE external_agent_exchange_limits SET request_count = ${EXTERNAL_AGENT_EXCHANGES_PER_MINUTE}`,
		);
		expect(await codeOf(issue())).toBe("TOO_MANY_REQUESTS");

		await core.engine.exec("DROP TABLE external_agent_exchange_limits");
		expect(await codeOf(issue())).toBe("SERVICE_UNAVAILABLE");
	});
});
