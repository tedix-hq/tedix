import assert from "node:assert/strict";
import { mock as nodeMock } from "node:test";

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
const { authenticateAcpUpgrade, authenticateMcp } =
	await import("./worker-auth");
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
payloads.set("eyJ-user-b", { ...base, sub: "user-b", dct: "tenant-b" });
payloads.set("eyJ-user-a", { ...base, sub: "user-a", dct: "tenant-a" });
payloads.set("no-tenant", { ...base, sub: "user-x" });
payloads.set("tedi-a", {
	...base,
	sub: "key-a",
	dct: "tenant-b",
	entityType: "tedi",
	tediId: "tedi-a",
	descopeUserId: "tedi-a-user",
});

async function admitMcp(token: string) {
	return authenticateMcp(
		new Request("https://tedi-b.example/mcp", {
			headers: { Authorization: `Bearer ${token}` },
		}),
		env,
		tediB,
	);
}

const sameTenantMcp = await admitMcp("eyJ-user-b");
assert.equal(sameTenantMcp.auth?.userId, "user-b");
const otherTenantMcp = await admitMcp("eyJ-user-a");
assert.equal(
	otherTenantMcp.error?.status,
	401,
	"MCP refuses a cross-tenant JWT",
);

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
	["eyJ-user-a", "a user token for another organization"],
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

const untenanted = await admit("eyJ-user-b", {
	...tediB,
	organizationDescopeTenantId: null,
});
assert.equal(untenanted.ok, false, "a tedi without a tenant fails closed");

const same = await admit("eyJ-user-b");
assert.equal(same.ok, true, "a same-organization user token connects");
if (same.ok) {
	assert.equal(same.actingUserId, "user-b");
	assert.equal(same.orgId, "tenant-b");
}

const { handleVoiceProviderHealth } = await import("./voice-routes");
function voiceHealth(
	run: (
		model: string,
		input: Record<string, unknown>,
		options: Record<string, unknown>,
	) => Promise<unknown>,
	config: { AI_GATEWAY_LLM_ID?: string } = {},
) {
	return handleVoiceProviderHealth(
		new Request("https://tedi-b.example/voice/provider-health", {
			headers: { Authorization: "Bearer eyJ-user-b" },
		}),
		{ ...env, ...config, AI: { run } } as unknown as Cloudflare.Env,
		tediB,
	);
}

const providerStall = new Promise<never>(() => {});
nodeMock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
try {
	const config = { AI_GATEWAY_LLM_ID: "test-gateway" };
	const stalledInference = voiceHealth(() => providerStall, config);
	const stalledBody = voiceHealth(async (_model, _input, options) => {
		if (options.websocket) {
			return { webSocket: { accept() {}, close() {} } };
		}
		if (!options.gateway) return new Response("audio");
		assert.deepEqual(options.gateway, { id: "test-gateway" });
		await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
		return { arrayBuffer: () => providerStall };
	}, config);
	// Fail promptly if the response is still pending after the fake deadline.
	const fallback = () =>
		new Promise<never>((_, reject) => {
			setImmediate(() => reject(new Error("Voice health missed its deadline")));
		});
	await new Promise<void>((resolve) => setImmediate(resolve));
	nodeMock.timers.tick(6_000);
	await new Promise<void>((resolve) => setImmediate(resolve));
	nodeMock.timers.tick(4_000);

	const inference = await (
		await Promise.race([stalledInference, fallback()])
	).json();
	const timeout = { ok: false, error: "timeout", ms: 10_000 };
	assert.partialDeepStrictEqual(inference, {
		status: "degraded",
		stt: { flux: timeout },
		tts: { raw: timeout, gateway: timeout },
	});

	const body = await (await Promise.race([stalledBody, fallback()])).json();
	assert.partialDeepStrictEqual(body, {
		status: "degraded",
		stt: { flux: { ok: true } },
		tts: { raw: { ok: true }, gateway: timeout },
	});
} finally {
	nodeMock.timers.reset();
}

let rawCalls = 0;
const missingGateway = await (
	await voiceHealth(async (_model, _input, options) => {
		if (options.websocket) {
			return { webSocket: { accept() {}, close() {} } };
		}
		assert.deepEqual(options, { returnRawResponse: true });
		rawCalls++;
		return new Response("audio");
	})
).json();
assert.partialDeepStrictEqual(missingGateway, {
	status: "degraded",
	tts: {
		raw: { ok: true },
		gateway: { ok: false, error: "AI_GATEWAY_LLM_ID not configured" },
	},
});
assert.equal(rawCalls, 1);
