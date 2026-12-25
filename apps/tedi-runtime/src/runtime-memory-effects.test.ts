import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import {
	dailyLogArtifactPath,
	formatDailyLogEntry,
	utcDateSlug,
	type DailyLogArtifactBatch,
	type DailyLogArtifactEntry,
} from "./artifacts-contract";
import type { ConfiguredObserverCallOptions } from "./observer-llm";

const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
let pushFailure: "before-write" | "after-write" | undefined;
let duringPush: (() => void) | undefined;
let remoteEntries: DailyLogArtifactEntry[] = [];
mock.module("./workspace", () => ({
	utcDateSlug,
	commitDailyLogEntries: async (
		_: unknown,
		{ batches }: { batches: DailyLogArtifactBatch[] },
	) => {
		const entries = batches.flatMap((batch) => batch.entries);
		assert.ok(entries.length <= 50);
		duringPush?.();
		duringPush = undefined;
		if (pushFailure !== "before-write") remoteEntries.push(...entries);
		if (pushFailure) throw new Error("lost push response");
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
			.filter((entry) => path === dailyLogArtifactPath(utcDateSlug(entry.ts)))
			.map(formatDailyLogEntry)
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
	const rows = new Map<string, unknown>();
	const kv = {
		get: (k: string) => structuredClone(rows.get(k)),
		put: (k: string, v: unknown) => {
			rows.set(k, structuredClone(v));
		},
		delete: (k: string) => rows.delete(k),
		list: ({
			prefix,
			startAfter = "",
			limit,
		}: {
			prefix: string;
			startAfter?: string;
			limit?: number;
		}) =>
			new Map(
				[...rows]
					.filter(([k]) => k.startsWith(prefix) && k > startAfter)
					.sort(([a], [b]) => a.localeCompare(b))
					.slice(0, limit),
			),
	};
	const host: any = {
		state: { pendingDailyEntries: [], tediId: "fixture", slug: "fixture" },
		ctx: {
			storage: {
				kv,
				transactionSync: <T>(fn: () => T) => fn(),
				put: async (...args: Parameters<typeof kv.put>) => kv.put(...args),
				list: async (...args: Parameters<typeof kv.list>) => kv.list(...args),
			},
		},
		env: { ARTIFACTS: {}, CF_ACCOUNT_ID: "example" },
		dailyLogWriteLock: Promise.resolve(),
		setState(v: any) {
			this.state = v;
		},
		assertChatTurnActive: async () => {},
		ensureIdentity: async () => {},
		admittedEffectPort: <T>(v: T) => v,
		runtimeAdmission: () => null,
	};
	return {
		host,
		rows,
		enqueue(i: number) {
			enqueueDailyLogPair.call(
				host,
				{ ts: i * 2 + 1, role: "user", content: `question ${i}` },
				{ ts: i * 2 + 2, role: "assistant", content: `answer ${i}` },
			);
		},
	};
}

{
	const { host } = fixture();
	host.state.orgId = "fixture-org";
	host.env.DB = {};
	const oversizedContent = "x".repeat(100000);
	host.getPlatformClient = async () => ({
		getDomains: async () => new Map(),
		memorySearch: async () => ({
			results: Array.from({ length: 30 }, (_, i) => ({
				factId: `fact-${i}`,
				fact: { summary: `A distinct fact: ${i}`, content: oversizedContent },
			})),
		}),
	});
	let savedFactCount: number | undefined;
	host.getBrainDigestStore = () => ({
		load: async () => null,
		save: async (digest: { factCount: number }) => {
			savedFactCount = digest.factCount;
		},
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
	const call = digestCalls[0]!;
	assert.equal(call.responseFormat, "text");
	const promptChars = call.messages.reduce(
		(sum, message) => sum + message.content.length,
		0,
	);
	assert.ok(promptChars < 27000, `digest input bounded: ${promptChars}`);
	assert.equal(savedFactCount, 30);

	host.brainDigest = null;
	backgroundModelRef = undefined;
	await onCompileBrainDigest.call(host, "digest-run");

	backgroundModelRef = "workers-ai/@cf/example/unlisted";
	await assert.rejects(
		onCompileBrainDigest.call(host, "digest-run"),
		/No configured background model/,
	);
	assert.equal(dispatchChecks, 2);
	assert.deepEqual(
		digestCalls.map(({ modelRef }) => modelRef),
		[backgroundModel, catalogDefault],
	);
}

{
	const f = fixture();
	f.host.state.pendingDailyEntries = Array.from({ length: 1240 }, (_, i) => ({
		ts: i,
		role: "user",
		content: `legacy ${i}`,
		turnId: `legacy-${i}`,
	}));
	assert.equal(dailyLogHasWork(f.host), true);
	const queue = readDailyLogQueue(f.host);
	assert.ok(queue.length <= DAILY_LOG_QUEUE_CAP);
	assert.deepEqual(f.host.state.pendingDailyEntries, []);
	assert.match(queue[0]!.entry.content, /Daily log summary/);
	duringPush = () => {
		f.enqueue(9999);
		assert.ok(readDailyLogQueue(f.host).length <= DAILY_LOG_QUEUE_CAP);
	};
	await onDailyLogFlush.call(f.host, "flush-1");
	assert.deepEqual(
		readDailyLogQueue(f.host)
			.slice(-2)
			.map(({ entry }) => entry.content),
		["question 9999", "answer 9999"],
	);
}

for (const failure of ["before-write", "after-write"] as const) {
	const f = fixture();
	remoteEntries = [];
	f.enqueue(1);
	assert.equal(dailyLogHasWork(f.host), true);
	pushFailure = failure;
	await assert.rejects(onDailyLogFlush.call(f.host, "lost"), /lost push/);

	pushFailure = undefined;
	f.enqueue(2);
	await onDailyLogFlush.call(f.host, "recover");
	assert.equal(dailyLogHasWork(f.host), false);

	f.enqueue(3);
	assert.equal(await onDailyLogFlush.call(f.host, "lost"), null);
	assert.equal(readDailyLogQueue(f.host).length, 2);
	assert.deepEqual(
		remoteEntries.map(({ content }) => content),
		["question 1", "answer 1", "question 2", "answer 2"],
		`recovery after a failure ${failure} writes each entry once`,
	);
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
	assert.equal(dailyLogHasWork(f.host), true);
	remoteEntries = [];
	for (let attempt = 0; attempt < 2; attempt++)
		await assert.rejects(
			onDailyLogFlush.call(f.host, "legacy-push"),
			/reconciliation remains pending/,
		);
	await onDailyLogFlush.call(f.host, "legacy-push");
	assert.deepEqual(remoteEntries, snapshot);
	assert.equal(dailyLogHasWork(f.host), false);
}

{
	const { memoryDiagnostics } = await import("./runtime-diagnostics");
	const f = fixture();
	f.host.compiledDirectives = [];
	for (let i = 0; i < 125; i++)
		f.rows.set(`tedix:pi:maintenance:fire:${String(i).padStart(3, "0")}`, {
			stage: i % 2 ? "completed" : "uncertain",
		});
	assert.equal((await memoryDiagnostics(f.host)).uncertainMaintenanceFires, 63);
}

{
	const f = fixture();
	f.rows.set("workflow-image-cleanup:pending", { completed: false });
	assert.equal(dailyLogHasWork(f.host), true);
	f.rows.set("workflow-image-cleanup:pending", { completed: true });
	assert.equal(dailyLogHasWork(f.host), false);
}
