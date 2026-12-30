import { beforeEach, expect, it, vi } from "vite-plus/test";

const { schemaIssue, pending, preconnect, grant, session } = vi.hoisted(() => ({
	pending: vi.fn(() => false),
	preconnect: vi.fn(),
	schemaIssue: vi.fn(),
	grant: vi.fn(),
	session: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({
	preconnectCoreStore: preconnect,
	withCoreStore: (_env: unknown, run: () => unknown) => run(),
	trackedExecutionContext: (ctx: unknown) => ctx,
}));
vi.mock("@tedix/db/d1-ledger", () => ({
	withD1Ledger: (_label: string, run: () => unknown) => run(),
}));
vi.mock("../../api/src/core-schema", () => ({
	schemaCheckPending: pending,
	postgresSchemaIssue: schemaIssue,
}));
vi.mock("../../api/src/http/mcp-grant-app", () => ({
	default: { fetch: grant },
}));
vi.mock("../../api/src/http/mcp-session-auth-app", () => ({
	default: { fetch: session },
}));

import { getServiceBindingPrincipal } from "../../api/src/service-principal";
import publicWorker, { GatewayAuthEntrypoint } from "./index";

const GRANT = "/rpc/organizations/verifyMultiOrgMcpGrant";
const SESSION = "/rpc/externalAgentIdentity/resolveSessionAuth";
const env = {} as CloudflareEnv;
const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
const request = (path: string, method = "POST") =>
	new Request(`https://api${path}`, { method });
const ask = (value: Request) =>
	new GatewayAuthEntrypoint(ctx, env).fetch(value);

beforeEach(() => {
	preconnect.mockClear();
	schemaIssue.mockReset().mockResolvedValue(null);
	for (const check of [grant, session])
		check
			.mockReset()
			.mockImplementation(async (value: Request) =>
				Response.json(getServiceBindingPrincipal(value)),
			);
});

it("runs only the two checks, as the gateway, and only on the bound entrypoint", async () => {
	expect(await (await ask(request(GRANT))).json()).toBe("mcp-edge");
	expect(await (await ask(request(SESSION))).json()).toBe("mcp-edge");
	expect(grant).toHaveBeenCalledOnce();
	expect(session).toHaveBeenCalledOnce();

	for (const other of [
		request(GRANT, "GET"),
		request("/rpc/organizations/list"),
		request("/rpc/externalAgentIdentity/revokeMcpCredential"),
		request("/constructor"),
	])
		expect((await ask(other)).status).toBe(404);
	for (const path of [GRANT, SESSION])
		expect(publicWorker.fetch(request(path), env).status).toBe(404);
	expect(grant).toHaveBeenCalledOnce();
	expect(session).toHaveBeenCalledOnce();
});

it.each([
	[GRANT, grant],
	[SESSION, session],
])("refuses %s while the database schema is behind", async (path, check) => {
	schemaIssue.mockResolvedValue({ error: "schema_behind" });
	expect((await ask(request(path))).status).toBe(503);
	expect(check).not.toHaveBeenCalled();
});

it("connects during a cold schema lookup but withholds the grant until it passes", async () => {
	const schema = Promise.withResolvers<null>();
	schemaIssue.mockReturnValueOnce(schema.promise);
	pending.mockReturnValueOnce(true);
	const response = ask(request(GRANT));
	expect(preconnect).toHaveBeenCalledOnce();
	expect(grant).not.toHaveBeenCalled();
	schema.resolve(null);
	expect((await response).status).toBe(200);
	await ask(request(GRANT));
	expect(preconnect).toHaveBeenCalledOnce();
	expect(grant).toHaveBeenCalledTimes(2);
});

it("wakes for the gateway without running a check, and only on the bound entrypoint", async () => {
	const response = await ask(request("/wake"));
	expect(response.status).toBe(204);
	expect(schemaIssue).toHaveBeenCalledOnce();
	expect(grant).not.toHaveBeenCalled();
	expect(session).not.toHaveBeenCalled();

	expect((await ask(request("/wake", "GET"))).status).toBe(404);
	expect(publicWorker.fetch(request("/wake"), env).status).toBe(404);
});
