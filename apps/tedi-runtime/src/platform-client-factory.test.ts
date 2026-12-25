import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { WEB_SEARCH_EXECUTE_SCOPE } from "@tedix/api-contract/schemas/web-search";
import { WORK_RUN_STEER_SCOPE } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	TEDI_RUNTIME_API_SCOPES,
	TEDI_RUNTIME_API_SCOPES_CLAIM,
} from "@tedix/auth/tedi-identity";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import {
	loadTediSecrets,
	makePlatformClient,
	resolveBrainBridgePlatformClient,
} from "./platform-client-factory";

const apiUrl = "https://api.example.test";

await assert.rejects(
	() =>
		makePlatformClient(
			{ API_URL: apiUrl } as Cloudflare.Env,
			"tedi-example",
			"org-example",
		),
	/API_SERVICE missing from Worker env/,
	"missing service binding fails before secret lookup or public transport",
);

{
	let bindingCalls = 0;
	const binding = {
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			bindingCalls++;
			assert.equal(this, binding, "service binding retains its receiver");
			assert.equal(new URL(String(input)).origin, apiUrl);
			const headers = new Headers(init?.headers);
			assert.equal(headers.get("X-Service-Binding"), "true");
			assert.equal(headers.get("X-Tedix-Tedi-Id"), "tedi-example");
			assert.equal(headers.get("X-Tedix-Org-Id"), "org-example");
			assert.equal(headers.has("Authorization"), false);

			const scopes = new Set(headers.get("X-Tedix-Tedi-Scopes")?.split(" "));
			for (const scope of [
				...TEDI_RUNTIME_API_SCOPES,
				"mcp:memory.read",
				WEB_SEARCH_EXECUTE_SCOPE,
			]) {
				assert.ok(scopes.has(scope), `binding needs ${scope}`);
			}
			for (const scope of ["*", "platform:admin", "connections.execute"]) {
				assert.ok(!scopes.has(scope), `binding must not grant ${scope}`);
			}
			assert.deepEqual(
				new Set([...scopes].filter((scope) => scope.includes("work"))),
				new Set(["work:accept", WORK_RUN_STEER_SCOPE]),
			);
			return Response.json({ json: { entries: [] } });
		},
	};
	const client = await makePlatformClient(
		{ API_URL: apiUrl, API_SERVICE: binding } as unknown as Cloudflare.Env,
		"tedi-example",
		"org-example",
	);
	await client.getTurnMemory([]);
	assert.equal(
		bindingCalls,
		1,
		"runtime requests use the binding without secrets",
	);
}

assert.ok(
	!TEDI_RUNTIME_API_SCOPES.some(
		(scope: string) =>
			scope.includes("work") || scope === WEB_SEARCH_EXECUTE_SCOPE,
	),
	"direct JWTs must not gain binding-only Work or web search authority",
);

function singleRowD1(query: (sql: string) => Record<string, unknown> | null) {
	return {
		prepare: (sql: string) => ({
			bind: () => ({
				first: async () => query(sql),
				all: async () => {
					const row = query(sql);
					return { results: row ? [row] : [], success: true, meta: {} };
				},
			}),
		}),
	};
}

{
	const warnings: unknown[] = [];
	const missingSecretWarns = new Set<string>();
	const resolveClient = () =>
		resolveBrainBridgePlatformClient({
			env: { DB: singleRowD1(() => null) } as unknown as Cloudflare.Env,
			tediId: "tedi-missing-secret",
			orgId: "org-1",
			makeClient: async (env, tediId) => {
				await loadTediSecrets(env, tediId);
				throw new Error("Expected the secret lookup to fail");
			},
			warn: (message) => warnings.push(message),
			missingSecretWarns,
		});
	assert.equal(await resolveClient(), null);
	await resolveClient();
	assert.equal(warnings.length, 1, "missing-secret warning is throttled");
	assert.match(
		String(warnings[0]),
		/DESCOPE_ACCESS_KEY secret is not configured/,
	);
}

const masterKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

async function keyStore(tediId: string, projectId?: string) {
	let encrypted = await encryptTediSecret(masterKey, tediId, "old-key");
	const rotations: Request[] = [];
	const env = {
		DESCOPE_PROJECT_ID: projectId,
		SECRETS_MASTER_KEY: masterKey,
		DB: singleRowD1((sql) =>
			/FROM\s+"?tedis"?/i.test(sql)
				? { id: tediId, orgId: "org-acme" }
				: { encrypted_value: encrypted },
		),
		API_SERVICE: {
			fetch: async (request: Request) => {
				rotations.push(request);
				return onRotate();
			},
		},
	} as unknown as Cloudflare.Env;
	const success = () => Response.json({ json: { ok: true } });
	let onRotate: () => Response | Promise<Response> = success;
	return {
		rotations,
		async readKey() {
			return (await loadTediSecrets(env, tediId)).descopeAccessKey;
		},
		replaceOnRotation() {
			onRotate = async () => {
				encrypted = await encryptTediSecret(masterKey, tediId, "new-key");
				return success();
			};
		},
		failRotation() {
			onRotate = () => new Response("unavailable", { status: 503 });
		},
	};
}

function exchangeResponse(claims: Record<string, unknown> = {}) {
	const payload = { exp: Math.floor(Date.now() / 1000) + 900, ...claims };
	return Response.json({
		sessionJwt: `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test`,
	});
}

{
	const originalFetch = globalThis.fetch;
	const originalNow = Date.now;
	const { warn, log, error } = console;
	try {
		console.warn = console.log = console.error = () => {};

		const noProject = await keyStore("tedi-missing-project");
		assert.equal(await noProject.readKey(), "old-key");
		assert.equal(
			noProject.rotations.length,
			0,
			"missing project must not rotate the key",
		);

		const deadline = Date.parse("2026-08-15T10:00:00Z");
		let clock = deadline - 1;
		const exchanges: { url: string; authorization: string | null }[] = [];
		const oldAuthorization = "Bearer project-test:old-key";
		const newAuthorization = "Bearer project-test:new-key";
		Date.now = () => clock;
		globalThis.fetch = async (input, init) => {
			const authorization = new Headers(init?.headers).get("Authorization");
			exchanges.push({ url: String(input), authorization });
			return exchangeResponse({
				[TEDI_RUNTIME_API_SCOPES_CLAIM]: TEDI_RUNTIME_API_SCOPES,
				tedixAccessKeyRotateAt:
					deadline / 1000 + (authorization === newAuthorization ? 3600 : 0),
			});
		};
		const cadence = await keyStore("tedi-cadence", "project-test");
		cadence.replaceOnRotation();
		assert.equal(await cadence.readKey(), "old-key");
		assert.equal(
			cadence.rotations.length,
			0,
			"one millisecond before the deadline",
		);
		clock = deadline;
		assert.equal(
			await cadence.readKey(),
			"new-key",
			"rotate at the cache deadline",
		);
		await cadence.readKey();
		const exchangeUrl = "https://auth.tedix.dev/v1/auth/accesskey/exchange";
		assert.deepEqual(
			exchanges,
			[
				{ url: exchangeUrl, authorization: oldAuthorization },
				{ url: exchangeUrl, authorization: oldAuthorization },
				{ url: exchangeUrl, authorization: newAuthorization },
			],
			"the replacement key is validated once, then cached",
		);
		assert.equal(cadence.rotations.length, 1);
		const [rotation] = cadence.rotations;
		assert.ok(rotation);
		assert.equal(new URL(rotation.url).pathname, "/rpc/tedis/rotateAccessKey");
		assert.equal(rotation.headers.get("X-Service-Binding"), "true");
		assert.equal(rotation.headers.get("X-Tedix-Tedi-Id"), "tedi-cadence");
		assert.equal(rotation.headers.get("X-Tedix-Org-Id"), "org-acme");
		assert.equal(rotation.headers.get("X-Tedix-Tedi-Scopes"), "apps:write");

		globalThis.fetch = async () =>
			exchangeResponse({
				[TEDI_RUNTIME_API_SCOPES_CLAIM]: TEDI_RUNTIME_API_SCOPES,
			});
		const legacy = await keyStore("tedi-legacy-key", "project-test");
		legacy.failRotation();
		assert.equal(
			await legacy.readKey(),
			"old-key",
			"keep the key when rotation fails",
		);
		await legacy.readKey();
		assert.equal(
			legacy.rotations.length,
			2,
			"retry rotation for a legacy key without a deadline",
		);

		for (const [label, probe] of [
			["503", async () => new Response("unavailable", { status: 503 })],
			["429", async () => new Response("rate limited", { status: 429 })],
			[
				"network failure",
				async () => {
					throw new TypeError("fetch failed");
				},
			],
		] as const) {
			globalThis.fetch = probe;
			const store = await keyStore(`tedi-transient-${label}`, "project-test");
			assert.equal(await store.readKey(), "old-key", label);
			assert.equal(
				store.rotations.length,
				0,
				`${label} must not rotate the key`,
			);
		}

		globalThis.fetch = async () =>
			new Response("unauthorized", { status: 401 });
		const rejected = await keyStore("tedi-rejected-key", "project-test");
		await rejected.readKey();
		assert.equal(
			rejected.rotations.length,
			1,
			"credential rejection triggers rotation",
		);
		await rejected.readKey();
		assert.equal(
			rejected.rotations.length,
			2,
			"an unchanged key is not cached as validated",
		);

		globalThis.fetch = async () =>
			exchangeResponse({
				scopes: TEDI_RUNTIME_API_SCOPES,
				tedixAccessKeyRotateAt: deadline / 1000 + 3600,
			});
		const wrongClaim = await keyStore("tedi-wrong-scope-claim", "project-test");
		await wrongClaim.readKey();
		assert.equal(
			wrongClaim.rotations.length,
			1,
			"only the Tedix-owned claim grants runtime scopes",
		);
	} finally {
		globalThis.fetch = originalFetch;
		Date.now = originalNow;
		Object.assign(console, { warn, log, error });
	}
}
