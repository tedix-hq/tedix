import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { RuntimeConfigCache } from "./runtime-config-cache";
import { AGENT_PROMPT_VERSION } from "./runtime-tool-guidance";
import { resolveWorkspaceFiles } from "@tedix/context-core/tedi-workspace";

// Native platform boundaries are mocked only for this source-level config test.
// The production config cache and DO methods below remain the actual modules.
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
mock.module("cloudflare:email", () => ({ EmailMessage: class {} }));
mock.module("cloudflare:workflows", () => ({
	NonRetryableError: class extends Error {},
}));
const workspaceFiles = new Map<string, string>();
let rejectFileWrite = false;
let repoReads = 0;
const artifactsGit = await import("./artifacts-git");
mock.module("./artifacts-git", () => ({
	...artifactsGit,
	async commitDailyLogs(input: { files: { path: string; content: string }[] }) {
		if (rejectFileWrite) throw new Error("push rejected");
		for (const file of input.files) workspaceFiles.set(file.path, file.content);
		return { commitOid: "test-commit" };
	},
}));
const artifactsGitRead = await import("./artifacts-git-read");
mock.module("./artifacts-git-read", () => ({
	...artifactsGitRead,
	async readFilesFromExistingRepoWithStatus(
		_artifacts: unknown,
		_account: string,
		_namespace: string,
		_tediId: string,
		paths: string[],
	) {
		repoReads += 1;
		return {
			repoFound: true,
			cloneOk: true,
			files: paths.map((path) => ({
				path,
				content: workspaceFiles.get(path) ?? null,
				fileFound: workspaceFiles.has(path),
			})),
		};
	},
}));
const { memoryStorage, tediDo } = await import("../test/tedi-do");
const { EDGE_TEDI, edgeFetch, tediRequest } = await import("../test/tedi-edge");
const invalidatePath = "/api/admin/invalidate-config";
const refreshPath = "/__internal/config/refresh";
const identity = {
	tediId: EDGE_TEDI.id,
	orgId: EDGE_TEDI.organizationId,
	slug: EDGE_TEDI.slug,
};
const warmIdentity = {
	...identity,
	identityLoaded: true,
	systemPromptVersion: AGENT_PROMPT_VERSION,
	identityDiagnostics: { missingFiles: [] },
	telegramChannel: null,
	toolPolicy: { allow: ["old"] },
	budgets: {},
	governanceLoadedAt: Date.now(),
};
const modelPolicy = (chatModelRef: string) => ({
	chatModelRef,
	cronModelRef: null,
	observerModelRef: null,
});
const policyRow = (limit: number) => ({
	definition: JSON.stringify({ workItemConcurrency: limit }),
	runtimeOverrides: null,
});
const db = {} as Parameters<RuntimeConfigCache["getMaxConcurrentWorkItems"]>[0];

// A lowered limit must fence admission even when the old read is already in flight.
for (const stale of ["value", "missing", "failure"] as const) {
	const oldRead = Promise.withResolvers<ReturnType<typeof policyRow> | null>();
	let first = true;
	const cache = new RuntimeConfigCache(async () => {
		if (first) {
			first = false;
			return oldRead.promise;
		}
		return policyRow(1);
	});
	const readLimit = () => cache.getMaxConcurrentWorkItems(db, identity.tediId);
	const admissionLimit = readLimit();
	cache.invalidate();
	if (stale === "failure") oldRead.reject(new Error("old read failed"));
	else oldRead.resolve(stale === "missing" ? null : policyRow(8));
	assert.equal(
		await admissionLimit,
		1,
		`an old ${stale} must not loosen the admission limit`,
	);
	assert.equal(
		await readLimit(),
		1,
		`an old ${stale} must not refill the cache`,
	);
}

// Refresh clears warm configuration without interrupting an active turn.
{
	const abort = new AbortController();
	const mcpRuntime = { bound: true };
	let limit = 3;
	const cache = new RuntimeConfigCache(async () => policyRow(limit));
	cache.modelPolicy = modelPolicy("old");
	const agent = tediDo({
		state: { ...warmIdentity },
		runtimeConfigCache: cache,
		activeTurnAborts: new Map([["run-1", abort]]),
		mcpRuntime,
		setState(next: unknown) {
			this.state = next;
		},
		maybeReconcileCrons() {},
		async loadTediGovernance() {
			return { toolPolicy: { allow: ["fresh"] }, budgets: {} };
		},
	});
	const readLimit = () => cache.getMaxConcurrentWorkItems(db, identity.tediId);
	assert.equal(await readLimit(), 3);
	limit = 7;
	assert.equal(await readLimit(), 3);
	const response = await agent.onRequest(
		tediRequest(refreshPath, { method: "POST", serviceBinding: true }),
	);
	assert.equal(response.status, 200);
	assert.equal(await readLimit(), 7);
	assert.equal(cache.modelPolicy, undefined);
	assert.equal(abort.signal.aborted, false, "an in-flight turn keeps running");
	assert.equal(agent.mcpRuntime, mcpRuntime, "the bound MCP runtime is kept");
	await agent.ensureIdentity();
	assert.deepEqual(agent.state.toolPolicy, { allow: ["fresh"] });
}

for (const [path, method, serviceBinding, status] of [
	[invalidatePath, "POST", false, 403],
	[invalidatePath, "GET", true, 405],
	[refreshPath, "POST", true, 404],
] as const) {
	const denied = await edgeFetch(tediRequest(path, { method, serviceBinding }));
	assert.equal(denied.response.status, status, `${method} ${path}`);
	assert.equal(denied.forwarded.length, 0);
}

// Cold identity and warm governance use separate reload paths.
for (const start of ["cold", "warm"] as const) {
	const cache = new RuntimeConfigCache(async () => null);
	let first = true;
	const agent = tediDo({
		runtimeConfigCache: cache,
		state: start === "warm" ? { ...warmIdentity, governanceLoadedAt: 0 } : {},
		setState(next: unknown) {
			this.state = next;
		},
		maybeReconcileCrons() {},
		async loadTelegramChannel() {
			assert.equal(start, "cold", "warm reload must reuse identity");
			return null;
		},
		async loadTediGovernance() {
			if (first) {
				first = false;
				cache.invalidate();
				return { toolPolicy: { allow: ["stale"] }, budgets: {} };
			}
			return { toolPolicy: { allow: ["fresh"] }, budgets: {} };
		},
	});
	await agent.ensureIdentity(start === "warm" ? undefined : identity);
	if (start === "cold") assert.equal(agent.state.identityLoaded, true);
	assert.deepEqual(agent.state.toolPolicy, { allow: ["fresh"] }, start);
}

// First contact without a slug (a workspace guest turn) must not name the tedi
// after its storage id.
{
	const agent = tediDo({
		name: identity.tediId,
		runtimeConfigCache: new RuntimeConfigCache(async () => null),
		state: {},
		setState(next: unknown) {
			this.state = next;
		},
		maybeReconcileCrons() {},
		resolveIdentityFromD1: async () => identity,
		loadTelegramChannel: async () => null,
		loadTediGovernance: async () => ({ toolPolicy: {}, budgets: {} }),
	});
	await agent.ensureIdentity({
		tediId: identity.tediId,
		orgId: identity.orgId,
	});
	assert.equal(agent.state.slug, identity.slug);
}

// The files a new tedi's first load writes are not missing for its next load.
// The next load often runs in the start-up gate, which fails after 30 s.
{
	let configReads = 0;
	const agent = tediDo({
		env: {
			CF_ACCOUNT_ID: "account",
			ARTIFACTS: {},
			API_SERVICE: {
				async fetch() {
					configReads += 1;
					const { workspaceFiles } = resolveWorkspaceFiles({
						name: "Shopper",
						slug: identity.slug,
					});
					return Response.json({ json: { workspaceFiles } });
				},
			},
		},
		runtimeConfigCache: new RuntimeConfigCache(async () => null),
		state: {},
		setState(next: unknown) {
			this.state = next;
		},
		maybeReconcileCrons() {},
		loadTelegramChannel: async () => null,
		loadTediGovernance: async () => ({ toolPolicy: {}, budgets: {} }),
	});
	// Start-up takes the database facts and leaves the files to a later caller.
	const reposBeforeStart = repoReads;
	await agent.ensureIdentity(identity, true);
	assert.equal(
		repoReads + configReads,
		reposBeforeStart,
		"start-up loads nothing",
	);
	assert.deepEqual(agent.state.toolPolicy, {}, "start-up loads governance");
	assert.ok(!agent.state.identityLoaded);
	// Callers that arrive together share one load.
	await Promise.all([
		agent.ensureIdentity(identity),
		agent.ensureIdentity(identity),
	]);
	assert.equal(configReads, 1);
	assert.ok(workspaceFiles.has("SOUL.md"), "the first load writes the files");
	const repoReadsBefore = repoReads;
	await agent.ensureIdentity();
	assert.equal(repoReads, repoReadsBefore, "the next load stays local");
	workspaceFiles.clear();
}

// A saved owner is never replaced by the identity in a request.
for (const other of [
	{ ...identity, tediId: "22222222-2222-4222-8222-222222222222" },
	{ ...identity, orgId: "33333333-3333-4333-8333-333333333333" },
]) {
	const saved = { ...warmIdentity };
	const agent = tediDo({
		runtimeConfigCache: new RuntimeConfigCache(async () => null),
		state: saved,
		setState() {
			assert.fail("a refused request must not change saved state");
		},
	});
	await assert.rejects(
		agent.ensureIdentity({ ...other, authSubject: "someone" }),
		{ name: "StoredOwnerMismatchError" },
	);
	const refused = await agent.fetch(
		new Request("https://t.test/get-messages", {
			headers: { "X-Tedi-Id": other.tediId, "X-Tedi-Org-Id": other.orgId },
		}),
	);
	assert.equal(refused.status, 409);
	assert.equal(agent.state, saved);
}

// Neither a stale API policy nor a stale storage fallback may survive refresh.
for (const via of ["api", "storage", "storage-failure"] as const) {
	const cache = new RuntimeConfigCache(async () => null);
	let first = true;
	const readPolicy = () => {
		if (!first) return modelPolicy("fresh");
		first = false;
		cache.invalidate();
		if (via === "storage-failure") throw new Error("storage down");
		return modelPolicy("stale");
	};
	const agent = tediDo({
		runtimeConfigCache: cache,
		state: identity,
		...(via === "api"
			? {
					env: {
						API_SERVICE: {
							fetch: async () => Response.json({ json: readPolicy() }),
						},
					},
				}
			: {
					ctx: {
						storage: { ...memoryStorage(), get: async () => readPolicy() },
					},
				}),
	});
	await agent.ensureModelPolicy();
	assert.equal(cache.modelPolicy?.chatModelRef, "fresh", via);
}

// A loaded model policy lasts ten minutes: a profile change reaches a tedi that
// never restarts, and a failed refresh keeps the policy in force.
{
	const realNow = Date.now;
	let clock = 1_000_000;
	Date.now = () => clock;
	try {
		const cache = new RuntimeConfigCache(async () => null);
		let current = "sol";
		let failing = false;
		const agent = tediDo({
			runtimeConfigCache: cache,
			state: identity,
			env: {
				API_SERVICE: {
					async fetch() {
						if (failing) throw new Error("api down");
						return Response.json({ json: modelPolicy(current) });
					},
				},
			},
			ctx: { storage: { ...memoryStorage(), put: async () => {} } },
		});
		await agent.ensureModelPolicy();
		current = "terra";
		clock += 9 * 60_000;
		await agent.ensureModelPolicy();
		assert.equal(cache.modelPolicy?.chatModelRef, "sol");
		clock += 2 * 60_000;
		failing = true;
		await agent.ensureModelPolicy();
		assert.equal(cache.modelPolicy?.chatModelRef, "sol");
		failing = false;
		clock += 11 * 60_000;
		await agent.ensureModelPolicy();
		assert.equal(cache.modelPolicy?.chatModelRef, "terra");
	} finally {
		Date.now = realNow;
	}
}

// An edited owner rule must replace existing files and the warm cached prompt.
{
	workspaceFiles.set("SOUL.md", "Always use the old rule");
	workspaceFiles.set("IDENTITY.md", "Old identity");
	workspaceFiles.set("USER.md", "Preserve owner notes");
	const editedRule = "Ask the owner before contacting a seller";
	const generated = resolveWorkspaceFiles({
		name: "Shopper",
		slug: identity.slug,
		personality: editedRule,
	}).workspaceFiles;
	const agent = tediDo({
		env: {
			CF_ACCOUNT_ID: "account",
			ARTIFACTS: {},
			API_SERVICE: {
				async fetch() {
					return Response.json({ json: { workspaceFiles: generated } });
				},
			},
		},
		runtimeConfigCache: new RuntimeConfigCache(async () => null),
		state: {
			...warmIdentity,
			systemPrompt: "Always use the old rule",
		},
		setState(next: unknown) {
			this.state = next;
		},
		maybeReconcileCrons() {},
		async loadTelegramChannel() {
			return null;
		},
		async loadTediGovernance() {
			return { toolPolicy: {}, budgets: {} };
		},
	});
	const refresh = () =>
		edgeFetch(
			tediRequest(`${invalidatePath}?syncPersonality=true`, {
				method: "POST",
				serviceBinding: true,
			}),
			{ doResponse: (request) => agent.onRequest(request) },
		);
	assert.deepEqual(await (await refresh()).response.json(), {
		ok: true,
		personalitySynced: true,
	});
	assert.equal(workspaceFiles.get("IDENTITY.md"), generated["IDENTITY.md"]);
	assert.equal(workspaceFiles.get("USER.md"), "Preserve owner notes");
	await agent.ensureIdentity();
	assert.ok(agent.state.systemPrompt.includes(editedRule));
	assert.ok(!agent.state.systemPrompt.includes("Always use the old rule"));
	rejectFileWrite = true;
	await assert.rejects(refresh(), /push rejected/);
}
