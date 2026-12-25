import { env, exports } from "cloudflare:workers";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { workerCorePostgres } from "@tedix/db/test/worker-postgres";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { expect, it } from "vite-plus/test";
import { recordArtifactOnceForRun } from "./artifact-immutability";
import { skillRuntimeDb } from "./db";
import { createSkillRun } from "./db-runs";
import { loadSkillRuntime } from "./runner";
import type {
	LoadSkillRuntimeInput,
	SkillRuntimeExportFactories,
} from "./runner-context";

// The runtime exposes a module Worker's default object handler here, while the
// generated loopback type only enumerates RPC-compatible named exports.
const worker = (exports as typeof exports & { default: Fetcher }).default;
// InternalEntrypoint is what real service bindings invoke; its fetch keeps the
// X-Service-Binding marker the public default export strips.
const internal = (exports as typeof exports & { InternalEntrypoint: Fetcher })
	.InternalEntrypoint;
const factories = exports as unknown as SkillRuntimeExportFactories;
const origin = "https://skill-runtime.tedix.dev";
const coreSql = workerCorePostgres(
	(env as unknown as { CORE_DATABASE_URL: string }).CORE_DATABASE_URL,
);

function post(entry: Fetcher, path: string, body: string) {
	return entry.fetch(`${origin}${path}`, {
		method: "POST",
		headers: {
			"X-Service-Binding": "true",
			"Content-Type": "application/json",
		},
		body,
	});
}

it("serves public health through workerd", async () => {
	const response = await worker.fetch(`${origin}/health`);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		ok: true,
		service: "skill-runtime",
		deployedSha: expect.stringMatching(/^(?:unknown|[0-9a-f]{40})$/),
	});
}, 60_000); // The first Worker request loads the full module graph.

it("rejects public run admission even with a forged service-binding header", async () => {
	expect((await post(worker, "/run", "{}")).status).toBe(401);
});

it.each([
	["malformed JSON", "{not json"],
	["a null body", "null"],
	[
		"a non-string turn",
		'{"slug":"s","text":123,"session_key":"k","client_request_id":"r"}',
	],
	["a missing request ID", '{"slug":"s","text":"t","session_key":"k"}'],
])(
	"rejects %s before benchmark dispatch on the internal binding",
	async (_label, body) => {
		const response = await post(internal, "/benchmark/drive-turn", body);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: "invalid_request" });
	},
);

function skillInput(code: string): LoadSkillRuntimeInput {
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
		code,
		manifest: parseCapabilityManifest(
			"---\ncapabilities:\n  network: true\n---",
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

async function seedRun(
	runId: string,
	orgId: string,
	run: Partial<Parameters<typeof createSkillRun>[1]> = {},
) {
	await createSkillRun(coreSql.seed, {
		runId,
		orgId,
		skillId: "skill",
		tediId: "tedi",
		workflowInstanceId: runId,
		skillRevision: 1,
		params: {},
		runtimeEnvironment: "development",
		...run,
	});
}

it("dispatches through native bindings without exposing host credentials or ambient fetch", async () => {
	const input = skillInput(`export default {
		async run(_event, _step, env) {
			let networkError;
			try {
				await fetch("https://ambient.invalid");
			} catch (error) {
				networkError = error.message;
			}
			const { factory } = env.__RUN_CONTEXT__;
			return {
				networkError,
				secret: env.PLATFORM_SERVICE_TOKEN ?? null,
				apiKey: env.GEMINI_API_KEY ?? null,
				factory,
				factoryFrozen: [factory, factory.output, factory.resourceIds].every(Object.isFrozen),
			};
		},
	};`);
	await seedRun(input.runId, input.orgId);
	const runner = loadSkillRuntime(
		{
			LOADER: env.LOADER,
			PLATFORM_SERVICE_TOKEN: "host-only-canary",
			GEMINI_API_KEY: "host-only-gemini",
			VIDEO_BUCKET: env.VIDEO_BUCKET,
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
		networkError: expect.stringContaining("WORKFLOW_NETWORK_OUTSIDE_STEP"),
		secret: null,
		apiKey: null,
		factory: input.factory,
		factoryFrozen: true,
	});
	const row = await coreSql
		.statement(
			"SELECT content_r2_key FROM skill_run_artifacts WHERE run_id = ? AND path = 'manifest.json'",
			input.runId,
		)
		.first<{ content_r2_key: string }>();
	expect(row?.content_r2_key).toBeTruthy();
	const artifact = await env.SKILL_ARTIFACTS.get(row!.content_r2_key);
	expect(await artifact?.json()).toMatchObject({
		runId: input.runId,
		orgId: input.orgId,
	});
}, 15_000);

it("blocks Worker environment imports at the production loader entry", () => {
	const input = skillInput(
		'import { env } from "cloudflare:workers"; export default { async run() { return env; } };',
	);
	expect(() => loadSkillRuntime(env, input, factories)).toThrow(
		/WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED.*cloudflare:workers/,
	);
});

it("copies and restores one retired run and sealed artifact through the runtime binding", async () => {
	const { SKILL_ARTIFACTS } = env;
	const runId = crypto.randomUUID();
	const organizationId = crypto.randomUUID();
	const tediId = crypto.randomUUID();
	const path = "epochs/0/effect.json";
	const workflowSource = "export default {}";
	await seedRun(runId, organizationId, {
		tediId,
		params: { requestId: "effect-1" },
		workflowSource,
	});
	await withCoreStore(env, () =>
		recordArtifactOnceForRun(
			skillRuntimeDb(),
			runId,
			{ path, value: { effectId: "effect-1" } },
			SKILL_ARTIFACTS,
		),
	);
	const request = (operation: string, extra: object = {}) =>
		post(
			internal,
			"/history/pilot",
			JSON.stringify({
				operation,
				runId,
				organizationId,
				tediId,
				path,
				executionEpoch: 0,
				...extra,
			}),
		);
	expect((await request("inspect")).status).toBe(409);
	await coreSql
		.statement(
			"UPDATE skill_runs SET status = 'canceled', error = NULL, completed_at = CURRENT_TIMESTAMP, workflow_retired_at = CURRENT_TIMESTAMP WHERE id = ?",
			runId,
		)
		.run();
	expect(
		(await request("inspect", { organizationId: crypto.randomUUID() })).status,
	).toBe(404);
	const inspected = await request("inspect");
	expect(inspected.status).toBe(200);
	const { sha256 } = await inspected.json<{ sha256: string }>();
	const key = `skill-run-history/v1/development/${organizationId}/${tediId}/${runId}/0/${sha256}.json`;
	expect(await SKILL_ARTIFACTS.head(key)).toBeNull();
	expect((await request("copy", { sha256 })).status).toBe(200);
	expect((await request("copy", { sha256 })).status).toBe(200); // Retry is idempotent.
	const saved = await request("read", { sha256 });
	expect(saved.status).toBe(200);
	const { backup } = await saved.json<{ backup: string }>();
	const copy = JSON.parse(backup);
	expect(copy).toMatchObject({
		version: 1,
		run: { id: runId, workflowSource },
		artifact: { path, contentR2Key: expect.any(String) },
	});
	const artifactObject = await SKILL_ARTIFACTS.get(copy.artifact.contentR2Key);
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
	const runId = crypto.randomUUID();
	const organizationId = "org-test";
	await seedRun(runId, organizationId);
	const bridge = factories.ArtifactBridge({
		props: { runId, organizationId },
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
	const row = await coreSql
		.statement(
			"SELECT content_inline, content_r2_key, sha256 FROM skill_run_artifacts WHERE run_id = ? AND path = ?",
			runId,
			`timeline/${path}`,
		)
		.first<{
			content_inline: string;
			content_r2_key: string | null;
			sha256: string | null;
		}>();
	expect(row?.content_r2_key).toBeNull();
	expect(row?.sha256).toBe(await sha256Hex(row!.content_inline));
	expect(JSON.parse(row!.content_inline)).toMatchObject({
		v: 2,
		n: "read",
	});
});
