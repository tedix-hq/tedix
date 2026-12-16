import type {
	ToolSchemaSyncInput,
	ToolSchemaSyncResult,
} from "@tedix/api-contract/contracts/tool-schema-sync";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {},
}));

const mocks = vi.hoisted(() => ({
	createDb: vi.fn(() => ({}) as never),
	planProjection: vi.fn(),
	planIncremental: vi.fn(),
	planRows: vi.fn(),
	run: vi.fn(),
	pruneRetired: vi.fn(),
	publish: vi.fn(),
	snapshot: vi.fn(),
	migration: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({
	createDbClient: mocks.createDb,
}));

vi.mock("../services/tool-schema-sync-plan", () => ({
	planIncrementalToolSchemaSyncProjection: mocks.planIncremental,
	planToolSchemaSyncProjection: mocks.planProjection,
	planToolSchemaSyncRows: mocks.planRows,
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
vi.mock("../lib/mcp-subscriptions", () => ({
	publishMcpListChangedEvents: mocks.publish,
}));

vi.mock("@tedix/db/queries/migration-inspection", () => ({
	readMigrationPublicationRevision: mocks.migration,
}));

vi.mock("../services/gateway-tool-contract-snapshot", () => ({
	snapshotOrganizationGatewayToolContracts: mocks.snapshot,
}));

import { ToolSchemaSyncWorkflow } from "./tool-schema-sync-workflow";

/**
 * A step harness that behaves like the Workflows engine: a step's result is
 * persisted under its NAME and replayed on any later invocation, so a completed
 * step never re-runs. A failing step is not cached, which is exactly why a
 * retry resumes at the first incomplete batch.
 */
function engine() {
	const cache = new Map<string, unknown>();
	const executed: string[] = [];
	const step = {
		do: vi.fn(
			async (
				name: string,
				optionsOrCallback: unknown,
				maybeCallback?: () => Promise<unknown>,
			) => {
				if (cache.has(name)) return cache.get(name);
				const callback = (maybeCallback ??
					optionsOrCallback) as () => Promise<unknown>;
				executed.push(name);
				const value = await callback();
				cache.set(name, value);
				return value;
			},
		),
	};
	return { cache, executed, step };
}

function workflow(env: Partial<CloudflareEnv> = {}) {
	const instance = new ToolSchemaSyncWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(instance as unknown as { env: CloudflareEnv }).env = {
		DB: {},
		MCP_SERVICE: mcpService(),
		...env,
	} as CloudflareEnv;
	return instance;
}

function endpoints(count: number): string[] {
	return Array.from(
		{ length: count },
		(_, index) => `router${String(index).padStart(3, "0")}/proc`,
	);
}

function syncResult(
	overrides: Partial<ToolSchemaSyncResult> = {},
): ToolSchemaSyncResult {
	return {
		appId: "app-1",
		mode: "projection",
		source: "rpc",
		target: "both",
		apply: true,
		total: 50,
		planned: 0,
		created: 0,
		updated: 0,
		deleted: 0,
		inSync: 50,
		skipped: 0,
		failed: 0,
		items: [],
		...overrides,
	} as ToolSchemaSyncResult;
}

function purgeCalls(env: {
	MCP_SERVICE?: { fetch: ReturnType<typeof vi.fn> };
}) {
	return env.MCP_SERVICE?.fetch.mock.calls.length ?? 0;
}

function mcpService() {
	return {
		fetch: vi.fn(
			async () =>
				new Response(
					JSON.stringify({ ok: true, activationEpoch: "epoch-new" }),
				),
		),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDb.mockReturnValue({} as never);
	mocks.run.mockImplementation(async () => syncResult());
	mocks.pruneRetired.mockResolvedValue(0);
	mocks.publish.mockResolvedValue(undefined);
	mocks.snapshot.mockResolvedValue({ gatewaysChecked: 0, gatewaysChanged: 0 });
	mocks.migration.mockResolvedValue({ id: 1, name: "first/migration.sql" });
	mocks.planProjection.mockReturnValue({
		appId: "app-1",
		endpoints: endpoints(120),
		toolIds: Object.fromEntries(
			endpoints(120).map((path, index) => [path, `tool_${index}`]),
		),
	});
	// Until a test says otherwise every endpoint's hash differs, so the
	// incremental plan is the full plan.
	mocks.planIncremental.mockImplementation(
		async (_db: unknown, options: ToolSchemaSyncInput, adminAppId: string) => ({
			...mocks.planProjection(options, adminAppId),
			unchanged: 0,
			unsupported: [],
		}),
	);
	mocks.planRows.mockResolvedValue({
		appId: "app-1",
		toolIds: endpoints(120).map((_, index) => `tool_${index}`),
	});
});

describe("ToolSchemaSyncWorkflow cache purge", () => {
	it("prunes and publishes retired rows even with no incremental batches", async () => {
		mocks.planIncremental.mockResolvedValue({
			appId: "app-1",
			endpoints: [],
			toolIds: {},
		});
		mocks.pruneRetired.mockResolvedValue(2);
		const { step, executed } = engine();

		const report = await workflow().run(
			{ payload: { mode: "projection" } } as never,
			step as never,
		);

		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.pruneRetired).toHaveBeenCalledWith(expect.anything(), "app-1");
		expect(report).toMatchObject({ deleted: 2, planned: 2, total: 2 });
		expect(executed.indexOf("prune retired tool projections")).toBeLessThan(
			executed.indexOf("snapshot organization gateway tool contracts"),
		);
		expect(mocks.publish).toHaveBeenCalledOnce();
	});

	it("never purges when a batch fails, so a half-projected surface is not published", async () => {
		const env = { MCP_SERVICE: mcpService() };
		const { step, executed } = engine();
		let attempt = 0;
		mocks.run.mockImplementation(async () => {
			attempt++;
			if (attempt === 3) throw new Error("Worker exceeded memory limit");
			return syncResult({ planned: 10, updated: 10, inSync: 40 });
		});

		await expect(
			workflow(env as never).run(
				{ payload: { mode: "projection" } } as never,
				step as never,
			),
		).rejects.toThrow(/memory limit/);

		expect(purgeCalls(env)).toBe(0);
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();
		expect(executed).not.toContain("purge aggregate tool cache");
	});

	// The case the code comment used to claim was impossible. A per-endpoint
	// write failure is REPORTED, not raised, so the batch step returns normally
	// with `failed: N` and the instance never errors. Gating publish/purge on
	// `changed > 0` alone therefore announced a surface that was known to be
	// incomplete — and `stripUnknownTopLevelKeys` validates against that cached
	// schema, so publishing half a projection makes the gateway reject its own
	// successful responses.
	it("refuses to publish when a batch REPORTS failures without throwing", async () => {
		const env = { MCP_SERVICE: mcpService() };
		const { step, executed } = engine();
		let attempt = 0;
		mocks.run.mockImplementation(async () => {
			attempt++;
			// One batch writes successfully; another reports per-endpoint failures.
			return attempt === 2
				? syncResult({ planned: 50, failed: 50, inSync: 0 })
				: syncResult({ planned: 50, updated: 50, inSync: 0 });
		});

		// No throw — the run completes and reports.
		const result = await workflow(env as never).run(
			{ payload: { mode: "projection" } } as never,
			step as never,
		);

		expect(result.failed).toBeGreaterThan(0);
		// Changed rows exist, so the old `changed > 0` gate would have fired.
		expect(result.updated).toBeGreaterThan(0);
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();
		expect(purgeCalls(env)).toBe(0);
		expect(executed).not.toContain("purge aggregate tool cache");
		expect(executed).not.toContain("publish tool list changed");
	});

	it("does not purge a preview run", async () => {
		const env = { MCP_SERVICE: mcpService() };
		const { step } = engine();
		mocks.run.mockImplementation(async () =>
			syncResult({ apply: false, planned: 10 }),
		);
		await workflow(env as never).run(
			{ payload: { mode: "projection", apply: false } } as never,
			step as never,
		);
		expect(purgeCalls(env)).toBe(0);
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();
	});
});

describe("ToolSchemaSyncWorkflow release publication", () => {
	function releaseEnv() {
		const receipts = new Map<string, string>();
		return {
			GIT_SHA: "a".repeat(40),
			MCP_SERVICE: mcpService(),
			R2_BUCKET: {
				get: vi.fn(async (key: string) =>
					receipts.has(key) ? new Response(receipts.get(key)) : null,
				),
				put: vi.fn(async (key: string, value: string) => {
					receipts.set(key, value);
				}),
			},
		};
	}

	async function runRelease(env: ReturnType<typeof releaseEnv>, payload = {}) {
		return workflow(env as never).run(
			{ payload: { mode: "projection", ...payload } } as never,
			engine().step as never,
		);
	}

	it("activates a metadata migration with zero batches, then skips the published revision", async () => {
		mocks.planIncremental.mockResolvedValue({
			appId: "app-1",
			endpoints: [],
			toolIds: {},
			unchanged: 120,
		});
		const env = releaseEnv();
		await runRelease(env);
		await runRelease(env);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(purgeCalls(env)).toBe(1);
		expect(mocks.publish).toHaveBeenCalledTimes(1);
		expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(1);
		mocks.migration.mockResolvedValue({
			id: 2,
			name: "metadata-only/migration.sql",
		});
		await runRelease(env);
		expect(purgeCalls(env)).toBe(2);
		expect(mocks.publish).toHaveBeenCalledTimes(2);
		env.GIT_SHA = "b".repeat(40);
		await runRelease(env);
		expect(purgeCalls(env)).toBe(2);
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
			env.MCP_SERVICE.fetch.mockImplementationOnce(
				async () => new Response(JSON.stringify(body), { status }),
			);
			await expect(runRelease(env)).rejects.toThrow(
				"Tool metadata publication failed",
			);
			expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
			expect(mocks.publish).not.toHaveBeenCalled();
			await runRelease(env);
			expect(purgeCalls(env)).toBe(2);
			expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(1);
		},
	);

	it.each([{ apply: false }, { appId: "app-1" }])(
		"does not consume release publication for a scoped or preview run %j",
		async (payload) => {
			const env = releaseEnv();
			await runRelease(env, payload);
			expect(mocks.pruneRetired).not.toHaveBeenCalled();
			expect(mocks.migration).not.toHaveBeenCalled();
			expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
			expect(purgeCalls(env)).toBe(0);
		},
	);

	it("rejects a changed migration head before activation", async () => {
		const env = releaseEnv();
		await expect(
			workflow(env as never).run(
				{
					payload: {
						kind: "publish_tool_metadata",
						mode: "schema",
						apply: false,
						expectedMigration: { id: 2, name: "later/migration.sql" },
					},
				} as never,
				engine().step as never,
			),
		).rejects.toThrow("migration revision changed");
		expect(purgeCalls(env)).toBe(0);
		expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
	});

	it("refuses publication requests that could mutate schemas on an older worker", async () => {
		const env = releaseEnv();
		await expect(
			workflow(env as never).run(
				{
					payload: {
						kind: "publish_tool_metadata",
						mode: "schema",
						apply: true,
						expectedMigration: { id: 1, name: "first/migration.sql" },
					},
				} as never,
				engine().step as never,
			),
		).rejects.toThrow("Invalid migration publication request");
		expect(mocks.migration).not.toHaveBeenCalled();
		expect(mocks.run).not.toHaveBeenCalled();
	});

	it("does not reconcile a release after reported projection failures", async () => {
		const env = releaseEnv();
		mocks.run.mockResolvedValue(syncResult({ failed: 1, updated: 1 }));
		await runRelease(env);
		expect(mocks.migration).not.toHaveBeenCalled();
		expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
		expect(purgeCalls(env)).toBe(0);
	});

	// Ship triggers the release projection right after promotion. An instance
	// that still runs the previous Worker plans with the old contracts, finds
	// nothing changed and leaves the deployed contracts' schemas unsynced.
	it("plans a release projection only on the deployed release", async () => {
		const env = releaseEnv();
		const instance = workflow(env as never);
		const { step } = engine();
		const event = {
			payload: { mode: "projection", releaseSha: "b".repeat(40) },
		} as never;

		await expect(instance.run(event, step as never)).rejects.toThrow(
			/waits for release/,
		);
		expect(mocks.planIncremental).not.toHaveBeenCalled();
		expect(purgeCalls(env)).toBe(0);

		(instance as unknown as { env: CloudflareEnv }).env.GIT_SHA = "b".repeat(
			40,
		);
		await instance.run(event, step as never);
		expect(mocks.planIncremental).toHaveBeenCalledTimes(1);
		expect(mocks.run).toHaveBeenCalled();
	});

	// Overlapping Ships: a newer Ship deployed api before this instance's
	// release ever ran, so waiting for it could only fail this Ship.
	it.each([
		[
			"a version uploaded after the instance started",
			{ CF_VERSION_METADATA: { timestamp: "2026-12-16T14:10:00.000Z" } },
			undefined,
		],
		[
			"a descendant commit",
			{ RELEASE_REPOSITORY: "fictional/product" },
			{ status: "ahead", merge_base_commit: { sha: "b".repeat(40) } },
		],
	])("stops as superseded on %s", async (_name, extra, compare) => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify(compare ?? {})));
		const env = { ...releaseEnv(), ...extra };
		const report = await workflow(env as never).run(
			{
				payload: { mode: "projection", releaseSha: "b".repeat(40) },
				timestamp: new Date("2026-12-16T14:05:00.000Z"),
			} as never,
			engine().step as never,
		);
		expect(fetch).toHaveBeenCalledTimes(compare ? 1 : 0);
		fetch.mockRestore();
		expect(report).toMatchObject({ batchCount: 0, failed: 0 });
		expect(mocks.planIncremental).not.toHaveBeenCalled();
		expect(mocks.pruneRetired).not.toHaveBeenCalled();
		expect(purgeCalls(env)).toBe(0);
	});

	it("keeps waiting on the previous release", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					status: "behind",
					merge_base_commit: { sha: "a".repeat(40) },
				}),
			),
		);
		const env = {
			...releaseEnv(),
			RELEASE_REPOSITORY: "fictional/product",
			CF_VERSION_METADATA: { timestamp: "2026-12-16T14:00:00.000Z" },
		};
		await expect(
			workflow(env as never).run(
				{
					payload: { mode: "projection", releaseSha: "b".repeat(40) },
					timestamp: new Date("2026-12-16T14:05:00.000Z"),
				} as never,
				engine().step as never,
			),
		).rejects.toThrow(/waits for release/);
		fetch.mockRestore();
	});

	it("skips the remaining batches once a newer release replaces this one", async () => {
		const env = {
			...releaseEnv(),
			GIT_SHA: "b".repeat(40),
			CF_VERSION_METADATA: { timestamp: "2026-12-16T14:00:00.000Z" },
		};
		const instance = workflow(env as never);
		const live = (instance as unknown as { env: typeof env }).env;
		mocks.run.mockImplementationOnce(async () => {
			live.GIT_SHA = "c".repeat(40);
			live.CF_VERSION_METADATA = { timestamp: "2026-12-16T14:10:00.000Z" };
			return syncResult({ planned: 50, updated: 50, inSync: 0 });
		});
		const report = await instance.run(
			{
				payload: { mode: "projection", releaseSha: "b".repeat(40) },
				timestamp: new Date("2026-12-16T14:05:00.000Z"),
			} as never,
			engine().step as never,
		);
		expect(mocks.run).toHaveBeenCalledTimes(1);
		expect(report).toMatchObject({
			batchCount: 3,
			batchesCompleted: 3,
			total: 120,
			updated: 50,
			skipped: 70,
			failed: 0,
		});
		expect(mocks.pruneRetired).not.toHaveBeenCalled();
		expect(mocks.snapshot).not.toHaveBeenCalled();
		expect(purgeCalls(env)).toBe(0);
	});
});
