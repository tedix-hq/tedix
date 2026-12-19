import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { buildTedixMcpResourceUri } from "@tedix/auth/aih-audiences";
import { createDbClient } from "@tedix/db/client";
import { getAuditEventsByResource } from "@tedix/db/queries/audit";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	requireAppForOrgOrNotFound: vi.fn(),
	getToolsByAppId: vi.fn(),
	updateApp: vi.fn(),
	loadDescopeMcpServer: vi.fn(),
	registerDescopeMcpResource: vi.fn(),
	updateMcpServerRegistration: vi.fn(),
}));

vi.mock("../app-scope", () => ({
	requireAppForOrgOrNotFound: mocks.requireAppForOrgOrNotFound,
}));

vi.mock("@tedix/db/queries/tools/app-tools", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getToolsByAppId: mocks.getToolsByAppId,
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	updateApp: mocks.updateApp,
}));

vi.mock("@tedix/auth/aih-mcp-server", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	loadDescopeMcpServer: mocks.loadDescopeMcpServer,
	registerDescopeMcpResource: mocks.registerDescopeMcpResource,
}));

vi.mock("../../lib/provider-facts-cache", () => ({
	updateMcpServerRegistration: mocks.updateMcpServerRegistration,
}));

import {
	adoptResourceProcedure,
	registerProcedure,
	syncScopesProcedure,
} from "./mcp-server-procedures";

const ORG_ID = "org-1";
const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const RAW = "descope secret detail K000123 at https://api.descope.com/v1/x";

function makeClient(
	env: Record<string, unknown> = {},
	db = {} as BaseContext["db"],
) {
	const context = {
		authType: "apikey",
		db,
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P123",
			...env,
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/mcp-server"),
		apiKey: { id: "key-1", scopes: ["apps:write", "platform:admin"] },
		waitUntil: () => {},
	} as unknown as BaseContext;
	return createRouterClient(
		{
			adoptResource: adoptResourceProcedure,
			register: registerProcedure,
			syncScopes: syncScopesProcedure,
		},
		{ context },
	);
}

function auditDb(sqlite: DatabaseSync) {
	sqlite.exec(schemaDdl(auditEvents));
	return createDbClient(createD1Facade(sqlite));
}

function stubApp(mcpConfig?: Record<string, unknown>) {
	mocks.requireAppForOrgOrNotFound.mockResolvedValue({
		id: APP_ID,
		slug: "acme",
		name: "Acme",
		description: null,
		organizationId: ORG_ID,
		metadata: mcpConfig ? { mcpConfig } : {},
	});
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
	vi.resetAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
	mocks.getToolsByAppId.mockResolvedValue([]);
	mocks.updateApp.mockResolvedValue(undefined);
});

it("syncScopes requires Descope registration for the descope-api strategy", async () => {
	stubApp({ scopeSync: { strategy: "descope-api" } });
	await expect(
		makeClient().syncScopes({ appId: APP_ID }),
	).rejects.toMatchObject({
		code: "PRECONDITION_FAILED",
		message: "MCP Server not registered in Descope. Call register first.",
	});
});

describe("Descope failures surface as gateway errors", () => {
	it("register: rejected registration is a 502 without the upstream message", async () => {
		stubApp();
		mocks.registerDescopeMcpResource.mockRejectedValue(new Error(RAW));
		const error = await rejection(makeClient().register({ appId: APP_ID }));
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).not.toContain("K000123");
		expect(error.message).not.toContain("descope secret");
	});

	it.each([
		["network connection lost", new Error("Network connection lost.")],
		["DNS failure", new Error("Network connection failed: " + RAW)],
		["Node fetch failure", new TypeError("fetch failed")],
		["aborted fetch", new DOMException(RAW, "AbortError")],
		["timed-out fetch", new DOMException(RAW, "TimeoutError")],
	])("register: %s is a 503", async (_label, failure) => {
		stubApp();
		mocks.registerDescopeMcpResource.mockRejectedValue(failure);
		await expect(
			makeClient().register({ appId: APP_ID }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Descope is temporarily unreachable. Try again shortly.",
		});
	});

	it("register: a response without an ID is a 502", async () => {
		stubApp();
		mocks.registerDescopeMcpResource.mockResolvedValue({ id: "" });
		const error = await rejection(makeClient().register({ appId: APP_ID }));
		expect(error.code).toBe("BAD_GATEWAY");
	});

	it("register: a TypeError while preparing a refresh maps to 502", async () => {
		stubApp({ descopeResourceId: "res-1" });
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: "res-1",
			tags: [null],
		});
		await expect(
			makeClient().register({ appId: APP_ID }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Descope rejected the MCP server request.",
		});
		expect(mocks.updateMcpServerRegistration).not.toHaveBeenCalled();
	});

	it("syncScopes: a Descope failure records lastError and skips the success audit", async () => {
		using sqlite = new DatabaseSync(":memory:");
		const db = auditDb(sqlite);
		stubApp({
			descopeResourceId: "res-1",
			scopeSync: { strategy: "descope-api" },
		});
		mocks.loadDescopeMcpServer.mockRejectedValue(new Error(RAW));
		const error = await rejection(
			makeClient({}, db).syncScopes({ appId: APP_ID }),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).not.toContain("K000123");
		expect(mocks.updateApp.mock.lastCall?.[2]).toMatchObject({
			metadata: { mcpConfig: { scopeSync: { lastError: RAW } } },
		});
		expect(await getAuditEventsByResource(db, ORG_ID, "app", APP_ID)).toEqual(
			[],
		);
	});

	it("adoptResource: load and update failures map to gateway errors", async () => {
		stubApp();
		mocks.loadDescopeMcpServer.mockRejectedValue(new Error(RAW));
		const loadError = await rejection(
			makeClient().adoptResource({ appId: APP_ID, descopeResourceId: "RS2" }),
		);
		expect(loadError.code).toBe("BAD_GATEWAY");
		expect(loadError.message).not.toContain("K000123");

		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: "RS2",
			audienceWhitelist: ["https://mcp.tedix.test/acme"],
		});
		const audienceError = await rejection(
			makeClient().adoptResource({ appId: APP_ID, descopeResourceId: "RS2" }),
		);
		expect(audienceError.code).toBe("BAD_REQUEST");
	});

	it("adoptResource: a missing DESCOPE_PROJECT_ID fails before calling Descope", async () => {
		stubApp();
		const error = await rejection(
			makeClient({ DESCOPE_PROJECT_ID: undefined }).adoptResource({
				appId: APP_ID,
				descopeResourceId: "RS2",
			}),
		);
		expect(error.code).toBe("INTERNAL_SERVER_ERROR");
		expect(mocks.loadDescopeMcpServer).not.toHaveBeenCalled();
	});
});

describe("MCP server audit events", () => {
	it("attributes a new registration to the API key", async () => {
		using sqlite = new DatabaseSync(":memory:");
		const db = auditDb(sqlite);
		stubApp();
		mocks.registerDescopeMcpResource.mockResolvedValue({ id: "res-1" });

		await makeClient({}, db).register({ appId: APP_ID });

		expect(
			await getAuditEventsByResource(db, ORG_ID, "app", APP_ID),
		).toMatchObject([
			{
				action: "mcp_server.registered",
				actorId: "key-1",
				actorType: "api_key",
				metadata: { descopeResourceId: "res-1" },
			},
		]);
	});

	it("attributes resource adoption and flags platform admin access", async () => {
		using sqlite = new DatabaseSync(":memory:");
		const db = auditDb(sqlite);
		stubApp();
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: "RS2",
			audienceWhitelist: [buildTedixMcpResourceUri("acme")],
		});

		await makeClient({}, db).adoptResource({
			appId: APP_ID,
			descopeResourceId: "RS2",
		});

		expect(
			await getAuditEventsByResource(db, ORG_ID, "app", APP_ID),
		).toMatchObject([
			{
				action: "mcp_server.resource_adopted",
				actorId: "key-1",
				actorType: "api_key",
				metadata: { platformAdmin: true, descopeResourceId: "RS2" },
			},
		]);
	});

	it.each(["descope-api", "resource-metadata"])(
		"writes one successful scope-sync audit row for %s",
		async (strategy) => {
			using sqlite = new DatabaseSync(":memory:");
			const db = auditDb(sqlite);
			stubApp({
				...(strategy === "descope-api" ? { descopeResourceId: "res-1" } : {}),
				scopeSync: { strategy },
			});
			mocks.loadDescopeMcpServer.mockResolvedValue({ id: "res-1" });

			const { scopeCount } = await makeClient({}, db).syncScopes({
				appId: APP_ID,
			});

			expect(
				await getAuditEventsByResource(db, ORG_ID, "app", APP_ID),
			).toMatchObject([
				{
					action: "mcp_server.scopes_synced",
					actorId: "key-1",
					actorType: "api_key",
					metadata: { strategy, scopeCount },
				},
			]);
		},
	);
});
