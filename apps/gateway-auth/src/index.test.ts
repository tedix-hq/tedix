import { beforeEach, expect, it, vi } from "vite-plus/test";

const { schemaIssue, grant, session } = vi.hoisted(() => ({
	schemaIssue: vi.fn(),
	grant: vi.fn(),
	session: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({
	withCoreStore: (_env: unknown, run: () => unknown) => run(),
	trackedExecutionContext: (ctx: unknown) => ctx,
}));
vi.mock("@tedix/db/d1-ledger", () => ({
	withD1Ledger: (_label: string, run: () => unknown) => run(),
}));
vi.mock("../../api/src/core-schema", () => ({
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

it("wakes for the gateway without running a check, and only on the bound entrypoint", async () => {
	const response = await ask(request("/wake"));
	expect(response.status).toBe(204);
	expect(schemaIssue).toHaveBeenCalledOnce();
	expect(grant).not.toHaveBeenCalled();
	expect(session).not.toHaveBeenCalled();

	expect((await ask(request("/wake", "GET"))).status).toBe(404);
	expect(publicWorker.fetch(request("/wake"), env).status).toBe(404);
});
