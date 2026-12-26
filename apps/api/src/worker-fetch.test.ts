import { beforeEach, expect, it, vi } from "vite-plus/test";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";

const { readAppliedPostgresMigrations } = vi.hoisted(() => ({
	readAppliedPostgresMigrations: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({
	coreQueryDb: vi.fn(),
	withCoreStore: (_env: unknown, read: () => unknown) => read(),
	trackCoreStoreWork: vi.fn(),
	TRACKED_CLOSE_DELAY_MS: 0,
}));

vi.mock("@tedix/db/d1-ledger", () => ({
	withD1Ledger: (_label: string, read: () => unknown) => read(),
}));

const sessionAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("./http/mcp-session-auth-app", () => ({
	default: { fetch: sessionAuthFetch },
}));

const appDiscoveryFetch = vi.hoisted(() => vi.fn());
vi.mock("./http/mcp-app-discovery-app", () => ({
	default: { fetch: appDiscoveryFetch },
}));

vi.mock("@tedix/db/queries/migration-inspection", () => ({
	readAppliedPostgresMigrations,
}));

beforeEach(() => {
	vi.resetModules();
	readAppliedPostgresMigrations.mockReset();
	sessionAuthFetch.mockReset();
	appDiscoveryFetch.mockReset();
});

async function sessionAuthRequest() {
	const [{ serveFetch }, { bindMcpServicePrincipal }] = await Promise.all([
		import("./worker-fetch"),
		import("./service-principal"),
	]);
	const request = new Request(
		"https://api.example.test/rpc/externalAgentIdentity/resolveSessionAuth",
		{ method: "POST" },
	);
	bindMcpServicePrincipal(request);
	return serveFetch(
		request,
		{ CORE_STORE: "postgres" } as CloudflareEnv,
		{ waitUntil: vi.fn() } as unknown as ExecutionContext,
	);
}

it("refuses a behind schema before opening a session auth connection", async () => {
	readAppliedPostgresMigrations.mockResolvedValueOnce([]);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const refused = await sessionAuthRequest();
		expect(refused.status).toBe(503);
		expect(await refused.json()).toMatchObject({ error: "schema_behind" });
		expect(sessionAuthFetch).not.toHaveBeenCalled();
	} finally {
		log.mockRestore();
	}
});

async function appDiscoveryRequest() {
	const [{ serveFetch }, { bindMcpServicePrincipal }] = await Promise.all([
		import("./worker-fetch"),
		import("./service-principal"),
	]);
	const request = new Request(
		"https://api.example.test/rpc/apps/getBySlugWithTools",
		{ method: "POST" },
	);
	bindMcpServicePrincipal(request);
	return serveFetch(
		request,
		{ CORE_STORE: "postgres" } as CloudflareEnv,
		{ waitUntil: vi.fn() } as unknown as ExecutionContext,
	);
}

it("serves app discovery when a cold schema check loses its connection", async () => {
	readAppliedPostgresMigrations.mockRejectedValueOnce(
		new Error("query details", {
			cause: new Error("Connection terminated unexpectedly"),
		}),
	);
	appDiscoveryFetch.mockResolvedValueOnce(new Response("{}"));
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		expect((await appDiscoveryRequest()).status).toBe(200);
		expect(appDiscoveryFetch).toHaveBeenCalledOnce();
	} finally {
		log.mockRestore();
	}
});

it("refuses app discovery when the schema is behind", async () => {
	readAppliedPostgresMigrations.mockResolvedValueOnce([]);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		expect((await appDiscoveryRequest()).status).toBe(503);
		expect(appDiscoveryFetch).not.toHaveBeenCalled();
	} finally {
		log.mockRestore();
	}
});

async function healthRequest() {
	const { serveFetch } = await import("./worker-fetch");
	return () =>
		serveFetch(
			new Request("https://api.example.test/health"),
			{
				CORE_STORE: "postgres",
				TEDIX_FLEET_AUTHORITY_MODE: "disabled",
			} as CloudflareEnv,
			{ waitUntil: vi.fn() } as ExecutionContext,
		);
}

it.each([
	["schema_check_failed", new TypeError("query details"), "TypeError"],
	[
		"schema_check_unavailable",
		new Error("Connection terminated unexpectedly"),
		"Error",
	],
] as const)(
	"reports %s without caching the failure",
	async (code, cause, causeType) => {
		const health = await healthRequest();
		readAppliedPostgresMigrations
			.mockRejectedValueOnce(new Error("query details", { cause }))
			.mockResolvedValueOnce(REQUIRED_CORE_MIGRATIONS);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const failed = await health();
			expect(failed.status).toBe(503);
			expect(await failed.json()).toMatchObject({ error: code });
			expect(log).toHaveBeenCalledWith({
				event: code,
				migration: REQUIRED_CORE_MIGRATIONS.at(-1),
				message: `${code}: ${REQUIRED_CORE_MIGRATIONS.at(-1)}`,
				exception: { type: "Error", cause: { type: causeType } },
			});
			expect((await health()).status).toBe(200);
			expect((await health()).status).toBe(200);
			expect(readAppliedPostgresMigrations).toHaveBeenCalledTimes(2);
		} finally {
			log.mockRestore();
		}
	},
);

it("keeps refusing requests when the migration ledger is missing", async () => {
	const health = await healthRequest();
	readAppliedPostgresMigrations.mockRejectedValueOnce(
		new Error("query details", {
			cause: Object.assign(new Error("relation does not exist"), {
				code: "42P01",
			}),
		}),
	);
	const failed = await health();
	expect(failed.status).toBe(503);
	expect(await failed.json()).toMatchObject({ error: "schema_behind" });
	expect((await health()).status).toBe(503);
	expect(readAppliedPostgresMigrations).toHaveBeenCalledOnce();
});
