import assert from "node:assert/strict";

// The voice and ACP socket routes (/voice/call, /voice/input,
// /voice/transcribe, /voice/provider-health and the WebSocket upgrade) all
// admit through authenticateAcpUpgrade; Descope validation is the only fake.
const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
mock.module("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkerEntrypoint: class {},
	RpcTarget: class {},
	WorkflowEntrypoint: class {},
	tracing: {},
	exports: {},
	env: {},
	waitUntil: (_promise: Promise<unknown>) => {},
}));
const jwt = await import("@tedix/auth/jwt");
const payloads = new Map<string, Record<string, unknown>>();
mock.module("@tedix/auth/jwt", () => ({
	...jwt,
	decodeTokenUnsafe: (token: string) => payloads.get(token) ?? null,
	validateToken: async (token: string) => {
		const payload = payloads.get(token);
		if (!payload) throw new Error("internal detail");
		return payload;
	},
}));
const { authenticateAcpUpgrade } = await import("./worker-auth");
type ResolvedTedi = import("./isolate-health").ResolvedTedi;

const tediB: ResolvedTedi = {
	id: "tedi-b",
	slug: "tedi-b",
	orgId: "org-b",
	isolateAgentId: "tedi-b",
	organizationDescopeTenantId: "tenant-b",
	descopeMcpResourceId: null,
};
const env = { DESCOPE_PROJECT_ID: "project" } as unknown as Cloudflare.Env;
const base = { iss: "descope", aud: "project", iat: 1, exp: 2 };
payloads.set("user-b", { ...base, sub: "user-b", dct: "tenant-b" });
payloads.set("user-a", { ...base, sub: "user-a", dct: "tenant-a" });
payloads.set("no-tenant", { ...base, sub: "user-x" });
payloads.set("tedi-a", {
	...base,
	sub: "key-a",
	dct: "tenant-b",
	entityType: "tedi",
	tediId: "tedi-a",
	descopeUserId: "tedi-a-user",
});

async function admit(token: string, tedi = tediB) {
	return authenticateAcpUpgrade(
		new Request("https://tedi-b.example/voice/call", {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
		}),
		env,
		tedi,
	);
}

for (const [token, reason] of [
	["user-a", "a user token for another organization"],
	["no-tenant", "a token without a tenant"],
	["tedi-a", "a tedi token for another tedi"],
] as const) {
	const result = await admit(token);
	assert.equal(result.ok, false, `${reason} is rejected`);
	if (!result.ok) assert.equal(result.response.status, 401, reason);
}

const invalid = await admit("invalid");
assert.equal(invalid.ok, false);
if (!invalid.ok) {
	assert.equal(invalid.response.status, 401);
	assert.deepEqual(await invalid.response.json(), {
		error: "Unauthorized",
		message: "Invalid token",
	});
	const challenge = invalid.response.headers.get("WWW-Authenticate") ?? "";
	assert.match(challenge, /error_description="Invalid token"/);
	assert.doesNotMatch(challenge, /internal detail/);
}

const untenanted = await admit("user-b", {
	...tediB,
	organizationDescopeTenantId: null,
});
assert.equal(untenanted.ok, false, "a tedi without a tenant fails closed");

const same = await admit("user-b");
assert.equal(same.ok, true, "a same-organization user token connects");
if (same.ok) {
	assert.equal(same.actingUserId, "user-b");
	assert.equal(same.orgId, "tenant-b");
}
