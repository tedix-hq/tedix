import assert from "node:assert/strict";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import type { ConfiguredObserverCallOptions } from "./observer-llm";

const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
let pushes = 0;
let fail = false;
let duringPush: (() => void) | undefined;
let remoteEntries: any[] = [];
mock.module("./workspace", () => ({
	utcDateSlug: (ts: number) => new Date(ts).toISOString().slice(0, 10),
	commitDailyLogEntries: async (_: unknown, opts: any) => {
		pushes++;
		const entries = opts.batches.flatMap((b: any) => b.entries);
		assert.ok(entries.length <= 50);
		duringPush?.();
		duringPush = undefined;
		remoteEntries.push(...entries);
		if (fail) throw new Error("lost push response");
		return {
			commitOid: "a".repeat(40),
			pushedRefs: {},
			acknowledgedRef: "refs/heads/main",
			fileCount: 1,
		};
	},
}));
mock.module("./artifacts-git-read", () => ({
	readFileFromRepo: async (
		_: unknown,
		_a: unknown,
		_n: unknown,
		_t: unknown,
		_s: unknown,
		path: string,
	) =>
		remoteEntries
			.filter((e) => path.includes(new Date(e.ts).toISOString().slice(0, 10)))
			.map(
				(e) =>
					`\n## ${new Date(e.ts).toISOString()}  ${e.role}  \`${e.turnId}\`\n\n${e.content.trim()}\n\n---\n`,
			)
			.join(""),
}));
const backgroundModel = "workers-ai/@cf/openai/gpt-oss-120b";
const catalogDefault = "azure-openai/catalog-default";
let backgroundModelRef: string | undefined = backgroundModel;
const digestCalls: ConfiguredObserverCallOptions[] = [];
mock.module("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: async () =>
		modelCatalogConfig(
			[modelCatalogEntry(catalogDefault), modelCatalogEntry(backgroundModel)],
			{ defaults: { kernelRouteModelRef: catalogDefault } },
		),
}));
mock.module("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: async (_db: unknown, orgId: string) => {
		assert.equal(orgId, "fixture-org");
		return { ...platformRunnerPolicy, backgroundModelRef };
	},
}));
mock.module("./observer-llm", () => ({
	observerCompletion: async (opts: ConfiguredObserverCallOptions) => {
		digestCalls.push(opts);
		return "## Knowledge Digest\n" + "retained knowledge ".repeat(4);
	},
}));
const {
	enqueueDailyLogPair,
	dailyLogHasWork,
	onDailyLogFlush,
	readDailyLogQueue,
	DAILY_LOG_QUEUE_CAP,
} = await import("./runtime-memory-daily-log");
const { onCompileBrainDigest } = await import("./runtime-memory-maintenance");
function fixture() {
	const rows = new Map<string, any>();
	const kv = {
		get: (k: string) => structuredClone(rows.get(k)),
		put: (k: string, v: any) => {
			rows.set(k, structuredClone(v));
		},
		delete: (k: string) => rows.delete(k),
		list: ({ prefix }: any) =>
			new Map(
				[...rows]
					.filter(([k]) => k.startsWith(prefix))
					.sort(([a], [b]) => a.localeCompare(b)),
			),
	};
	const host: any = {
		state: { pendingDailyEntries: [], tediId: "fixture", slug: "fixture" },
		ctx: {
			storage: {
				kv,
				transactionSync: (fn: any) => fn(),
				get: async (k: string) => kv.get(k),
				put: async (k: string, v: any) => kv.put(k, v),
				list: async ({ prefix, startAfter, limit }: any) =>
					new Map(
						[...rows]
							.filter(
								([k]) =>
									k.startsWith(prefix) && (!startAfter || k > startAfter),
							)
							.sort(([a], [b]) => a.localeCompare(b))
							.slice(0, limit),
					),
			},
		},
		env: { ARTIFACTS: {}, CF_ACCOUNT_ID: "example" },
		dailyLogWriteLock: Promise.resolve(),
		setState(v: any) {
			this.state = v;
		},
		assertChatTurnActive: async () => {},
		ensureIdentity: async () => {},
		admittedEffectPort: (v: any) => v,
		runtimeAdmission: () => null,
	};
	return {
		host,
		rows,
		enqueue(i: number) {
			enqueueDailyLogPair.call(
				host,
				{ ts: i * 2 + 1, role: "user", content: `question ${i}` },
				{ ts: i * 2 + 2, role: "assistant", content: `answer ${i}` } as any,
			);
		},
	};
}

{
	const { host } = fixture();
	host.state.orgId = "fixture-org";
	host.env.DB = {};
	host.env.AZURE_OBSERVER_DEPLOYMENT = "unused-azure-deployment";
	host.getPlatformClient = async () => ({
		getDomains: async () => new Map(),
		memorySearch: async () => ({
			results: ["a", "b", "c"].map((factId) => ({
				factId,
				fact: { summary: `A distinct fact: ${factId}` },
			})),
		}),
	});
	host.getBrainDigestStore = () => ({
		load: async () => null,
		save: async () => {},
	});
	host.tediAigMetadata = () => ({ orgId: "fixture-org" });
	let dispatchChecks = 0;
	host.observerBeforeDispatch = (runId: string) => {
		assert.equal(runId, "digest-run");
		return () => {
			dispatchChecks++;
		};
	};

	await onCompileBrainDigest.call(host, "digest-run");
	assert.equal(digestCalls[0]?.modelRef, backgroundModel);
	assert.equal(digestCalls[0]?.responseFormat, "text");
	assert.equal(host.brainDigest.factCount, 3);

	host.brainDigest = null;
	backgroundModelRef = undefined;
	await onCompileBrainDigest.call(host, "digest-run");
	assert.equal(digestCalls[1]?.modelRef, catalogDefault);

	backgroundModelRef = "workers-ai/@cf/example/unlisted";
	await assert.rejects(
		onCompileBrainDigest.call(host, "digest-run"),
		/No configured background model/,
	);
	assert.equal(dispatchChecks, 2);
	assert.equal(digestCalls.length, 2);
}

{
	const f = fixture();
	for (let i = 0; i < 750; i++) f.enqueue(i);
	const queue = readDailyLogQueue(f.host);
	assert.ok(queue.length <= DAILY_LOG_QUEUE_CAP);
	assert.equal(f.host.state.pendingDailyEntries.length, 0);
	assert.match(queue[0]!.entry.content, /folded|summary/i);
	const before = queue.length;
	duringPush = () => f.enqueue(9999);
	await onDailyLogFlush.call(f.host, "flush-1");
	assert.ok(readDailyLogQueue(f.host).length <= before - 50 + 2);
	assert.ok(
		readDailyLogQueue(f.host).some((r) => r.entry.content === "answer 9999"),
	);
	while (readDailyLogQueue(f.host).length)
		await onDailyLogFlush.call(f.host, `flush-${pushes + 1}`);
	assert.equal(readDailyLogQueue(f.host).length, 0);
}
{
	const f = fixture();
	f.enqueue(10000);
	fail = true;
	await assert.rejects(onDailyLogFlush.call(f.host, "lost"), /lost push/);
	assert.ok(f.rows.has("runtime-admission-artifacts-pending"));
	fail = false;
	f.enqueue(10001);
	await onDailyLogFlush.call(f.host, "next");
	assert.equal(readDailyLogQueue(f.host).length, 0);
	assert.equal(f.rows.has("runtime-admission-artifacts-pending"), false);
	assert.ok(f.rows.get("runtime-admission-artifacts:lost"));
}
{
	const f = fixture();
	f.host.state.pendingDailyEntries = Array.from({ length: 1240 }, (_, i) => ({
		ts: i,
		role: "user",
		content: "legacy",
		turnId: `legacy-${i}`,
	}));
	assert.ok(readDailyLogQueue(f.host).length <= DAILY_LOG_QUEUE_CAP);
	assert.deepEqual(f.host.state.pendingDailyEntries, []);
}
{
	const f = fixture();
	f.enqueue(20000);
	fail = true;
	await assert.rejects(
		onDailyLogFlush.call(f.host, "missing-remote"),
		/lost push/,
	);
	remoteEntries = [];
	fail = false;
	await onDailyLogFlush.call(f.host, "retry-missing");
	assert.equal(
		readDailyLogQueue(f.host).length,
		0,
		"remote absence retries the original batch",
	);
	f.enqueue(20001);
	const priorPushes = pushes;
	await onDailyLogFlush.call(f.host, "missing-remote");
	assert.equal(
		pushes,
		priorPushes,
		"an acknowledged original run never drains another batch",
	);
	assert.equal(readDailyLogQueue(f.host).length, 2);
}
{
	const f = fixture();
	const snapshot = Array.from({ length: 120 }, (_, i) => ({
		ts: i,
		role: "user" as const,
		content: `old push ${i}`,
		turnId: `old-${i}`,
	}));
	f.rows.set("runtime-admission-artifacts-pending", {
		runId: "legacy-push",
		snapshot,
		stage: "running",
	});
	remoteEntries = [];
	await assert.rejects(
		onDailyLogFlush.call(f.host, "legacy-push"),
		/reconciliation remains pending/,
	);
	assert.equal(
		f.rows.get("runtime-admission-artifacts-pending").snapshot.length,
		70,
	);
	await assert.rejects(
		onDailyLogFlush.call(f.host, "legacy-push"),
		/reconciliation remains pending/,
	);
	await onDailyLogFlush.call(f.host, "legacy-push");
	assert.equal(f.rows.has("runtime-admission-artifacts-pending"), false);
	assert.equal(
		remoteEntries.length,
		120,
		"legacy unbounded push is recovered in bounded chunks",
	);
}

{
	const { memoryDiagnostics } = await import("./runtime-diagnostics");
	const f = fixture();
	f.enqueue(30000);
	f.host.compiledDirectives = [{}];
	for (let i = 0; i < 125; i++)
		f.rows.set(`tedix:pi:maintenance:fire:${String(i).padStart(3, "0")}`, {
			stage: i % 2 ? "completed" : "uncertain",
		});
	const memory = await memoryDiagnostics(f.host);
	assert.deepEqual(memory, {
		pendingDailyEntries: 2,
		lastFlushAt: null,
		lastFlushError: null,
		compiledDirectives: 1,
		lastDirectiveCompileAt: null,
		uncertainMaintenanceFires: 63,
	});
}
{
	const { compileBrainDigest } = await import("./brain/brain-digest");
	const result = await compileBrainDigest(
		{
			getDomains: async () => new Map(),
			memorySearch: async () => ({
				results: Array.from({ length: 30 }, (_, i) => ({
					factId: `f${i}`,
					score: 1,
					fact: {
						summary: `fact ${i}`,
						content: "x".repeat(100000),
						confidence: 1,
					},
				})),
			}),
		} as any,
		{
			model: "fixture",
			llm: {
				chat: async (input: any) => {
					const chars = input.messages.reduce(
						(n: number, m: any) => n + m.content.length,
						0,
					);
					assert.ok(chars < 27000, `digest input bounded: ${chars}`);
					return {
						content: "## Knowledge Digest\n" + "bounded facts ".repeat(10),
					};
				},
			},
		},
	);
	assert.equal(result?.factCount, 30);
}

{
	const f = fixture();
	assert.equal(dailyLogHasWork(f.host), false);
	f.enqueue(30000);
	assert.equal(dailyLogHasWork(f.host), true);
	await onDailyLogFlush.call(f.host, "idle-check");
	assert.equal(dailyLogHasWork(f.host), false);
	f.rows.set("workflow-image-cleanup:pending", { completed: false });
	assert.equal(dailyLogHasWork(f.host), true);
	f.rows.set("workflow-image-cleanup:pending", { completed: true });
	assert.equal(dailyLogHasWork(f.host), false);
	f.rows.set("runtime-admission-artifacts-pending", { stage: "uncertain" });
	assert.equal(dailyLogHasWork(f.host), true);
}
