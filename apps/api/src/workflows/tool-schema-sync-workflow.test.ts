import type {
	ToolSchemaSyncInput,
	ToolSchemaSyncResult,
} from "@tedix/api-contract/contracts/tool-schema-sync";
import "@tedix/db/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {
		constructor(
			_ctx: ExecutionContext,
			readonly env: CloudflareEnv,
		) {}
	},
}));

const mocks = vi.hoisted(() => ({
	planProjection: vi.fn(),
	planIncremental: vi.fn(),
	run: vi.fn(),
	pruneRetired: vi.fn(),
	publish: vi.fn(),
	snapshot: vi.fn(),
	migration: vi.fn(),
}));

vi.mock("../services/tool-schema-sync-plan", () => ({
	planIncrementalToolSchemaSyncProjection: mocks.planIncremental,
	planToolSchemaSyncProjection: mocks.planProjection,
	planToolSchemaSyncRows: vi.fn(),
}));

vi.mock("../services/tool-projection-sync", () => ({
	resolveTedixAdminAppId: async () => "5eed0020-0000-4000-8000-000000000020",
	pruneRetiredToolProjections: mocks.pruneRetired,
}));

vi.mock("../services/tool-schema-sync", () => ({
	runToolSchemaSync: mocks.run,
}));

vi.mock("@tedix/db/queries/mcp-subscription-targets", () => ({
	listMcpInventoryApps: async (_db: unknown, ids: string[]) =>
		ids.map((id) => ({
			id,
			slug: id,
			primaryDomain: null,
			customMcpDomain: null,
		})),
}));
vi.mock("../lib/mcp-cache-invalidation", () => ({
	publishMcpListChangedEvents: mocks.publish,
}));

vi.mock("@tedix/db/queries/migration-inspection", () => ({
	readMigrationPublicationRevision: mocks.migration,
}));

vi.mock("../services/gateway-tool-contract-snapshot", () => ({
	snapshotOrganizationGatewayToolContracts: mocks.snapshot,
}));

import { ToolSchemaSyncWorkflow } from "./tool-schema-sync-workflow";

// Successful steps replay their saved results; failed steps can run again.
function durableStep() {
	const cache = new Map<string, unknown>();
	return {
		async do(
			name: string,
			optionsOrCallback: unknown,
			maybeCallback?: () => Promise<unknown>,
		) {
			if (cache.has(name)) return cache.get(name);
			const callback = (maybeCallback ??
				optionsOrCallback) as () => Promise<unknown>;
			const value = await callback();
			cache.set(name, value);
			return value;
		},
	} as WorkflowStep;
}

const APP_ID = "app-1";
const CURRENT_RELEASE = "a".repeat(40);
const NEXT_RELEASE = "b".repeat(40);
const RELEASE_STARTED = new Date("2026-12-16T14:05:00.000Z");
const EARLIER_UPLOAD = { timestamp: "2026-12-16T14:00:00.000Z" };
const LATER_UPLOAD = { timestamp: "2026-12-16T14:10:00.000Z" };
const FIRST_MIGRATION = { id: 1, name: "first/migration.sql" };
const NEXT_MIGRATION = { id: 2, name: "metadata-only/migration.sql" };

function syncResult(
	{ apply = true, endpoints = [] }: ToolSchemaSyncInput,
	overrides: Partial<ToolSchemaSyncResult> = {},
): ToolSchemaSyncResult {
	return {
		appId: APP_ID,
		mode: "projection",
		source: "rpc",
		target: "both",
		apply,
		total: endpoints.length,
		planned: 0,
		created: 0,
		updated: 0,
		deleted: 0,
		inSync: endpoints.length,
		skipped: 0,
		failed: 0,
		items: [],
		...overrides,
	};
}

function projectionPlan(count: number) {
	const endpoints = Array.from(
		{ length: count },
		(_, index) => `router/p${index}`,
	);
	return {
		appId: APP_ID,
		endpoints,
		toolIds: Object.fromEntries(
			endpoints.map((path, index) => [path, `tool_${index}`]),
		),
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.run.mockImplementation(async (_db, input) => syncResult(input));
	mocks.pruneRetired.mockResolvedValue(0);
	mocks.snapshot.mockResolvedValue({ gatewaysChecked: 0, gatewaysChanged: 0 });
	mocks.migration.mockResolvedValue(FIRST_MIGRATION);
	const plan = projectionPlan(120);
	mocks.planProjection.mockReturnValue(plan);
	mocks.planIncremental.mockResolvedValue(plan);
});

afterEach(() => vi.restoreAllMocks());

function releaseEnv(
	overrides: {
		GIT_SHA?: string;
		CF_VERSION_METADATA?: { timestamp: string };
		RELEASE_REPOSITORY?: string;
	} = {},
) {
	const receipts = new Map<string, string>();
	return {
		CORE_DATABASE_URL: "postgres://unused/tedix",
		GIT_SHA: CURRENT_RELEASE,
		CF_VERSION_METADATA: EARLIER_UPLOAD,
		MCP_SERVICE: {
			fetch: vi.fn(async () =>
				Response.json({ ok: true, activationEpoch: "epoch" }),
			),
		},
		R2_BUCKET: {
			get: vi.fn(async (key: string) =>
				receipts.has(key) ? new Response(receipts.get(key)) : null,
			),
			put: vi.fn(async (key: string, value: string) => {
				receipts.set(key, value);
			}),
		},
		...overrides,
	};
}

type SyncEvent = Parameters<ToolSchemaSyncWorkflow["run"]>[0];

function run(
	env: ReturnType<typeof releaseEnv>,
	payload: Partial<SyncEvent["payload"]> = {},
	step = durableStep(),
) {
	const workflow = new ToolSchemaSyncWorkflow(
		{} as ExecutionContext,
		env as unknown as CloudflareEnv,
	);
	return workflow.run(
		{
			payload: { mode: "projection", ...payload },
			timestamp: RELEASE_STARTED,
			instanceId: "sync-test",
			workflowName: "tool-schema-sync",
		},
		step,
	);
}

describe("ToolSchemaSyncWorkflow publication gates", () => {
	it("prunes and publishes retired rows even with no incremental batches", async () => {
		mocks.planIncremental.mockResolvedValue(projectionPlan(0));
		mocks.pruneRetired.mockResolvedValue(2);
		const report = await run(releaseEnv({ GIT_SHA: undefined }));

		expect(mocks.run).not.toHaveBeenCalled();
		expect(report).toMatchObject({ deleted: 2 });
		expect(mocks.pruneRetired).toHaveBeenCalledBefore(mocks.snapshot);
		expect(mocks.publish).toHaveBeenCalledOnce();
	});

	it("resumes a failed batch without replaying completed writes or publishing early", async () => {
		const env = releaseEnv();
		const step = durableStep();
		mocks.run
			.mockImplementationOnce(async (_db, input) =>
				syncResult(input, { planned: 1, updated: 1, inSync: 49 }),
			)
			.mockRejectedValueOnce(new Error("Worker exceeded memory limit"));

		await expect(run(env, {}, step)).rejects.toThrow(/memory limit/);

		expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();

		const report = await run(env, {}, step);
		const batches = mocks.run.mock.calls.map(([, input]) => input.endpoints);
		expect(batches).toHaveLength(4);
		expect(batches[2]).toEqual(batches[1]);
		expect(new Set(batches.flat()).size).toBe(120);
		expect(report).toMatchObject({ updated: 1, failed: 0 });
		expect(mocks.publish).toHaveBeenCalledOnce();
	});

	// A per-endpoint write failure is reported, not raised. Publishing that
	// half projection makes the gateway reject its own successful responses.
	it("never publishes or reconciles when a batch reports failures", async () => {
		const env = releaseEnv();
		mocks.run.mockImplementationOnce(async (_db, input) =>
			syncResult(input, { planned: 2, updated: 1, failed: 1, inSync: 48 }),
		);

		const result = await run(env);

		expect(result).toMatchObject({ failed: 1, updated: 1 });
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();
		expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
		expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();
	});

	it.each([
		["a preview", { apply: false }, 0],
		["an app-scoped", { appId: APP_ID }, 1],
	])(
		"does not consume release publication for %s run",
		async (_name, payload, snapshots) => {
			const env = releaseEnv();
			await run(env, payload);
			expect(mocks.pruneRetired).not.toHaveBeenCalled();
			expect(mocks.snapshot).toHaveBeenCalledTimes(snapshots);
			expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
			expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();
			expect(mocks.publish).not.toHaveBeenCalled();
		},
	);
});

describe("ToolSchemaSyncWorkflow release publication", () => {
	it("activates a metadata migration with zero batches, then skips the published revision", async () => {
		mocks.planIncremental.mockResolvedValue(projectionPlan(0));
		const env = releaseEnv();
		await run(env);
		await run(env);
		expect(env.MCP_SERVICE.fetch).toHaveBeenCalledOnce();
		expect(mocks.publish).toHaveBeenCalledTimes(1);
		mocks.migration.mockResolvedValue(NEXT_MIGRATION);
		await run(env);
		env.GIT_SHA = NEXT_RELEASE;
		await run(env);
		expect(env.MCP_SERVICE.fetch).toHaveBeenCalledTimes(2);
		expect(mocks.publish).toHaveBeenCalledTimes(2);
		expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(2);
		expect(mocks.run).not.toHaveBeenCalled();
	});

	it.each([
		[200, { ok: false }],
		[503, { ok: true, activationEpoch: "epoch" }],
	])(
		"does not receipt or notify a rejected publication (%s, %j)",
		async (status, body) => {
			const env = releaseEnv();
			const step = durableStep();
			env.MCP_SERVICE.fetch.mockImplementationOnce(
				async () => new Response(JSON.stringify(body), { status }),
			);
			await expect(run(env, {}, step)).rejects.toThrow(
				"Tool metadata publication failed",
			);
			expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
			expect(mocks.publish).not.toHaveBeenCalled();
			await run(env, {}, step);
			expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(1);
			expect(mocks.publish).toHaveBeenCalledOnce();
		},
	);

	// apply:true would let an older worker project old contracts.
	it.each([
		[false, NEXT_MIGRATION, "migration revision changed"],
		[true, FIRST_MIGRATION, "Invalid migration publication request"],
	])(
		"rejects a metadata publication request (apply %s, %j) before activation",
		async (apply, expectedMigration, error) => {
			const env = releaseEnv();
			await expect(
				run(env, {
					kind: "publish_tool_metadata",
					mode: "schema",
					apply,
					expectedMigration,
				}),
			).rejects.toThrow(error);
			expect(mocks.run).not.toHaveBeenCalled();
			expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();
			expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
		},
	);

	// Ship triggers the release projection right after promotion. An instance
	// still on the previous Worker would plan with the old contracts.
	it("waits on an older Worker and retries once the requested release is running", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				status: "behind",
				merge_base_commit: { sha: CURRENT_RELEASE },
			}),
		);
		const env = releaseEnv({ RELEASE_REPOSITORY: "fictional/product" });
		const payload = { releaseSha: NEXT_RELEASE };
		const step = durableStep();

		await expect(run(env, payload, step)).rejects.toThrow(/waits for release/);
		expect(mocks.planIncremental).not.toHaveBeenCalled();
		expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();

		env.GIT_SHA = NEXT_RELEASE;
		await run(env, payload, step);
		expect(mocks.run).toHaveBeenCalled();
	});

	// Overlapping Ships: a newer Ship deployed api before this instance's
	// release ever ran, so waiting for it could only fail this Ship.
	it.each([
		[
			"a version uploaded after the instance started",
			{ CF_VERSION_METADATA: LATER_UPLOAD },
			undefined,
		],
		[
			"a descendant commit",
			{ RELEASE_REPOSITORY: "fictional/product" },
			{ status: "ahead", merge_base_commit: { sha: NEXT_RELEASE } },
		],
	])("stops as superseded on %s", async (_name, extra, compare) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json(compare ?? {}),
		);
		const env = releaseEnv(extra);
		await run(env, { releaseSha: NEXT_RELEASE });

		expect(mocks.planIncremental).not.toHaveBeenCalled();
		expect(mocks.pruneRetired).not.toHaveBeenCalled();
		expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();
	});

	it("skips the remaining batches once a newer release replaces this one", async () => {
		const env = releaseEnv({ GIT_SHA: NEXT_RELEASE });
		mocks.run.mockImplementationOnce(async (_db, input) => {
			env.GIT_SHA = "c".repeat(40);
			env.CF_VERSION_METADATA = LATER_UPLOAD;
			return syncResult(input, { planned: 50, updated: 50, inSync: 0 });
		});
		const report = await run(env, { releaseSha: NEXT_RELEASE });

		expect(mocks.run).toHaveBeenCalledTimes(1);
		expect(report).toMatchObject({
			updated: 50,
			skipped: 70,
			failed: 0,
		});
		expect(mocks.pruneRetired).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();
		expect(env.MCP_SERVICE.fetch).not.toHaveBeenCalled();
	});
});
