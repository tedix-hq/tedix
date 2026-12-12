/**
 * Run directly: `bun run src/platform-client-factory.test.ts`.
 */
import assert from "node:assert/strict";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import {
	TEDI_RUNTIME_API_SCOPES,
	TEDI_RUNTIME_API_SCOPES_CLAIM,
} from "@tedix/auth/tedi-identity";
import { WEB_SEARCH_EXECUTE_SCOPE } from "@tedix/api-contract/schemas/web-search";
import { WORK_RUN_STEER_SCOPE } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { HttpPlatformClient } from "./brain/platform-client";
import {
	findMissingRuntimeApiScopes,
	isMissingDescopeAccessKeySecretError,
	loadTediSecrets,
	makePlatformClient,
	MissingTediSecretError,
	resolveBrainBridgePlatformClient,
	TEDI_RUNTIME_SERVICE_BINDING_SCOPES,
	tediRuntimeServiceBindingHeaders,
} from "./platform-client-factory";

await assert.rejects(
	() =>
		makePlatformClient(
			{ API_URL: "https://api.example.test" } as Cloudflare.Env,
			"tedi-example",
			"org-example",
		),
	/API_SERVICE missing from Worker env/,
	"missing service binding fails before secret lookup or public transport",
);

{
	let bindingCalls = 0;
	const binding = {
		async fetch(_input: RequestInfo | URL, init?: RequestInit) {
			assert.equal(this, binding, "service binding retains its receiver");
			bindingCalls++;
			const headers = new Headers(init?.headers);
			assert.equal(headers.get("X-Service-Binding"), "true");
			assert.equal(headers.get("X-Tedix-Tedi-Id"), "tedi-example");
			assert.equal(headers.get("X-Tedix-Org-Id"), "org-example");
			assert.equal(
				headers.get("X-Tedix-Tedi-Scopes"),
				TEDI_RUNTIME_SERVICE_BINDING_SCOPES.join(" "),
			);
			return Response.json({ json: { entries: [] } });
		},
	};
	const client = await makePlatformClient(
		{
			API_URL: "https://api.example.test",
			API_SERVICE: binding,
		} as unknown as Cloudflare.Env,
		"tedi-example",
		"org-example",
	);
	assert.equal(bindingCalls, 0, "construction does not dispatch");
	await client.getTurnMemory([]);
	assert.equal(
		bindingCalls,
		1,
		"runtime requests use the service binding without secrets",
	);
}

assert.deepEqual(
	tediRuntimeServiceBindingHeaders("tedi-acme", "apps:read", "org-acme"),
	{
		"X-Service-Binding": "true",
		"X-Tedix-Org-Id": "org-acme",
		"X-Tedix-Tedi-Id": "tedi-acme",
		"X-Tedix-Tedi-Scopes": "apps:read",
	},
	"model-policy reads delegate only apps:read and preserve Tedi identity",
);
assert.deepEqual(
	tediRuntimeServiceBindingHeaders("tedi-acme", "apps:write", "org-acme"),
	{
		"X-Service-Binding": "true",
		"X-Tedix-Org-Id": "org-acme",
		"X-Tedix-Tedi-Id": "tedi-acme",
		"X-Tedix-Tedi-Scopes": "apps:write",
	},
	"config projection delegates only apps:write and preserves Tedi identity",
);
assert.equal(
	TEDI_RUNTIME_SERVICE_BINDING_SCOPES.includes("mcp:memory.read"),
	true,
	"brain digest may read the calling Tedi's rationale chain",
);
assert.equal(
	new Set<string>(TEDI_RUNTIME_SERVICE_BINDING_SCOPES).has("*") ||
		new Set<string>(TEDI_RUNTIME_SERVICE_BINDING_SCOPES).has("platform:admin"),
	false,
	"runtime service binding never receives wildcard or platform authority",
);
assert.equal(
	TEDI_RUNTIME_SERVICE_BINDING_SCOPES.includes(WEB_SEARCH_EXECUTE_SCOPE),
	true,
	"the native web_search tool may call webSearch.search for the calling tedi",
);
assert.equal(
	new Set<string>(TEDI_RUNTIME_SERVICE_BINDING_SCOPES).has(
		"connections.execute",
	),
	false,
	"web search never rides on connected-provider authority",
);
assert.deepEqual(
	TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter((scope) => /work/.test(scope)),
	["work:accept", WORK_RUN_STEER_SCOPE],
	"the agent-run tools may accept their own task and read and steer its run, and hold no other Work scope",
);
assert.equal(
	TEDI_RUNTIME_API_SCOPES.some((scope) => /work/.test(scope)),
	false,
	"direct tedi JWTs gain no Work scope; only the service binding runs the agent-run tools",
);
assert.equal(
	new Set<string>(TEDI_RUNTIME_API_SCOPES).has(WEB_SEARCH_EXECUTE_SCOPE),
	false,
	"direct tedi JWTs keep the narrower claim; only the service binding searches",
);

assert.deepEqual(
	findMissingRuntimeApiScopes({
		[TEDI_RUNTIME_API_SCOPES_CLAIM]: [
			"tedis:read",
			"tedis:write",
			"billing:read",
			"mcp:messaging.read",
			"mcp:messaging.write",
		],
		scope: "ignored:reserved",
		scopes: ["also:ignored"],
	}),
	[],
	"Tedix-owned runtime scope claim satisfies the isolate access-key guard",
);

assert.deepEqual(
	findMissingRuntimeApiScopes({
		tediId: "tedi-1",
		entityType: "tedi",
		descopeUserId: "user-1",
	}),
	[
		"tedis:read",
		"tedis:write",
		"billing:read",
		"mcp:messaging.read",
		"mcp:messaging.write",
	],
	"identity-only access-key JWTs must be rotated",
);

function singleRowD1(
	query: (sql: string) => Promise<Record<string, unknown> | null>,
) {
	return {
		prepare: (sql: string) => ({
			bind: () => {
				const first = () => query(sql);
				return {
					first,
					all: async () => {
						const row = await first();
						return { results: row ? [row] : [], success: true, meta: {} };
					},
				};
			},
		}),
	};
}

const missingSecretEnv = {
	DB: singleRowD1(async () => null),
} as unknown as Cloudflare.Env;

await assert.rejects(
	() => loadTediSecrets(missingSecretEnv, "tedi-missing-secret"),
	(err) =>
		isMissingDescopeAccessKeySecretError(err) &&
		err.tediId === "tedi-missing-secret",
	"missing DESCOPE_ACCESS_KEY rows surface as a typed expected condition",
);

{
	const warnings: unknown[][] = [];
	const missingSecretWarns = new Set<string>();
	const makeClient = async () => {
		throw new MissingTediSecretError(
			"tedi-missing-secret",
			"DESCOPE_ACCESS_KEY",
		);
	};

	assert.equal(
		await resolveBrainBridgePlatformClient({
			env: {} as Cloudflare.Env,
			tediId: "tedi-missing-secret",
			orgId: "org-1",
			makeClient,
			warn: (...args) => warnings.push(args),
			missingSecretWarns,
		}),
		null,
		"missing DESCOPE_ACCESS_KEY yields a null platform client",
	);
	assert.equal(
		await resolveBrainBridgePlatformClient({
			env: {} as Cloudflare.Env,
			tediId: "tedi-missing-secret",
			orgId: "org-1",
			makeClient,
			warn: (...args) => warnings.push(args),
			missingSecretWarns,
		}),
		null,
		"repeated missing DESCOPE_ACCESS_KEY still yields a null platform client",
	);
	assert.equal(warnings.length, 1, "missing-secret warning is throttled");
	assert.equal(
		warnings[0]?.length,
		1,
		"missing-secret warning logs a single quiet line without an Error object",
	);
	assert.match(
		String(warnings[0]?.[0]),
		/DESCOPE_ACCESS_KEY secret is not configured/,
	);
}

{
	const fakeClient = {} as HttpPlatformClient;
	const calls: Array<{ tediId: string; orgId: string }> = [];
	const warnings: unknown[][] = [];

	const client = await resolveBrainBridgePlatformClient({
		env: {} as Cloudflare.Env,
		tediId: "tedi-present-secret",
		orgId: "org-1",
		makeClient: async (_env, tediId, orgId) => {
			calls.push({ tediId, orgId });
			return fakeClient;
		},
		warn: (...args) => warnings.push(args),
	});

	assert.equal(
		client,
		fakeClient,
		"present-secret path returns the platform client",
	);
	assert.deepEqual(
		calls,
		[{ tediId: "tedi-present-secret", orgId: "org-1" }],
		"present-secret path still calls the platform-client factory",
	);
	assert.deepEqual(warnings, [], "present-secret path stays quiet");
}

{
	// A service binding authenticates the transport, not the procedure:
	// `tedis/rotateAccessKey` sits behind `apps:write`, delegated only by
	// `X-Tedix-Tedi-Scopes`. Hand-rolled headers here 403 every rotation and
	// leave a scope-stale tedi replaying its old key.
	const masterKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
	const encrypted = await encryptTediSecret(
		masterKey,
		"tedi-stale",
		"stale-key",
	);
	const rotations: Request[] = [];
	const staleEnv = {
		SECRETS_MASTER_KEY: masterKey,
		DB: singleRowD1(async (sql) =>
			/FROM\s+"?tedis"?/i.test(sql)
				? { id: "tedi-stale", orgId: "org-acme" }
				: { encrypted_value: encrypted },
		),
		// No Descope project: the key cannot be proven scoped, so it rotates.
		API_SERVICE: {
			fetch: async (request: Request) => {
				rotations.push(request);
				return Response.json({ ok: true });
			},
		},
	} as unknown as Cloudflare.Env;
	const originalWarn = console.warn;
	const originalLog = console.log;
	console.warn = () => {};
	console.log = () => {};
	try {
		await loadTediSecrets(staleEnv, "tedi-stale");
	} finally {
		console.warn = originalWarn;
		console.log = originalLog;
	}
	assert.equal(rotations.length, 1);
	assert.match(new URL(rotations[0]!.url).pathname, /tedis\/rotateAccessKey/);
	for (const [name, value] of Object.entries(
		tediRuntimeServiceBindingHeaders("tedi-stale", "apps:write", "org-acme"),
	))
		assert.equal(
			rotations[0]!.headers.get(name),
			value,
			`access-key rotation must send ${name}: ${value}`,
		);
	await loadTediSecrets(staleEnv, "tedi-stale");
	assert.equal(
		rotations.length,
		2,
		"an unchanged rotated key is not cached as validated",
	);
}

{
	const epoch = Date.parse("2026-06-16T10:00:00Z");
	const deadline = epoch + 60 * 24 * 60 * 60 * 1000;
	const hardExpiry = epoch + 90 * 24 * 60 * 60 * 1000;
	const originalFetch = globalThis.fetch;
	const originalNow = Date.now;
	const originalWarn = console.warn;
	const originalLog = console.log;
	try {
		console.warn = () => {};
		console.log = () => {};
		for (const [label, at, rotateAt, fails] of [
			["cadence", deadline - 1, deadline / 1000, false],
			["hard-expiry", hardExpiry, deadline / 1000, false],
			["legacy", epoch, undefined, false],
			["retry", deadline, deadline / 1000, true],
		] as const) {
			let clock = at;
			Date.now = () => clock;
			const tediId = `tedi-rotation-${label}`;
			const masterKey = btoa(
				String.fromCharCode(...new Uint8Array(32).fill(7)),
			);
			const oldEncrypted = await encryptTediSecret(
				masterKey,
				tediId,
				"old-key",
			);
			const newEncrypted = await encryptTediSecret(
				masterKey,
				tediId,
				"new-key",
			);
			let stored = oldEncrypted;
			let rotations = 0;
			globalThis.fetch = (async (_input, init) => {
				const fresh = new Headers(init?.headers)
					.get("Authorization")
					?.endsWith(":new-key");
				const payload = {
					exp: Math.floor(clock / 1000) + 900,
					[TEDI_RUNTIME_API_SCOPES_CLAIM]: [...TEDI_RUNTIME_API_SCOPES],
					tedixAccessKeyRotateAt: fresh
						? at / 1000 + 60 * 24 * 60 * 60
						: rotateAt,
				};
				return Response.json({
					sessionJwt: `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test`,
				});
			}) as typeof fetch;
			const env = {
				DESCOPE_PROJECT_ID: "project-test",
				SECRETS_MASTER_KEY: masterKey,
				DB: singleRowD1(async (sql) =>
					/FROM\s+"?tedis"?/i.test(sql)
						? { id: tediId, orgId: "org-acme" }
						: { encrypted_value: stored },
				),
				API_SERVICE: {
					fetch: async () => {
						rotations++;
						if (fails)
							return Response.json({ message: "unavailable" }, { status: 503 });
						stored = newEncrypted;
						return Response.json({ json: { ok: true } });
					},
				},
			} as unknown as Cloudflare.Env;
			const first = await loadTediSecrets(env, tediId);
			if (label === "cadence") {
				assert.equal(
					rotations,
					0,
					"retain valid key one millisecond before cadence",
				);
				clock = deadline;
				assert.equal(
					(await loadTediSecrets(env, tediId)).descopeAccessKey,
					"new-key",
				);
				assert.equal(
					rotations,
					1,
					"cache must expire exactly at rotation deadline",
				);
			} else {
				assert.equal(rotations, 1, label);
				assert.equal(
					first.descopeAccessKey,
					fails ? "old-key" : "new-key",
					label,
				);
			}
			await loadTediSecrets(env, tediId);
			assert.equal(
				rotations,
				fails ? 2 : 1,
				"successful replacement is cached; failed rotation is retried",
			);
		}
	} finally {
		globalThis.fetch = originalFetch;
		Date.now = originalNow;
		console.warn = originalWarn;
		console.log = originalLog;
	}
}

{
	// The exchange probe must never revoke a valid key on transient failure:
	// 429/5xx, timeouts and network errors say nothing about key validity.
	// Only a definitive credential rejection or a scope-short JWT rotates.
	const masterKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
	const originalFetch = globalThis.fetch;
	const originalWarn = console.warn;
	const originalLog = console.log;
	const warnings: unknown[][] = [];
	console.warn = (...args) => warnings.push(args);
	console.log = () => {};

	const envFor = async (tediId: string, rotations: Request[]) => {
		const encrypted = await encryptTediSecret(masterKey, tediId, "ak-live");
		return {
			SECRETS_MASTER_KEY: masterKey,
			DESCOPE_PROJECT_ID: "P-test",
			DB: singleRowD1(async (sql) =>
				/FROM\s+"?tedis"?/i.test(sql)
					? { id: tediId, orgId: "org-acme" }
					: { encrypted_value: encrypted },
			),
			API_SERVICE: {
				fetch: async (request: Request) => {
					rotations.push(request);
					return Response.json({ ok: true });
				},
			},
		} as unknown as Cloudflare.Env;
	};

	try {
		{
			const rotations: Request[] = [];
			globalThis.fetch = async () =>
				new Response("unavailable", { status: 503 });
			const secrets = await loadTediSecrets(
				await envFor("tedi-probe-503", rotations),
				"tedi-probe-503",
			);
			assert.equal(secrets.descopeAccessKey, "ak-live");
			assert.equal(
				rotations.length,
				0,
				"a Descope 503 must not rotate a valid access key",
			);
		}
		{
			const rotations: Request[] = [];
			globalThis.fetch = async () =>
				new Response("rate limited", { status: 429 });
			await loadTediSecrets(
				await envFor("tedi-probe-429", rotations),
				"tedi-probe-429",
			);
			assert.equal(
				rotations.length,
				0,
				"a Descope 429 must not rotate a valid access key",
			);
		}
		{
			const rotations: Request[] = [];
			globalThis.fetch = async () => {
				throw new TypeError("fetch failed");
			};
			await loadTediSecrets(
				await envFor("tedi-probe-network", rotations),
				"tedi-probe-network",
			);
			assert.equal(
				rotations.length,
				0,
				"a network failure must not rotate a valid access key",
			);
		}
		assert.equal(
			warnings.filter((args) =>
				String(args[0]).includes("keeping the current key"),
			).length,
			3,
			"each transient probe failure logs that the key was kept",
		);
		{
			const rotations: Request[] = [];
			globalThis.fetch = async () =>
				new Response("unauthorized", { status: 401 });
			await loadTediSecrets(
				await envFor("tedi-probe-401", rotations),
				"tedi-probe-401",
			);
			assert.equal(
				rotations.length,
				1,
				"a definitive credential rejection still rotates the key",
			);
			assert.match(
				new URL(rotations[0]!.url).pathname,
				/tedis\/rotateAccessKey/,
			);
		}
		{
			const rotations: Request[] = [];
			const payload = btoa(
				JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 }),
			)
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/g, "");
			globalThis.fetch = async () =>
				Response.json({
					sessionJwt: `eyJhbGciOiJub25lIn0.${payload}.sig`,
				});
			await loadTediSecrets(
				await envFor("tedi-probe-scopes", rotations),
				"tedi-probe-scopes",
			);
			assert.equal(
				rotations.length,
				1,
				"a scope-short exchange JWT still rotates the key",
			);
		}
	} finally {
		globalThis.fetch = originalFetch;
		console.warn = originalWarn;
		console.log = originalLog;
	}
}
