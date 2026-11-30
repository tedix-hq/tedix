import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";

// The runtime exposes a module Worker's default object handler here, while the
// generated loopback type only enumerates RPC-compatible named exports.
const worker = (exports as typeof exports & { default: Fetcher }).default;
// InternalEntrypoint is what real service bindings invoke; its fetch keeps the
// X-Service-Binding marker the public default export strips.
const internal = (exports as typeof exports & { InternalEntrypoint: Fetcher })
	.InternalEntrypoint;

describe("skill runtime Worker boundary", () => {
	// The first call into the Worker evaluates its whole module graph: about
	// 0.6s on an idle machine and past the 5s test timeout under heavy local
	// load. Pay that once in setup so each test times its own request.
	beforeAll(async () => {
		await worker.fetch("https://skill-runtime.tedix.dev/health");
	}, 60_000);

	it("serves health through the real workerd entry", async () => {
		const response = await worker.fetch(
			"https://skill-runtime.tedix.dev/health",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			service: "skill-runtime",
			env: "development",
			// Builds stamp GIT_SHA, else GITHUB_SHA (set on Actions), else "unknown".
			deployedSha: expect.stringMatching(/^(?:unknown|[0-9a-f]{40})$/),
		});
	});

	it("rejects unauthenticated run admission before touching storage", async () => {
		const response = await worker.fetch("https://skill-runtime.tedix.dev/run", {
			method: "POST",
			body: "{}",
		});

		expect(response.status).toBe(401);
	});

	it("binds the Workflow, loader, rate limiter, and version metadata", () => {
		const bindings = env as unknown as Record<string, unknown>;
		expect(typeof (bindings.WORKFLOWS as Workflow | undefined)?.create).toBe(
			"function",
		);
		expect(bindings.LOADER).toBeDefined();
		expect(bindings.RUN_RATE_LIMITER).toBeDefined();
		expect(bindings.WORKER_VERSION).toBeDefined();
	});
});

describe("benchmark drive-turn admission", () => {
	const driveTurn = (body: string) =>
		internal.fetch("https://skill-runtime.tedix.dev/benchmark/drive-turn", {
			method: "POST",
			headers: {
				"X-Service-Binding": "true",
				"Content-Type": "application/json",
			},
			body,
		});

	it.each([
		["null", "null"],
		["an array", '[{"slug":"s"}]'],
		["a string", '"slug"'],
		["invalid JSON", "{not json"],
		[
			"truthy non-string fields",
			'{"slug":"s","text":123,"session_key":"k","client_request_id":"r"}',
		],
		["a missing field", '{"slug":"s","text":"t","session_key":"k"}'],
	])("rejects %s with 400 before dispatch", async (_label, body) => {
		const response = await driveTurn(body);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: "invalid_request" });
	});

	it("passes a valid request through validation to the binding check", async () => {
		const response = await driveTurn(
			'{"slug":"s","text":"t","session_key":"k","client_request_id":"r"}',
		);

		// Test mode binds no TEDI_RUNTIME_SERVICE; reaching the binding check
		// proves the body validated and dispatch order is preserved.
		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			error: "TEDI_RUNTIME_SERVICE binding unavailable",
		});
	});
});

import { loadSkillRuntime } from "./runner";
import {
	type LoadSkillRuntimeInput,
	type SkillRuntimeEnv,
	type SkillRuntimeExportFactories,
} from "./runner-context";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getRunArtifact } from "@tedix/db/queries/skill-run-artifacts";
import { getSkillRun } from "@tedix/db/queries/skill-runs";
import { recordArtifactOnceForRun } from "./artifact-immutability";

// Local test persistence for the production ArtifactBridge called by dispatch.
beforeAll(async () => {
	const db = (env as unknown as { DB: D1Database }).DB;
	await db.exec(
		`CREATE TABLE IF NOT EXISTS skill_run_artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL DEFAULT 'application/json', size_bytes INTEGER NOT NULL DEFAULT 0, content_inline TEXT, content_r2_key TEXT, sha256 TEXT, attempt INTEGER NOT NULL DEFAULT 1, outcome TEXT NOT NULL DEFAULT 'success', created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(run_id,path))`,
	);
	await db.exec(
		`CREATE TABLE IF NOT EXISTS skill_runs(id TEXT PRIMARY KEY,skill_id TEXT,tedi_id TEXT,organization_id TEXT,workflow_instance_id TEXT,params TEXT,status TEXT,error TEXT,started_at TEXT,workflow_source TEXT,workflow_source_hash TEXT,skill_doc TEXT,skill_revision INTEGER,skill_slug TEXT,capability_manifest TEXT,runtime_environment TEXT,created_by TEXT, certification INTEGER DEFAULT 0,work_item_id TEXT,origin_tedi_run_id TEXT,resource_access_envelope TEXT,execution_epoch INTEGER DEFAULT 0,workflow_retired_at TEXT,restart_requested_at TEXT,restart_command_id TEXT,last_reconciled_at TEXT,result TEXT,cost_summary TEXT,completed_at TEXT,paused_at TEXT,sensitive_data_latch TEXT)`,
	);
	await db.exec(
		"CREATE TABLE IF NOT EXISTS skill_workflow_sources(skill_id TEXT NOT NULL, sha256 TEXT NOT NULL, workflow_source TEXT NOT NULL, PRIMARY KEY(skill_id, sha256))",
	);
});
function skillInput(network: boolean): LoadSkillRuntimeInput {
	const hash = crypto.randomUUID();
	return {
		factory: {
			workspaceId: "workspace",
			projectId: "project",
			objectiveId: "objective",
			blueprintRevisionId: "revision",
			ownerTediId: "owner",
			healthWorkItemId: null,
			output: { id: "output", title: "Report", kind: "document" },
			resourceIds: { docsSite: "site" },
		},
		skillId: "isolation-skill",
		tediId: "isolation-tedi",
		aggregateMcpSlug: "tedix",
		orgId: "isolation-org",
		runId: hash,
		executionEpoch: 0,
		admittedAt: new Date().toISOString(),
		loaderConfigHash: hash,
		code: `export default { async run(_event, _step, env) { let denied = false; try { await fetch("https://example.com/ambient-forbidden"); } catch { denied = true; } return { keys: Object.keys(env).sort(), denied, secret: env.PLATFORM_SERVICE_TOKEN ?? null, apiKey: env.GEMINI_API_KEY ?? null, factory: env.__RUN_CONTEXT__.factory, factoryFrozen: Object.isFrozen(env.__RUN_CONTEXT__.factory) && Object.isFrozen(env.__RUN_CONTEXT__.factory.output) && Object.isFrozen(env.__RUN_CONTEXT__.factory.resourceIds) }; } };`,
		manifest: parseCapabilityManifest(
			`---\ncapabilities:\n  network: ${network}\n---`,
		),
		provenance: {
			source: {
				workflowSha256: hash,
				skillDocSha256: hash,
				skillRevision: 1,
				skillSlug: "isolation-proof",
			},
			runtime: {
				workerVersionId: "test",
				workerVersionTag: "test",
				workerVersionTimestamp: "test",
				executionCompatibilityHash: hash,
				dispatchShimVersion: "test",
				compatibilityDate: "2026-06-11",
				dynamicWorkflowsVersion: "0.1.1",
				loaderConfigHash: hash,
				tenantCpuMs: 60000,
				tenantSubRequests: 1000,
			},
		},
	};
}

describe("skill production Loader isolation", () => {
	for (const network of [false, true])
		it(`preserves governed network=${network} and hides platform credentials in a native loaded Worker`, async () => {
			const native = (env as unknown as { LOADER: WorkerLoader }).LOADER;
			let captured: WorkerLoaderWorkerCode | undefined;
			let outbound: Fetcher | undefined;
			const nativeFactories = exports as unknown as SkillRuntimeExportFactories;
			const factories: SkillRuntimeExportFactories = {
				McpBridge: (opts) => nativeFactories.McpBridge(opts),
				ArtifactBridge: (opts) => nativeFactories.ArtifactBridge(opts),
				EvidenceBridge: (opts) => nativeFactories.EvidenceBridge(opts),
				ReasonBridge: (opts) => nativeFactories.ReasonBridge(opts),
				RationaleBridge: (opts) => nativeFactories.RationaleBridge(opts),
				OutboundProxy: (opts) => {
					outbound = nativeFactories.OutboundProxy(opts);
					return outbound;
				},
			};
			const loader: WorkerLoader = {
				load: (code) => native.load(code),
				get: (name, getCode) =>
					native.get(name, async () => {
						captured = await getCode();
						return captured;
					}),
			};
			const input = skillInput(network);
			const runner = loadSkillRuntime(
				{
					LOADER: loader,
					PLATFORM_SERVICE_TOKEN: "host-only-canary",
					GEMINI_API_KEY: "host-only-gemini",
					VIDEO_BUCKET: {} as R2Bucket,
				},
				input,
				factories,
			);
			const result = await runner.run(
				{
					payload: {},
					instanceId: input.runId,
					timestamp: new Date(),
				} as never,
				{} as never,
			);
			expect(result).toEqual({
				keys: ["EVIDENCE", "MCP", "REASON", "__RUN_CONTEXT__"],
				denied: true,
				secret: null,
				apiKey: null,
				factory: input.factory,
				factoryFrozen: true,
			});
			// The unchanged dispatch shim reached its named native ArtifactBridge.
			const artifact = await (env as unknown as { DB: D1Database }).DB.prepare(
				"SELECT path FROM skill_run_artifacts WHERE run_id = ? AND path = 'manifest.json'",
			)
				.bind(input.runId)
				.first<{ path: string }>();
			expect(artifact?.path).toBe("manifest.json");
			expect(captured?.compatibilityFlags).toContain("disallow_importable_env");
			expect(captured?.globalOutbound).toBe(network ? outbound : null);
			expect(JSON.stringify(captured?.env)).not.toContain("host-only-canary");
			expect(JSON.stringify(captured?.env)).not.toContain("host-only-gemini");
		}, 15000);
	it("rejects tenant imports of the Worker environment through the production loader", () => {
		const input = skillInput(false);
		input.code = `import { env } from "cloudflare:workers"; export default { async run() { return env; } };`;
		expect(() =>
			loadSkillRuntime(
				env as unknown as SkillRuntimeEnv,
				input,
				exports as unknown as SkillRuntimeExportFactories,
			),
		).toThrow(/import|cloudflare:workers/i);
	});
});

import {
	createSkillRun as persistAdmittedRun,
	loadSkillRunSnapshot,
	skillRuntimeDb,
} from "./db";
it("persists source consent independently of caller params in a real D1 run snapshot", async () => {
	const db = (env as unknown as { DB: D1Database }).DB;
	const id = crypto.randomUUID();
	const envelope = {
		version: 1 as const,
		sources: [
			{
				workspaceResourceId: id,
				workspaceId: id,
				providerId: "google",
				resourceType: "calendar",
				providerResourceId: "calendar-a",
				connectionScope: "user" as const,
				personalOwnerUserId: "owner",
				connectionInstanceId: id,
				delegationId: id,
				requiredScopes: ["read"],
				operations: ["read"],
				toolIds: ["list_events"],
			},
		],
	};
	await persistAdmittedRun(db, {
		runId: id,
		skillId: id,
		tediId: id,
		orgId: id,
		workflowInstanceId: id,
		params: {
			_tedixContext: { resourceAccessEnvelope: { version: 1, sources: [] } },
		},
		workflowSource: "export default {}",
		skillDoc: "Pinned skill",
		skillRevision: 1,
		skillSlug: "calendar",
		runtimeEnvironment: "development",
		resourceAccessEnvelope: envelope,
		certification: true,
		capabilityManifest: {},
		createdBy: "user:owner",
	});
	const snapshot = await loadSkillRunSnapshot(db, id);
	const { snapshotMatchesAdmission } = await import("./control-admission");
	const admission = {
		skillId: id,
		tediId: id,
		orgId: id,
		params: snapshot!.params,
		skillSlug: "calendar",
		skillRevision: 1,
		workflowSource: "export default {}",
		skillDoc: "Pinned skill",
		capabilityManifest: {},
		resourceAccessEnvelope: envelope,
		certification: true,
		createdBy: "user:owner",
	};
	expect(snapshot?.certification).toBe(true);
	expect(snapshot?.createdBy).toBe("user:owner");
	expect(await snapshotMatchesAdmission(db, admission, id, "development")).toBe(
		true,
	);
	expect(
		await snapshotMatchesAdmission(
			db,
			{ ...admission, certification: false },
			id,
			"development",
		),
	).toBe(false);
	expect(
		await snapshotMatchesAdmission(
			db,
			{ ...admission, createdBy: "user:other" },
			id,
			"development",
		),
	).toBe(false);
	expect(snapshot?.resourceAccessEnvelope).toEqual(envelope);
	expect(snapshot?.params).toEqual({
		_tedixContext: { resourceAccessEnvelope: { version: 1, sources: [] } },
	});
});

it("copies and restores one retired run and sealed artifact through the runtime binding", async () => {
	const { DB, SKILL_ARTIFACTS } = env as unknown as {
		DB: D1Database;
		SKILL_ARTIFACTS: R2Bucket;
	};
	const runId = crypto.randomUUID();
	const organizationId = crypto.randomUUID();
	const tediId = crypto.randomUUID();
	const path = "epochs/0/effect.json";
	const workflowSource = "export default {}";
	await persistAdmittedRun(DB, {
		runId,
		skillId: crypto.randomUUID(),
		tediId,
		orgId: organizationId,
		workflowInstanceId: runId,
		params: { requestId: "effect-1" },
		workflowSource,
		runtimeEnvironment: "development",
	});
	await recordArtifactOnceForRun(
		DB,
		runId,
		{
			path,
			value: { effectId: "effect-1" },
		},
		SKILL_ARTIFACTS,
	);
	const request = (operation: string, extra: object = {}) =>
		internal.fetch("https://skill-runtime.tedix.dev/history/pilot", {
			method: "POST",
			headers: {
				"X-Service-Binding": "true",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				operation,
				runId,
				organizationId,
				tediId,
				path,
				executionEpoch: 0,
				...extra,
			}),
		});
	expect((await request("inspect")).status).toBe(409);
	await DB.prepare(
		"UPDATE skill_runs SET status = 'canceled', error = NULL, completed_at = CURRENT_TIMESTAMP, workflow_retired_at = CURRENT_TIMESTAMP WHERE id = ?",
	)
		.bind(runId)
		.run();
	expect(
		(await request("inspect", { organizationId: crypto.randomUUID() })).status,
	).toBe(404);
	const inspected = await request("inspect");
	expect(inspected.status).toBe(200);
	const { sha256 } = await inspected.json<{ sha256: string }>();
	const key = `skill-run-history/v1/development/${organizationId}/${tediId}/${runId}/0/${sha256}.json`;
	expect(await SKILL_ARTIFACTS.head(key)).toBeNull();
	for (const operation of ["copy", "copy"]) {
		const copied = await request(operation, { sha256 });
		expect(copied.status).toBe(200);
		expect(await copied.json()).toEqual({ sha256 });
	}
	const saved = await request("read", { sha256 });
	expect(saved.status).toBe(200);
	const { backup } = await saved.json<{ backup: string }>();
	const db = skillRuntimeDb(DB);
	const run = await getSkillRun(db, runId, organizationId, "development");
	const artifact = await getRunArtifact(db, { organizationId }, runId, path);
	expect(run?.workflowSource).toBe(workflowSource);
	expect(JSON.parse(backup)).toEqual({ version: 1, run, artifact });
	const artifactObject = await SKILL_ARTIFACTS.get(artifact!.contentR2Key!);
	expect(await artifactObject?.json()).toEqual({ effectId: "effect-1" });

	await SKILL_ARTIFACTS.delete(key);
	expect((await request("read", { sha256 })).status).toBe(404);
	expect((await request("restore", { sha256, backup: "{}" })).status).toBe(409);
	expect((await request("restore", { sha256, backup })).status).toBe(200);
	const restored = await request("read", { sha256 });
	expect(restored.status).toBe(200);
	expect(await restored.json()).toEqual({ sha256, backup });
}, 15_000);

it("stores step timeline receipts inline as compact schema 2 with a digest", async () => {
	const db = (env as unknown as { DB: D1Database }).DB;
	const runId = crypto.randomUUID();
	const bridge = (
		exports as unknown as SkillRuntimeExportFactories
	).ArtifactBridge({
		props: { runId, organizationId: "org-test" },
	}) as unknown as {
		record(payload: unknown): Promise<true>;
	};
	const path = "epochs/0/steps/x:read/1/attempts/1.json";
	await bridge.record({
		path,
		outcome: "success",
		attempt: 1,
		value: {
			kind: "workflow_step_attempt",
			executionEpoch: 0,
			step: { name: "read", count: 1 },
			attempt: 1,
			startedAt: "2026-11-03T18:12:59.332Z",
			completedAt: "2026-11-03T18:13:13.800Z",
			durationMs: 14468,
			status: "succeeded",
		},
	});
	const row = await db
		.prepare(
			"SELECT content_inline, content_r2_key, sha256 FROM skill_run_artifacts WHERE run_id = ? AND path = ?",
		)
		.bind(runId, `timeline/${path}`)
		.first<{
			content_inline: string;
			content_r2_key: string | null;
			sha256: string | null;
		}>();
	expect(row?.content_r2_key).toBeNull();
	expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
	expect(JSON.parse(row!.content_inline)).toEqual({
		v: 2,
		k: "step",
		n: "read",
		a: 1,
		s: Date.parse("2026-11-03T18:12:59.332Z"),
		d: 14468,
		st: "succeeded",
		o: "success",
	});
});
