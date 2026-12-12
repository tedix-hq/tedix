import { apps } from "@tedix/db/schema/apps";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl, type tableDdl } from "@tedix/db/test/schema-ddl";
import {
	skillEntries,
	skillRunAdmissionDedup,
	skillRunArtifacts,
	skillRuns,
	skillUsageEvents,
	skillWorkflowSources,
} from "@tedix/db/schema/cognitive";
import { tediRationaleRecords } from "@tedix/db/schema/rationale-records";
import { loadPinnedFactoryContext } from "../src/factory-context";
import { Database } from "bun:sqlite";
import "./runner-shims.test";
import "./workflow-connection-recovery.test";
import "./workflow-timeline.test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import trajectoryMining from "../examples/trajectory-mining/scripts/workflow";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { recordArtifactOnceForRun } from "../src/artifact-immutability";
import {
	listWorkflowCallReceiptStorage,
	clearSkillRunRestartIntent,
	finalizeAbortedSkillRunRestart,
	getSkillRun,
	listNonTerminalRuns,
	loadSkillRunSnapshot,
	reconcileSkillRun,
	reserveSkillRunExecutionEpoch,
	resolveSkillWorkflowMcpGateway,
	touchSkillRunReconciled,
	updateSkillRunAfterControl,
} from "../src/db";
import {
	assertTenantRuntimeImports,
	loadSkillRuntime,
	DISPATCH_SHIM,
	skillRuntimeStubKey,
	TENANT_COMPATIBILITY_FLAGS,
	tenantWorkflowModuleSource,
} from "../src/runner";
import { type SkillRuntimeExportFactories } from "../src/runner-context";
import {
	FACTORY_WORK_DEFAULTS_SOURCE,
	MCP_COMPLETION_FAILURE_INSPECTOR_SOURCE,
	MCP_PROVIDER_CONFIRMATION_INSPECTOR_SOURCE,
} from "../src/runner-rpc";
import {
	SENSITIVE_WORKFLOW_ERROR_FACTORY_SOURCE,
	WORKFLOW_FETCH_GATE_FACTORY_SOURCE,
	WORKFLOW_FETCH_GATE_MODULE,
} from "../src/runner-sandbox";
import {
	claimImplicitWorkflowAdmission,
	deriveIdempotentRunId,
	isRecoverableAdmissionFailure,
	workflowAdmissionFingerprint,
	workflowAdmissionJsonEqual,
} from "../src/workflow-admission";
import {
	buildWorkflowApprovalEvent,
	claimWorkflowApprovalDecision,
	finalizeWorkflowApprovalDecision,
} from "../src/workflow-approval";
import { mapWorkflowEngineStatus } from "../src/workflow-engine-status";
import {
	buildWorkflowMcpCallIdentity,
	isWorkflowMcpCallContext,
} from "../src/workflow-identity";
import { encodeWorkflowArtifactPathSegment } from "../src/workflow-path";
import {
	abortAmbiguousWorkflowRestart,
	bindWorkflowRestartExecutionEpoch,
	claimWorkflowRestart,
	finalizeWorkflowRestart,
	fingerprintWorkflowError,
	fingerprintWorkflowOutput,
	hasWorkflowExecutionEpochStarted,
	recordWorkflowExecutionEpochOutcome,
	recordWorkflowExecutionEpochStarted,
	resolveAcceptedWorkflowRestart,
	WorkflowRestartConflictError,
	workflowRestartBarrierState,
} from "../src/workflow-restart";
import { assertWorkflowExecutionEpochRuntimePin } from "../src/workflow-runtime-pin";
import {
	buildOutboundProxyConfigVersion,
	buildWorkflowExecutionCompatibility,
	buildWorkflowLoaderConfigHash,
	outboundProxyConfig,
} from "../src/workflow-runtime-compatibility";
import {
	workflowSubmissionHasAbortIntent,
	workflowSubmissionOutcomeMatches,
} from "../src/workflow-submission";

assert.equal(mapWorkflowEngineStatus("waiting"), "running");
assert.equal(mapWorkflowEngineStatus("waitingForPause"), "paused");
assert.equal(mapWorkflowEngineStatus("terminated"), "canceled");
assert.equal(mapWorkflowEngineStatus("mystery"), null);

function createTestDatabase(...tables: Parameters<typeof tableDdl>[0][]) {
	const sqlite = new Database(":memory:");
	sqlite.exec(schemaDdl({ foreignKeys: false }, ...tables));
	return sqlite;
}

/** Receipt fences against a real D1 facade holding one active run. */
function createRestartReceiptDb() {
	const sqlite = createTestDatabase(skillRuns, skillRunArtifacts);
	sqlite
		.prepare(
			`INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, status, runtime_environment)
			 VALUES ('00000000-0000-4000-8000-000000000001', 'org', 'skill', 'tedi', 'instance', 'running', 'production')`,
		)
		.run();
	let beforeNextUpdate: (() => void) | null = null;
	const rows = {
		get(rowKey: string) {
			const row = sqlite
				.prepare(
					"SELECT content_inline AS contentInline, outcome FROM skill_run_artifacts WHERE run_id || ':' || path = ?",
				)
				.get(rowKey) as { contentInline: string; outcome: string } | null;
			return row ?? undefined;
		},
		set(rowKey: string, row: { contentInline: string; outcome: string }) {
			sqlite
				.prepare(
					"UPDATE skill_run_artifacts SET content_inline = ?, outcome = ? WHERE run_id || ':' || path = ?",
				)
				.run(row.contentInline, row.outcome, rowKey);
		},
	};
	return {
		sqlite,
		rows,
		beforeNextUpdate(callback: () => void) {
			beforeNextUpdate = callback;
		},
		db: createD1Facade(sqlite, {
			onPrepare(query) {
				if (!/^\s*UPDATE\s+"?skill_run_artifacts/i.test(query)) return;
				const callback = beforeNextUpdate;
				beforeNextUpdate = null;
				callback?.();
			},
		}),
	};
}

// Tenant aggregate routing is D1-canonical and organization-scoped. A tedi id
// from another tenant must never select that tenant's aggregate, while the
// configured aggregateTedis namespace wins over slug derivation.
{
	const sqlite = createTestDatabase(tedis, apps);
	const insertTedi = sqlite.prepare(
		"INSERT INTO tedis (id, organization_id, slug, name) VALUES (?, ?, ?, ?)",
	);
	insertTedi.run("worker-a", "org-a", "acme-operator", "Operator A");
	insertTedi.run("worker-b", "org-b", "other-operator", "Operator B");
	const insertApp = sqlite.prepare(
		"INSERT INTO apps (id, organization_id, slug, metadata, name) VALUES (?, ?, ?, ?, ?)",
	);
	const gatewayMetadata = (tediSlug: string, namespace: string): string =>
		JSON.stringify({
			mcpConfig: {
				authMode: "authenticated",
				codeMode: true,
				aggregateApps: [{ slug: "tedix" }],
				aggregateTedis: [{ slug: tediSlug, namespace }],
			},
		});
	insertApp.run(
		"app-a",
		"org-a",
		"acme-unified",
		gatewayMetadata("acme-operator", "operator"),
		"Aggregate A",
	);
	insertApp.run(
		"app-b",
		"org-b",
		"other-unified",
		gatewayMetadata("other-operator", "other_operator"),
		"Aggregate B",
	);
	// Looks similar but is not an authenticated Code Mode aggregate.
	insertApp.run(
		"app-decoy",
		"org-a",
		"decoy-unified",
		JSON.stringify({
			mcpConfig: {
				authMode: "authenticated",
				codeMode: false,
				aggregateApps: [{ slug: "tedix" }],
			},
		}),
		"Decoy",
	);

	assert.deepEqual(
		await resolveSkillWorkflowMcpGateway(
			createD1Facade(sqlite),
			"org-a",
			"worker-a",
		),
		{ slug: "acme-unified", tediNamespace: "operator" },
	);
	assert.equal(
		await resolveSkillWorkflowMcpGateway(
			createD1Facade(sqlite),
			"org-a",
			"worker-b",
		),
		null,
	);
	sqlite.close();
}

const baseContext = {
	stepName: "publish report",
	stepCount: 2,
	stepType: "do" as const,
	attempt: 1,
	phase: "run" as const,
	ordinal: 1,
};

// Stub Cloudflare's runtime classes so Bun can exercise the Worker routes and
// the registered workflow factory against SQLite.
const { mock } = await import("bun:test");
mock.module("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
}));
type CapturedSkillWorkflowFactory = (input: {
	env: unknown;
	metadata: unknown;
	ctx: { exports: unknown };
}) => Promise<unknown>;
let capturedSkillWorkflowFactory: CapturedSkillWorkflowFactory | null = null;
mock.module("@cloudflare/dynamic-workflows", () => ({
	DynamicWorkflowBinding: class {},
	createDynamicWorkflowEntrypoint: (factory: CapturedSkillWorkflowFactory) => {
		capturedSkillWorkflowFactory = factory;
		return class {};
	},
	wrapWorkflowBinding: (binding: unknown) => binding,
}));
await import("../src/skill-workflow");
if (!capturedSkillWorkflowFactory) {
	throw new Error("SkillWorkflow factory was not registered");
}
const skillWorkflowFactory = capturedSkillWorkflowFactory;
const { reconcileWorkflowAbortIntent } = await import("../src/reconciler");

const abortSubmission = {
	sourceKind: "skill_workflow",
	status: "running",
	abortRequestedAt: "2026-07-12T00:00:00.000Z",
	metadata: { workflowExecutionEpoch: 2 },
} as const;
assert.equal(workflowSubmissionHasAbortIntent(abortSubmission, 2), true);
assert.equal(workflowSubmissionHasAbortIntent(abortSubmission, 1), false);
assert.equal(
	workflowSubmissionHasAbortIntent(
		{ ...abortSubmission, status: "reserved" },
		2,
	),
	false,
);
assert.equal(
	workflowSubmissionHasAbortIntent(
		{ ...abortSubmission, sourceKind: "tedi_message" },
		2,
	),
	false,
);

for (const [initial, losesReply, expected] of [
	["running", false, "terminated"],
	["complete", false, "complete"],
	["unknown", true, "terminated"],
] as const) {
	let status: string = initial;
	let terminateCalls = 0;
	const result = await reconcileWorkflowAbortIntent({
		abortRequested: true,
		engine: { status },
		handle: {
			async terminate() {
				terminateCalls++;
				status = "terminated";
				if (losesReply) throw new Error("control response lost");
			},
			async status() {
				return { status };
			},
		},
	});
	assert.equal(terminateCalls, initial === "complete" ? 0 : 1, initial);
	assert.equal(result.terminationRequested, initial !== "complete", initial);
	assert.equal(result.engine.status, expected, initial);
}

// Every control route rejects a fenced run before its first engine mutation.
// Driven through the Worker's real fetch against one skill_runs row.
const { default: runtimeWorker } = await import("../src/index");
const { WORKFLOW_ADMISSION_CREATE_FAILED } =
	await import("../src/workflow-admission");
async function control(
	route: string,
	body: Record<string, unknown>,
	row: Record<string, string | number | null>,
) {
	const statements: string[] = [];
	const engine: string[] = [];
	const sqlite = createTestDatabase(skillRuns);
	const run = {
		id: "run-1",
		skill_id: "skill-1",
		tedi_id: "tedi-1",
		organization_id: "org-1",
		workflow_instance_id: "wf-1",
		execution_epoch: 1,
		restart_requested_at: null,
		restart_command_id: null,
		workflow_retired_at: null,
		runtime_environment: "production",
		status: "running",
		error: null,
		started_at: "2026-09-01T00:00:00.000Z",
		completed_at: null,
		paused_at: null,
		...row,
	};
	sqlite
		.prepare(
			`INSERT INTO skill_runs (${Object.keys(run).join(",")}) VALUES (${Object.keys(
				run,
			)
				.map(() => "?")
				.join(",")})`,
		)
		.run(...Object.values(run));
	const env = {
		PLATFORM_SERVICE_TOKEN: "service-token",
		ENVIRONMENT: "production",
		DB: createD1Facade(sqlite, {
			onPrepare: (sql) => {
				statements.push(sql.replace(/\s+/g, " ").trim());
			},
		}),
		WORKFLOWS: new Proxy(
			{},
			{
				get: (_target, method) => async () => {
					engine.push(String(method));
					throw new Error("engine touched");
				},
			},
		),
	};
	const response = await runtimeWorker.fetch!(
		new Request(`https://skill-runtime/${route}`, {
			method: "POST",
			headers: {
				Authorization: "Bearer service-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				runId: "run-1",
				expectedExecutionEpoch: 1,
				...body,
			}),
		}) as never,
		env as never,
		{ waitUntil() {}, passThroughOnException() {} } as never,
	);
	sqlite.close();
	return {
		status: response.status,
		body: (await response.json().catch(() => ({}))) as { error?: string },
		engine,
		writes: statements.filter((sql) => !/^SELECT/i.test(sql)),
	};
}
const fences = [
	[
		{
			restart_requested_at: "2026-09-01T00:01:00.000Z",
			restart_command_id: "r-1",
		},
		"workflow_restart_in_progress",
	],
	[
		{ status: "failed", error: `${WORKFLOW_ADMISSION_CREATE_FAILED}: pending` },
		"workflow_admission_pending",
	],
	[
		{ workflow_retired_at: "2026-09-01T00:02:00.000Z" },
		"workflow_instance_retired",
	],
	[{ error: "REVOKED: key rotated" }, "workflow_instance_retired"],
] as const;
const routeBodies: Record<string, Record<string, unknown>> = {
	pause: {},
	resume: {},
	cancel: {},
	approve: { approvalId: "approval-1" },
	reject: { approvalId: "approval-1" },
	event: { type: "content-approved" },
};
for (const [route, body] of Object.entries(routeBodies)) {
	for (const [row, error] of fences) {
		const result = await control(route, body, row);
		assert.equal(result.status, 409, `/${route} fences ${error}`);
		assert.equal(result.body.error, error);
		assert.deepEqual(result.engine, [], `/${route} must not touch the engine`);
		assert.deepEqual(
			result.writes,
			[],
			`/${route} must not write before the fence`,
		);
	}
}
// /restart reconciles its own intent, but never starts a new epoch while the
// initial admission is ambiguous.
{
	const restartBody = { restartId: "restart-2" };
	const ownIntent = await control("restart", restartBody, fences[0][0]);
	assert.notEqual(ownIntent.body.error, "workflow_restart_in_progress");
	const ambiguous = await control("restart", restartBody, fences[1][0]);
	assert.equal(ambiguous.status, 409);
	assert.equal(ambiguous.body.error, "workflow_admission_pending");
	assert.deepEqual(ambiguous.engine, []);
}

assert.equal(workflowSubmissionOutcomeMatches("settled", "completed"), true);
assert.equal(workflowSubmissionOutcomeMatches("failed", "completed"), false);
assert.equal(workflowSubmissionOutcomeMatches("failed", "failed"), true);
assert.equal(workflowSubmissionOutcomeMatches("canceled", "canceled"), true);

const loaderIdentity = {
	skillId: "skill-1",
	tediId: "tedi-1",
	runId: "00000000-0000-4000-8000-000000000001",
	executionEpoch: 0,
	loaderConfigHash: "a".repeat(64),
};

assert.notEqual(
	skillRuntimeStubKey(loaderIdentity),
	skillRuntimeStubKey({ ...loaderIdentity, loaderConfigHash: "b".repeat(64) }),
);
assert.notEqual(
	skillRuntimeStubKey(loaderIdentity),
	skillRuntimeStubKey({ ...loaderIdentity, runId: "another-run" }),
);
assert.doesNotThrow(() =>
	assertTenantRuntimeImports(
		'import { NonRetryableError } from "cloudflare:workflows"; export default {};',
	),
);
const runtimeProofSource = await Bun.file(
	new URL("../examples/runtime-proof/scripts/workflow.ts", import.meta.url),
).text();
assert.doesNotThrow(() => assertTenantRuntimeImports(runtimeProofSource));
// Exercise the actual mining asset with only its declared MCP capability.
// Missing REASON/network bindings make accidental inference dependencies fail.
const miningSource = await Bun.file(
	new URL("../examples/trajectory-mining/scripts/workflow.ts", import.meta.url),
).text();
assert.doesNotThrow(() => assertTenantRuntimeImports(miningSource));
const emptyMiningResult = {
	episodesExamined: 0,
	runsExamined: 0,
	patterns: [],
	proposed: [],
	skipped: [],
};
type MiningEnv = Parameters<typeof trajectoryMining.run>[2];
const miningCalls: unknown[] = [];
const miningEnv: MiningEnv = {
	__RUN_CONTEXT__: { tediId: "admitted-tedi" },
	MCP: {
		tedi: {
			mine_skill_candidates: async (input) => {
				miningCalls.push(input);
				return emptyMiningResult;
			},
		},
	},
};
const miningStep: Parameters<typeof trajectoryMining.run>[1] = {
	async do(_name, options, callback) {
		assert.equal(options.retries.limit, 1);
		return callback();
	},
};
const miningResponse = (response: unknown): MiningEnv => ({
	...miningEnv,
	MCP: { tedi: { mine_skill_candidates: async () => response } },
});
assert.equal(
	(await trajectoryMining.run({}, miningStep, miningEnv)).outcome,
	"observation",
);
assert.deepEqual(miningCalls, [
	{
		tediId: "admitted-tedi",
		windowDays: 14,
		minSupport: 3,
		maxProposals: 3,
		dryRun: true,
	},
]);
const proposalResult = { ...emptyMiningResult, proposed: [{ id: "draft-1" }] };
for (const payload of [
	{ tediId: "other-tedi" },
	{ windowDays: 0 },
	{ windowDays: 91 },
	{ minSupport: 2 },
	{ minSupport: 51 },
	{ maxProposals: 0 },
	{ maxProposals: 11 },
	{ maxProposals: 1.5 },
	{ dryRun: "false" },
	[],
]) {
	const before = miningCalls.length;
	await assert.rejects(() =>
		trajectoryMining.run({ payload }, miningStep, miningEnv),
	);
	assert.equal(
		miningCalls.length,
		before,
		"invalid input must fail before MCP",
	);
}
await assert.rejects(
	() =>
		trajectoryMining.run({}, miningStep, {
			...miningEnv,
			__RUN_CONTEXT__: { tediId: "" },
		}),
	/Admitted tedi identity/,
);
for (const response of [
	null,
	{ ok: false },
	{ ...emptyMiningResult, ok: false },
	{ ...emptyMiningResult, episodesExamined: -1 },
	{ ...emptyMiningResult, runsExamined: 0.5 },
	{ ...emptyMiningResult, patterns: null },
	{ ...emptyMiningResult, proposed: [{}] },
	...["failed", "canceled", "partial", "pending"].map((status) => ({
		...emptyMiningResult,
		completionEvidence: { status },
	})),
]) {
	await assert.rejects(() =>
		trajectoryMining.run({}, miningStep, miningResponse(response)),
	);
}
await assert.rejects(
	() => trajectoryMining.run({}, miningStep, miningResponse(proposalResult)),
	/Dry-run unexpectedly/,
);
await assert.rejects(
	() =>
		trajectoryMining.run(
			{ payload: { dryRun: false, maxProposals: 1 } },
			miningStep,
			miningResponse({
				...emptyMiningResult,
				proposed: [{ id: "draft-1" }, { id: "draft-2" }],
			}),
		),
	/proposal cap/,
);
for (const code of [
	'import/* tenant bypass */{ env }from"cloudflare:workers"; export default {};',
	'import { workflowCallContext } from "./workflow-context.js"; export default {};',
	'import/* comment */("./workflow-context.js"); export default {};',
	'String(import.meta.url); import("./" + "workflow-context.js"); export default {};',
	'import("./" + "workflow-context.js"); export default {};',
	String.raw`import "./workflow-\u0063ontext.js"; export default {};`,
	'export { env } from "cloudflare:workers"; export default {};',
]) {
	assert.throws(
		() => assertTenantRuntimeImports(code),
		/WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED/,
	);
}

type FetchGateContext = {
	enabled: boolean;
	phase: "run" | "rollback" | "other";
	pendingOperations: Set<unknown>;
};
type FetchGateFactory = (
	getActiveContext: () => FetchGateContext | undefined,
	platformFetch: (...args: unknown[]) => Promise<unknown>,
	createBlockedError: () => Error,
	createOperation: (callback: () => Promise<unknown>) => Promise<unknown>,
	trackOperation: (
		active: FetchGateContext,
		operation: Promise<unknown>,
	) => Promise<unknown>,
	rejectOperation: (error: Error) => Promise<never>,
	prepareRequestArgs?: (args: unknown[]) => unknown[],
	validateResponse?: (response: unknown) => unknown,
) => (...args: unknown[]) => Promise<unknown>;
const createWorkflowFetchGate = new Function(
	`"use strict"; ${WORKFLOW_FETCH_GATE_FACTORY_SOURCE}; return createWorkflowFetchGate;`,
)() as FetchGateFactory;
const fetchCallContext = new AsyncLocalStorage<FetchGateContext>();
const forwardedFetches: unknown[][] = [];
const createTestFetchOperation = (callback: () => Promise<unknown>) =>
	Promise.resolve().then(callback);
const trackTestFetchOperation = (
	active: FetchGateContext,
	operation: Promise<unknown>,
) => {
	active.pendingOperations.add(operation);
	void operation.then(
		() => active.pendingOperations.delete(operation),
		() => active.pendingOperations.delete(operation),
	);
	return operation;
};
const rejectTestFetchOperation = (error: Error) => Promise.reject(error);
const gatedFetch = createWorkflowFetchGate(
	() => fetchCallContext.getStore(),
	async (...args) => {
		forwardedFetches.push(args);
		return { ok: true, input: args[0] };
	},
	() => new Error("WORKFLOW_NETWORK_OUTSIDE_STEP"),
	createTestFetchOperation,
	trackTestFetchOperation,
	rejectTestFetchOperation,
);
await assert.rejects(
	() => gatedFetch("https://outside.example"),
	/WORKFLOW_NETWORK_OUTSIDE_STEP/,
);
assert.equal(forwardedFetches.length, 0);

const activeFetchContext: FetchGateContext = {
	enabled: true,
	phase: "run",
	pendingOperations: new Set(),
};
assert.deepEqual(
	await fetchCallContext.run(activeFetchContext, () =>
		gatedFetch("https://inside.example"),
	),
	{
		ok: true,
		input: "https://inside.example",
	},
);
assert.equal(forwardedFetches.length, 1);
activeFetchContext.enabled = false;
const aliasedFetch = gatedFetch;
await assert.rejects(
	() =>
		fetchCallContext.run(activeFetchContext, () =>
			aliasedFetch("https://floated.example"),
		),
	/WORKFLOW_NETWORK_OUTSIDE_STEP/,
);
await fetchCallContext.run(
	{ enabled: true, phase: "rollback", pendingOperations: new Set() },
	() => gatedFetch("https://rollback.example"),
);
assert.equal(forwardedFetches.length, 2);
await assert.rejects(
	() =>
		fetchCallContext.run(
			{ enabled: true, phase: "other", pendingOperations: new Set() },
			() => gatedFetch("https://other.example"),
		),
	/WORKFLOW_NETWORK_OUTSIDE_STEP/,
);

let releaseFloatedFetch: (() => void) | undefined;
const floatedGate = createWorkflowFetchGate(
	() => fetchCallContext.getStore(),
	() =>
		new Promise((resolve) => {
			releaseFloatedFetch = () => resolve({ ok: true });
		}),
	() => new Error("WORKFLOW_NETWORK_OUTSIDE_STEP"),
	createTestFetchOperation,
	trackTestFetchOperation,
	rejectTestFetchOperation,
);
const floatedContext: FetchGateContext = {
	enabled: true,
	phase: "run",
	pendingOperations: new Set(),
};
await fetchCallContext.run(floatedContext, async () => {
	const floated = floatedGate("https://floated-but-tracked.example");
	// Even when tenant code does not immediately await the request, the shared
	// context exposes it to the dispatch shim's drain before the step can close.
	assert.equal(floatedContext.pendingOperations.size, 1);
	await Promise.resolve();
	releaseFloatedFetch?.();
	await floated;
	await Promise.resolve();
	assert.equal(floatedContext.pendingOperations.size, 0);
});

const tenantModule = tenantWorkflowModuleSource(
	"globalThis.__tenantBodyEvaluated = true; export default {};",
);
assert.match(DISPATCH_SHIM, /BACKGROUND_ELIGIBILITY_REQUIRED/);
assert.match(DISPATCH_SHIM, /BACKGROUND_ELIGIBILITY_INVALID/);
assert.match(DISPATCH_SHIM, /BACKGROUND_INPUT_UNAVAILABLE/);
assert.match(DISPATCH_SHIM, /BACKGROUND_OUTCOME_REQUIRED/);
assert.ok(
	DISPATCH_SHIM.indexOf("await target.eligibility") <
		DISPATCH_SHIM.indexOf("await target.run"),
);
assert.match(DISPATCH_SHIM, /path: "background\/eligibility\.json"/);
assert.match(DISPATCH_SHIM, /path: "background\/outcome\.json"/);
assert.ok(
	tenantModule.indexOf("installWorkflowFetchGate();") <
		tenantModule.indexOf("globalThis.__tenantBodyEvaluated"),
);
assert.match(
	WORKFLOW_FETCH_GATE_MODULE,
	/apply\(nativeDefineProperty, NativeObject, \[globalThis, "fetch"/,
);
assert.match(DISPATCH_SHIM, /drainWorkflowOperations\(active\)/);
assert.match(
	DISPATCH_SHIM,
	/WORKFLOW_INVALID_EVENT_TYPE: event type must use 1-100 letters, digits, hyphens, or underscores/,
);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /WORKFLOW_CACHE_API_DISABLED/);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /WORKFLOW_WEBSOCKET_DISABLED/);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /\[globalThis, "WebSocket", \{/);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /hardenWorkflowPrimordials\(\)/);
assert.doesNotMatch(
	WORKFLOW_FETCH_GATE_MODULE,
	/NonRetryableError,\s*NonRetryableError\.prototype/,
);
assert.match(
	WORKFLOW_FETCH_GATE_MODULE,
	/NonRetryableError\.prototype, "name"/,
);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /WORKFLOW_EVENT_SOURCE_DISABLED/);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /WORKFLOW_BEACON_DISABLED/);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /BlockedWorkflowWebSocketPair/);
assert.match(
	WORKFLOW_FETCH_GATE_MODULE,
	/\[nativeNavigatorPrototype, "sendBeacon", \{/,
);
assert.match(
	WORKFLOW_FETCH_GATE_MODULE,
	/\[NativeWebSocket\.prototype, "constructor", \{/,
);
for (const authority of [
	"fetch",
	"WebSocket",
	"WebSocketPair",
	"EventSource",
]) {
	assert.match(
		WORKFLOW_FETCH_GATE_MODULE,
		new RegExp(`\\[nativeGlobalPrototype, "${authority}", \\{`),
	);
}
assert.match(WORKFLOW_FETCH_GATE_MODULE, /sec-websocket-key/);
assert.match(WORKFLOW_FETCH_GATE_MODULE, /response && response\.webSocket/);
assert.ok(TENANT_COMPATIBILITY_FLAGS.includes("disallow_eval_during_startup"));
assert.ok(TENANT_COMPATIBILITY_FLAGS.includes("disallow_importable_env"));
assert.match(DISPATCH_SHIM, /active\.sensitiveEvidence/);
assert.match(DISPATCH_SHIM, /redactedMcpEvidence\(\)/);
assert.match(DISPATCH_SHIM, /durationMs: undefined/);
class TestNonRetryableError extends Error {}
const createSensitiveWorkflowError = new Function(
	"NonRetryableError",
	"createWorkflowError",
	"apply",
	"nativeDefineProperty",
	"NativeObject",
	`${SENSITIVE_WORKFLOW_ERROR_FACTORY_SOURCE}; return createSensitiveWorkflowError;`,
)(
	TestNonRetryableError,
	(message: string) => new Error(message),
	Reflect.apply,
	Object.defineProperty,
	Object,
) as (error: Error) => Error & { code?: string };
const outwardSensitiveError = createSensitiveWorkflowError(
	new Error("provider-secret-token"),
);
assert.doesNotMatch(outwardSensitiveError.message, /provider-secret-token/);
assert.equal(outwardSensitiveError.code, "WORKFLOW_SENSITIVE_ERROR_REDACTED");
assert.equal(outwardSensitiveError.name, "SensitiveWorkflowStepError");
assert.equal(outwardSensitiveError instanceof TestNonRetryableError, false);
const rawNonRetryable = new TestNonRetryableError("provider-secret-token");
const outwardNonRetryable = createSensitiveWorkflowError(rawNonRetryable);
assert.doesNotMatch(outwardNonRetryable.message, /provider-secret-token/);
assert.equal(outwardNonRetryable.code, "WORKFLOW_SENSITIVE_ERROR_REDACTED");
assert.equal(outwardNonRetryable.name, "Error");
assert.ok(outwardNonRetryable instanceof TestNonRetryableError);
assert.match(DISPATCH_SHIM, /const meta = freezeWorkflowValue/);

assert.equal(
	encodeWorkflowArtifactPathSegment("hidden..step"),
	"x:hidden%2E%2Estep",
);
for (const name of [".", ".."]) {
	const segment = encodeWorkflowArtifactPathSegment(name);
	const url = new URL(
		`skill://demo/runs/run-1/epochs/0/steps/${segment}/1/attempts/1.json`,
	);
	assert.ok(
		url.pathname.includes(`/steps/${segment}/`),
		`${name} must survive WHATWG URL path canonicalization`,
	);
}
assert.throws(
	() => encodeWorkflowArtifactPathSegment("🧪".repeat(100)),
	/between 1 and 160/,
);
assert.throws(() => encodeWorkflowArtifactPathSegment(""), /between 1 and 160/);

const callIdentityInput = {
	runId: "00000000-0000-4000-8000-000000000001",
	executionEpoch: 0,
	namespace: "cms",
	method: "publish",
	context: baseContext,
};
const first = await buildWorkflowMcpCallIdentity(callIdentityInput);
const retry = await buildWorkflowMcpCallIdentity({
	...callIdentityInput,
	context: { ...baseContext, attempt: 2 },
});
assert.equal(first.stepId, retry.stepId);
assert.equal(first.idempotencyKey, retry.idempotencyKey);
assert.notEqual(first.callId, retry.callId);
const nextCall = await buildWorkflowMcpCallIdentity({
	...callIdentityInput,
	context: { ...baseContext, ordinal: 2 },
});
assert.notEqual(first.idempotencyKey, nextCall.idempotencyKey);
const restarted = await buildWorkflowMcpCallIdentity({
	...callIdentityInput,
	executionEpoch: 1,
});
assert.notEqual(first.stepId, restarted.stepId);
assert.notEqual(first.idempotencyKey, restarted.idempotencyKey);
assert.equal(isWorkflowMcpCallContext(baseContext), true);
assert.equal(isWorkflowMcpCallContext({ ...baseContext, ordinal: 0 }), false);
assert.equal(
	isWorkflowMcpCallContext({
		...baseContext,
		stepCount: Number.MAX_SAFE_INTEGER,
		attempt: Number.MAX_SAFE_INTEGER,
		ordinal: Number.MAX_SAFE_INTEGER,
	}),
	true,
);
for (const coordinate of ["stepCount", "attempt", "ordinal"] as const) {
	assert.equal(
		isWorkflowMcpCallContext({
			...baseContext,
			[coordinate]: Number.MAX_SAFE_INTEGER + 1,
		}),
		false,
	);
}

const deterministicRunId = await deriveIdempotentRunId({
	orgId: "org-1",
	skillId: "skill-1",
	tediId: "tedi-1",
	runtimeEnvironment: "production",
	idempotencyKey: "weekly-2026-07-11",
});
assert.equal(
	deterministicRunId,
	await deriveIdempotentRunId({
		orgId: "org-1",
		skillId: "skill-1",
		tediId: "tedi-1",
		runtimeEnvironment: "production",
		idempotencyKey: "weekly-2026-07-11",
	}),
);
assert.notEqual(
	deterministicRunId,
	await deriveIdempotentRunId({
		orgId: "org-1",
		skillId: "skill-1",
		tediId: "tedi-1",
		runtimeEnvironment: "development",
		idempotencyKey: "weekly-2026-07-11",
	}),
);
assert.match(
	deterministicRunId,
	/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
);
const implicitAdmissionIdentity = {
	orgId: "org-1",
	skillId: "skill-1",
	tediId: "tedi-1",
	runtimeEnvironment: "production" as const,
	skillRevision: 3,
	params: { nested: { b: 2, a: 1 }, mode: "proof" },
	workflowSource: "export default {}",
	skillDoc: "---",
	capabilityManifest: { network: false },
	workItemId: null,
	originTediRunId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const implicitAdmissionFingerprint = await workflowAdmissionFingerprint(
	implicitAdmissionIdentity,
);
assert.equal(
	implicitAdmissionFingerprint,
	await workflowAdmissionFingerprint({
		...implicitAdmissionIdentity,
		params: { mode: "proof", nested: { a: 1, b: 2 } },
	}),
);
assert.notEqual(
	implicitAdmissionFingerprint,
	await workflowAdmissionFingerprint({
		...implicitAdmissionIdentity,
		params: { mode: "publish", nested: { a: 1, b: 2 } },
	}),
);
assert.notEqual(
	implicitAdmissionFingerprint,
	await workflowAdmissionFingerprint({
		...implicitAdmissionIdentity,
		originTediRunId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	}),
);
assert.notEqual(
	implicitAdmissionFingerprint,
	await workflowAdmissionFingerprint({
		...implicitAdmissionIdentity,
		certification: true,
		createdBy: "user:owner",
	}),
);
assert.notEqual(
	await workflowAdmissionFingerprint({
		...implicitAdmissionIdentity,
		certification: true,
		createdBy: "user:owner",
	}),
	await workflowAdmissionFingerprint({
		...implicitAdmissionIdentity,
		certification: true,
		createdBy: "user:other",
	}),
);
// The store tests cover expiry, release, and pruning. Check that the admission
// wrapper returns the canonical run on a duplicate.
const implicitAdmissionDb = createD1Facade(
	createTestDatabase(skillRunAdmissionDedup),
);
const implicitClaim = {
	db: implicitAdmissionDb,
	fingerprint: implicitAdmissionFingerprint,
	candidateRunId: "run-a",
	now: new Date("2026-07-24T10:00:00.000Z"),
};
await claimImplicitWorkflowAdmission(implicitClaim);
assert.deepEqual(
	await claimImplicitWorkflowAdmission({
		...implicitClaim,
		candidateRunId: "run-b",
	}),
	{
		runId: "run-a",
		deduplicated: true,
		fingerprint: implicitAdmissionFingerprint,
		expiresAt: "2026-07-24T10:01:00.000Z",
	},
);
assert.equal(
	workflowAdmissionJsonEqual(
		{ mode: "proof", nested: { b: 2, a: 1 } },
		{ nested: { a: 1, b: 2 }, mode: "proof" },
	),
	true,
);
assert.equal(
	workflowAdmissionJsonEqual({ mode: "proof" }, { mode: "publish" }),
	false,
);
assert.equal(
	isRecoverableAdmissionFailure({
		status: "failed",
		error: "WORKFLOW_ADMISSION_CREATE_FAILED: transport unavailable",
		executionStarted: false,
	}),
	true,
);
assert.equal(
	isRecoverableAdmissionFailure({
		status: "failed",
		error: "workflow step failed",
		executionStarted: false,
	}),
	false,
);
assert.equal(
	isRecoverableAdmissionFailure({
		status: "failed",
		error: "WORKFLOW_ADMISSION_CREATE_FAILED: ambiguous",
		executionStarted: true,
	}),
	false,
);

const snapshotSqlite = createTestDatabase(skillRuns, skillWorkflowSources);
snapshotSqlite.exec(`
	WITH fixtures(id, retired_at, error) AS (VALUES
		('run-snapshot', NULL, NULL),
		('run-retired-snapshot', '2026-07-11T10:01:00.000Z', NULL),
		('run-legacy-revoked-snapshot', NULL, 'REVOKED: privacy cleanup'),
		('run-revoked-token-snapshot', NULL, 'REVOKED_TOKEN_REFRESH_FAILED')
	)
	INSERT INTO skill_runs (
		id, workflow_instance_id, skill_id, tedi_id, organization_id, params,
		execution_epoch, runtime_environment, workflow_retired_at, error,
		started_at, skill_slug, skill_revision, workflow_source, skill_doc, capability_manifest
	)
	SELECT id, id, 'skill-1', 'tedi-1', 'org-1', '{"mode":"proof"}', 2, 'production',
		retired_at, error, '2026-07-11T10:00:00.000Z', 'proof', 3,
		'export default {}', '---', '{"network":false}'
	FROM fixtures;
`);
const snapshotDb = createD1Facade(snapshotSqlite);
const pinnedSnapshot = await loadSkillRunSnapshot(snapshotDb, "run-snapshot");
assert.equal(pinnedSnapshot?.admittedAt, "2026-07-11T10:00:00.000Z");
assert.equal(pinnedSnapshot?.executionEpoch, 2);
assert.equal(pinnedSnapshot?.runtimeEnvironment, "production");
assert.deepEqual(pinnedSnapshot?.params, { mode: "proof" });
for (const runId of ["run-retired-snapshot", "run-legacy-revoked-snapshot"]) {
	assert.equal(await loadSkillRunSnapshot(snapshotDb, runId), null);
}
assert.ok(await loadSkillRunSnapshot(snapshotDb, "run-revoked-token-snapshot"));

const immutableArtifactSqlite = createTestDatabase(
	skillRuns,
	skillRunArtifacts,
);
immutableArtifactSqlite.exec(`
	WITH fixtures(id, restart_at) AS (VALUES
		('run-1', NULL),
		('run-revoked-token-collision', NULL),
		('run-abort-wins', NULL),
		('run-concurrent-abort', NULL),
		('run-start-wins', NULL),
		('run-open-restart', '2026-07-12T00:00:00.000Z'),
		('run-malformed-control', NULL)
	)
	INSERT INTO skill_runs (id, workflow_instance_id, organization_id, skill_id, tedi_id,
		runtime_environment, status, restart_requested_at)
	SELECT id, id, 'org-1', 'skill-1', 'tedi-1', 'production', 'completed', restart_at
	FROM fixtures;
`);
const immutableArtifactDb = createD1Facade(immutableArtifactSqlite);
const factoryContext = {
	workspaceId: "workspace",
	projectId: "project",
	objectiveId: "objective",
	blueprintRevisionId: "revision-1",
	ownerTediId: "owner",
	healthWorkItemId: null,
	output: null,
};
const firstFactory = await loadPinnedFactoryContext(
	immutableArtifactDb,
	"run-factory",
	async () => factoryContext,
);
assert.deepEqual(firstFactory, factoryContext);
assert.deepEqual(
	await loadPinnedFactoryContext(
		immutableArtifactDb,
		"run-factory",
		async () => {
			throw new Error("must not resolve on resume");
		},
	),
	firstFactory,
);
assert.equal(
	(
		await loadPinnedFactoryContext(
			immutableArtifactDb,
			"next-factory-run",
			async () => ({ ...factoryContext, blueprintRevisionId: "revision-2" }),
		)
	)?.blueprintRevisionId,
	"revision-2",
);
assert.equal(
	await loadPinnedFactoryContext(
		immutableArtifactDb,
		"unbound-factory-run",
		async () => null,
	),
	null,
);
assert.equal(
	await loadPinnedFactoryContext(
		immutableArtifactDb,
		"unbound-factory-run",
		async () => factoryContext,
	),
	null,
);
const factoryWorkDefaults = new Function(
	FACTORY_WORK_DEFAULTS_SOURCE + ";return factoryWorkDefaults;",
)();
const cycleRequest = {
	title: "Cycle",
	factoryCycle: {
		cycleKey: "today",
		templateKey: "review",
		sourceRefs: [{ uri: "source", revision: "v1" }],
	},
};
const originalRequest = structuredClone(cycleRequest);
assert.deepEqual(
	factoryWorkDefaults(
		"work",
		"create_work_items",
		cycleRequest,
		factoryContext,
	),
	{
		...cycleRequest,
		projectId: "project",
		objectiveId: "objective",
		factoryCycle: {
			...cycleRequest.factoryCycle,
			workspaceId: "workspace",
			blueprintRevisionId: "revision-1",
		},
	},
);
assert.deepEqual(cycleRequest, originalRequest);
const explicitFactory = {
	...cycleRequest,
	projectId: "explicit-project",
	objectiveId: "explicit-objective",
	factoryCycle: {
		...cycleRequest.factoryCycle,
		workspaceId: "explicit-workspace",
		blueprintRevisionId: "explicit-revision",
	},
};
assert.deepEqual(
	factoryWorkDefaults(
		"work",
		"create_work_items",
		explicitFactory,
		factoryContext,
	),
	explicitFactory,
);
assert.equal(
	factoryWorkDefaults("work", "create_work_items", cycleRequest, null),
	cycleRequest,
);
assert.equal(
	factoryWorkDefaults("work", "get_work_items", cycleRequest, factoryContext),
	cycleRequest,
);
assert.equal(
	factoryWorkDefaults("tedi", "work_item_create", cycleRequest, factoryContext)
		.projectId,
	"project",
);
assert.deepEqual(
	factoryWorkDefaults(
		"work",
		"create_work_items",
		{ title: "Ordinary work" },
		factoryContext,
	),
	{ title: "Ordinary work" },
);

immutableArtifactSqlite
	.prepare("UPDATE skill_runs SET status = 'running', error = ? WHERE id = ?")
	.run("REVOKED_TOKEN_REFRESH_FAILED", "run-revoked-token-collision");
await recordWorkflowExecutionEpochStarted({
	db: immutableArtifactDb,
	runId: "run-revoked-token-collision",
	executionEpoch: 0,
});
assert.equal(
	await hasWorkflowExecutionEpochStarted(
		immutableArtifactDb,
		"run-revoked-token-collision",
		0,
	),
	true,
);
const collisionApproval = await claimWorkflowApprovalDecision({
	db: immutableArtifactDb,
	runId: "run-revoked-token-collision",
	executionEpoch: 0,
	approvalId: "token-refresh-review",
	decision: "approved",
	payload: {},
});
assert.equal(collisionApproval.deduplicated, false);
const collisionRestart = await claimWorkflowRestart({
	db: immutableArtifactDb,
	runId: "run-revoked-token-collision",
	restartId: "token-refresh-retry",
});
assert.equal(collisionRestart.deduplicated, false);
const sealed = await recordArtifactOnceForRun(immutableArtifactDb, "run-1", {
	path: "inputs.json",
	value: { version: 1 },
});
// Sealed bytes are content-addressed at admission.
assert.equal(sealed.sha256, await sha256Hex('{"version":1}'));
assert.equal(sealed.divergent, false);
// A replay presenting the same bytes is a benign no-op, not drift.
const replayed = await recordArtifactOnceForRun(immutableArtifactDb, "run-1", {
	path: "inputs.json",
	value: { version: 1 },
});
assert.equal(replayed.divergent, false);
assert.equal(replayed.sha256, sealed.sha256);
// A replay presenting different bytes cannot rewrite history, and says so.
const originalArtifactWarn = console.warn;
const artifactWarnings: unknown[] = [];
console.warn = (...values: unknown[]) => artifactWarnings.push(...values);
let diverged: Awaited<ReturnType<typeof recordArtifactOnceForRun>>;
try {
	diverged = await recordArtifactOnceForRun(immutableArtifactDb, "run-1", {
		path: "inputs.json",
		value: { version: 2 },
	});
} finally {
	console.warn = originalArtifactWarn;
}
assert.equal(diverged.divergent, true);
assert.equal(diverged.sha256, sealed.sha256);
assert.deepEqual(artifactWarnings, [
	{
		component: "skill-runtime.warning",
		service: "skill-runtime",
		event: "artifact.immutable_divergence",
		runId: "run-1",
		message: "Skill runtime diagnostic",
	},
]);
assert.doesNotMatch(JSON.stringify(artifactWarnings), /inputs\.json/);
assert.doesNotMatch(
	JSON.stringify(artifactWarnings),
	new RegExp(sealed.sha256!),
);
const sealedRow = immutableArtifactSqlite
	.prepare(
		"SELECT content_inline, sha256 FROM skill_run_artifacts WHERE run_id = 'run-1' AND path = 'inputs.json'",
	)
	.get() as { content_inline: string; sha256: string };
assert.equal(sealedRow.content_inline, '{"version":1}');
// The persisted digest still verifies the persisted bytes.
assert.equal(sealedRow.sha256, await sha256Hex(sealedRow.content_inline));
const immutableObjects = new Map<string, string>();
const immutableBucket = {
	put: async (key: string, value: string) => {
		immutableObjects.set(key, value);
	},
	delete: async (key: string) => {
		immutableObjects.delete(key);
	},
} as unknown as R2Bucket;
const largeImmutable = await recordArtifactOnceForRun(
	immutableArtifactDb,
	"run-1",
	{ path: "inputs-large.json", value: "x".repeat(17_000) },
	immutableBucket,
);
await recordArtifactOnceForRun(
	immutableArtifactDb,
	"run-1",
	{ path: "inputs-large.json", value: "y".repeat(17_000) },
	immutableBucket,
);
assert.equal(largeImmutable.storage, "r2");
assert.equal(immutableObjects.size, 1);
// R2-spilled evidence is content-addressed too — the digest covers the bytes
// in the bucket, and D1 holds it even though D1 never stores the payload.
assert.equal(
	largeImmutable.sha256,
	await sha256Hex(JSON.stringify("x".repeat(17_000))),
);
assert.equal(
	(
		immutableArtifactSqlite
			.prepare(
				"SELECT sha256 FROM skill_run_artifacts WHERE run_id = 'run-1' AND path = 'inputs-large.json'",
			)
			.get() as { sha256: string }
	).sha256,
	largeImmutable.sha256,
);
assert.equal(
	immutableObjects.get(
		(
			immutableArtifactSqlite
				.prepare(
					"SELECT content_r2_key FROM skill_run_artifacts WHERE run_id = 'run-1' AND path = 'inputs-large.json'",
				)
				.get() as { content_r2_key: string }
		).content_r2_key,
	),
	JSON.stringify("x".repeat(17_000)),
);

// Inject failures around the real SQLite insert, including a lost commit reply.
for (const scenario of [
	"rollback",
	"delete-fails",
	"commit-then-throw",
	"delayed-commit",
	"readback-fails",
	"commit-readback-fails",
	"concurrent-winner",
	"concurrent-inline-winner",
	"ignored-insert",
	"inline-failure",
] as const) {
	const path = `fault-${scenario}.json`;
	const objects = new Map<string, string>([["unrelated", "keep"]]);
	const deleted: string[] = [];
	const insertError = new Error(`insert-${scenario}`);
	let uploadedKey: string | undefined;
	let reads = 0;
	let finishCommit: (() => Promise<unknown>) | undefined;
	const faultDb = {
		prepare: (query: string) => {
			const statement = immutableArtifactDb.prepare(query);
			return {
				bind: (...values: unknown[]) => {
					const bound = statement.bind(...values);
					return {
						raw: async () => {
							if (!/^insert/i.test(query)) {
								reads++;
								if (
									reads > 1 &&
									(scenario === "readback-fails" ||
										scenario === "commit-readback-fails")
								)
									throw new Error("readback unavailable");
								return bound.raw();
							}
							if (scenario === "delayed-commit")
								finishCommit = () => bound.raw();
							if (
								scenario === "commit-then-throw" ||
								scenario === "commit-readback-fails"
							) {
								await bound.raw();
							}
							if (
								scenario === "concurrent-winner" ||
								scenario === "concurrent-inline-winner" ||
								scenario === "ignored-insert" ||
								scenario === "delete-fails"
							) {
								const winnerKey =
									scenario === "concurrent-inline-winner"
										? null
										: `winner-${scenario}`;
								if (winnerKey) objects.set(winnerKey, '"winner"');
								immutableArtifactSqlite
									.prepare(`INSERT INTO skill_run_artifacts
									(id, run_id, path, content_inline, content_r2_key, size_bytes)
									VALUES (?, 'run-1', ?, ?, ?, 8)`)
									.run(
										`winner-${scenario}`,
										path,
										winnerKey ? null : '"winner"',
										winnerKey,
									);
								if (scenario === "ignored-insert") return bound.raw();
							}
							throw insertError;
						},
					};
				},
			};
		},
	} as unknown as D1Database;
	const bucket = {
		put: async (key: string, value: string) => {
			uploadedKey = key;
			objects.set(key, value);
		},
		delete: async (key: string) => {
			deleted.push(key);
			if (scenario === "delete-fails") throw new Error("delete unavailable");
			objects.delete(key);
		},
	} as unknown as R2Bucket;
	const write = recordArtifactOnceForRun(
		faultDb,
		"run-1",
		{ path, value: "incoming" },
		scenario === "inline-failure" ? undefined : bucket,
	);
	if (scenario === "ignored-insert") {
		assert.equal((await write).id, "winner-ignored-insert");
	} else {
		await assert.rejects(
			write,
			(error) => error instanceof Error && error.cause === insertError,
		);
	}
	const preserve =
		scenario === "rollback" ||
		scenario === "delayed-commit" ||
		scenario === "commit-then-throw" ||
		scenario === "readback-fails" ||
		scenario === "commit-readback-fails";
	assert.deepEqual(
		deleted,
		preserve || scenario === "inline-failure" ? [] : [uploadedKey],
		scenario,
	);
	assert.equal(objects.get("unrelated"), "keep");
	if (uploadedKey) {
		assert.equal(
			objects.has(uploadedKey),
			preserve || scenario === "delete-fails",
			scenario,
		);
	}
	if (scenario === "delayed-commit") {
		assert.equal(reads, 2);
		assert.ok(finishCommit);
		await finishCommit();
	}
	const row = await immutableArtifactDb
		.prepare(
			"SELECT id, content_inline, content_r2_key FROM skill_run_artifacts WHERE run_id = ? AND path = ?",
		)
		.bind("run-1", path)
		.first<{
			id: string;
			content_inline: string | null;
			content_r2_key: string | null;
		}>();
	if (row?.content_r2_key) {
		assert.ok(objects.has(row.content_r2_key), scenario);
	}
	if (scenario === "concurrent-inline-winner") {
		assert.equal(row?.content_inline, '"winner"');
	}
	if (
		scenario === "commit-then-throw" ||
		scenario === "delayed-commit" ||
		scenario === "commit-readback-fails"
	) {
		assert.equal(row?.content_r2_key, uploadedKey);
	}
}

const compatibilitySurface = {
	source: { workflowSha256: "1".repeat(64) },
	runtimeSurface: { bridgeCompatibilityVersion: "v1" },
};
const originalCredentialCompatibility =
	await buildWorkflowExecutionCompatibility({
		surface: compatibilitySurface,
		serviceToken: "original-service-token",
	});
const replayedCredentialCompatibility =
	await buildWorkflowExecutionCompatibility({
		surface: compatibilitySurface,
		serviceToken: "original-service-token",
	});
const rotatedCredentialCompatibility =
	await buildWorkflowExecutionCompatibility({
		surface: compatibilitySurface,
		serviceToken: "rotated-service-token",
	});
assert.deepEqual(
	replayedCredentialCompatibility,
	originalCredentialCompatibility,
);
assert.notEqual(
	rotatedCredentialCompatibility.executionCompatibilityHash,
	originalCredentialCompatibility.executionCompatibilityHash,
);
assert.notEqual(
	rotatedCredentialCompatibility.serviceTokenVersion,
	originalCredentialCompatibility.serviceTokenVersion,
);
assert.doesNotMatch(
	JSON.stringify(originalCredentialCompatibility),
	/original-service-token/,
);

// Every proxied value must version the Loader: rotating any credential or
// endpoint the network OutboundProxy receives selects a fresh Loader id.
{
	const proxyEnv = {
		GEMINI_API_KEY: "fictional-gemini",
		GOOGLE_SERVICE_ACCOUNT_KEY: '{"client_email":"a@example.test"}',
		VERTEX_VIDEO_ENDPOINT: "https://vertex.example.test/v1",
	};
	const loaderHashFor = async (env: Record<string, string>) =>
		buildWorkflowLoaderConfigHash({
			executionCompatibilityHash: "1".repeat(64),
			deployment: {
				workerVersionId: "worker-1",
				workerVersionTag: "production",
				workerVersionTimestamp: "2026-11-04T00:00:00.000Z",
			},
			secretVersions: {
				serviceToken: "2".repeat(64),
				outboundCredential: await buildOutboundProxyConfigVersion(
					outboundProxyConfig(env),
				),
			},
		});
	const baseline = await loaderHashFor(proxyEnv);
	assert.equal(await loaderHashFor({ ...proxyEnv }), baseline);
	for (const key of Object.keys(proxyEnv) as (keyof typeof proxyEnv)[]) {
		assert.notEqual(
			await loaderHashFor({ ...proxyEnv, [key]: `${proxyEnv[key]}-rotated` }),
			baseline,
			`${key} rotation must select a new Loader`,
		);
		const { [key]: _removed, ...withoutKey } = proxyEnv;
		assert.notEqual(
			await loaderHashFor(withoutKey),
			baseline,
			`${key} removal must select a new Loader`,
		);
	}
	const version = await buildOutboundProxyConfigVersion(
		outboundProxyConfig(proxyEnv),
	);
	for (const raw of Object.values(proxyEnv)) {
		assert.ok(!version.includes(raw));
	}

	// The Loader props come from the same config the hash versions, so a
	// proxied value cannot reach the Loader without being versioned.
	let outboundProps: Record<string, unknown> | null = null;
	let loaderFactory: (() => unknown) | null = null;
	const recordingExports = new Proxy(
		{},
		{
			get: (_target, name) => (options: { props: Record<string, unknown> }) => {
				if (name === "OutboundProxy") outboundProps = options.props;
				return {};
			},
		},
	);
	loadSkillRuntime(
		{
			...proxyEnv,
			PLATFORM_SERVICE_TOKEN: "fictional-service-token",
			LOADER: {
				get(_key: string, factory: () => unknown) {
					loaderFactory = factory;
					return { getEntrypoint: () => ({}) };
				},
			},
		} as never,
		{
			...loaderIdentity,
			orgId: "org-fictional",
			code: "export default {};",
			manifest: { network: true, rationale: { mode: "off" } },
		} as never,
		recordingExports as never,
	);
	assert.ok(loaderFactory);
	(loaderFactory as () => unknown)();
	assert.ok(outboundProps);
	const {
		organizationId: _org,
		tediId: _tedi,
		runId: _run,
		workItemId: _workItem,
		...proxiedConfig
	} = outboundProps as Record<string, unknown>;
	// orgId, tediId and runId are already in the Loader key; workItemId is
	// fixed by the admitted run snapshot.
	assert.deepEqual(proxiedConfig, outboundProxyConfig(proxyEnv));
}

// Exercise the real static factory twice. A rotated token must fail at the
// runtime pin before the Loader can compile tenant code or expose a dispatcher.
{
	const factorySqlite = createTestDatabase(
		skillRuns,
		skillRunArtifacts,
		skillWorkflowSources,
		tedis,
		apps,
	);
	const pinnedManifest = {
		mcp: {},
		network: false,
		rationale: { mode: "off" },
		expectedAnnotations: { destructive: false, readOnly: false },
		grounding: { required: false, minCausalScore: 1, enforce: "warn" },
		schedule: null,
		reliability: null,
		reason: { enabled: false, maxCalls: null },
	};
	factorySqlite
		.prepare(
			`INSERT INTO skill_runs (
				id, workflow_instance_id, skill_id, tedi_id, organization_id, params, execution_epoch,
				runtime_environment, started_at, skill_slug, skill_revision,
				workflow_source, skill_doc, capability_manifest
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"run-factory-token-rotation",
			"workflow-factory-token-rotation",
			"skill-1",
			"tedi-1",
			"org-1",
			"{}",
			0,
			"production",
			"2026-07-12T00:00:00.000Z",
			"factory-token-rotation",
			1,
			"export default { async run() { return null; } };",
			"---",
			JSON.stringify(pinnedManifest),
		);
	factorySqlite
		.prepare(
			`INSERT INTO skill_run_artifacts (
				id, run_id, path, size_bytes, content_inline, sha256
			) VALUES (?, ?, 'factory/context.json', 4, 'null', ?)`,
		)
		.run(
			"factory-context-pin",
			"run-factory-token-rotation",
			await sha256Hex("null"),
		);
	factorySqlite
		.prepare(
			"INSERT INTO tedis (id, organization_id, slug, name) VALUES (?, ?, ?, ?)",
		)
		.run("tedi-1", "org-1", "operator", "Operator");
	factorySqlite
		.prepare(
			"INSERT INTO apps (id, organization_id, slug, metadata, name) VALUES (?, ?, ?, ?, ?)",
		)
		.run("firecrawl", "org-1", "firecrawl", null, "Firecrawl");
	factorySqlite
		.prepare(
			"INSERT INTO apps (id, organization_id, slug, metadata, name) VALUES (?, ?, ?, ?, ?)",
		)
		.run(
			"aggregate",
			"org-1",
			"org-unified",
			JSON.stringify({
				mcpConfig: {
					authMode: "authenticated",
					codeMode: true,
					aggregateApps: [{ slug: "tedix" }],
					aggregateTedis: [{ slug: "operator", namespace: "operator" }],
				},
			}),
			"Aggregate",
		);
	const factoryDb = createD1Facade(factorySqlite);
	let loaderCalls = 0;
	const loader = {
		get(_key: string, getCode: () => unknown) {
			loaderCalls++;
			getCode();
			return {
				getEntrypoint: () => ({ run: async () => null }),
			};
		},
	} as unknown as WorkerLoader;
	const bridgeFactories = new Proxy(
		{},
		{ get: () => () => ({}) },
	) as SkillRuntimeExportFactories;
	const factoryInput = (serviceToken: string, workerVersionId: string) => ({
		env: {
			LOADER: loader,
			DB: factoryDb,
			SKILL_ARTIFACTS: {} as R2Bucket,
			VIDEO_BUCKET: {} as R2Bucket,
			MCP_SERVICE: {} as Fetcher,
			PLATFORM_SERVICE_TOKEN: serviceToken,
			WORKER_VERSION: {
				id: workerVersionId,
				tag: "production",
				timestamp: "2026-07-12T00:00:00.000Z",
			},
			ENVIRONMENT: "production" as const,
		},
		metadata: {
			skillId: "skill-1",
			tediId: "tedi-1",
			orgId: "org-1",
			runId: "run-factory-token-rotation",
		},
		ctx: { exports: bridgeFactories },
	});
	await skillWorkflowFactory(
		factoryInput("original-service-token", "worker-original"),
	);
	assert.equal(loaderCalls, 1);
	await assert.rejects(
		skillWorkflowFactory(
			factoryInput("rotated-service-token", "worker-rotated"),
		),
		/WORKFLOW_RUNTIME_DRIFT_BLOCKED/,
	);
	assert.equal(loaderCalls, 1);
	factorySqlite.close();
}

const runtimePin = {
	executionEpoch: 0,
	provenance: {
		source: {
			workflowSha256: "1".repeat(64),
			skillDocSha256: "2".repeat(64),
			skillRevision: 7,
			skillSlug: "runtime-pin-proof",
		},
		runtime: {
			workerVersionId: "worker-v1",
			workerVersionTag: "production",
			workerVersionTimestamp: "2026-07-13T00:00:00.000Z",
			executionCompatibilityHash:
				originalCredentialCompatibility.executionCompatibilityHash,
			dispatchShimVersion: "v1",
			compatibilityDate: "2026-06-11",
			dynamicWorkflowsVersion: "0.1.1",
			loaderConfigHash: "a".repeat(64),
			tenantCpuMs: 60_000,
			tenantSubRequests: 1_000,
		},
	},
};
const pinRuntime = (
	executionEpoch: number,
	runtime: typeof runtimePin.provenance.runtime = runtimePin.provenance.runtime,
) =>
	assertWorkflowExecutionEpochRuntimePin({
		db: immutableArtifactDb,
		runId: "run-1",
		pin: { executionEpoch, provenance: { ...runtimePin.provenance, runtime } },
	});

await pinRuntime(0);
await pinRuntime(0); // Same-runtime factory re-entry is a benign replay.
// A deploy may change the Loader config without changing execution compatibility.
await pinRuntime(0, {
	...runtimePin.provenance.runtime,
	workerVersionId: "worker-v2",
	loaderConfigHash: "b".repeat(64),
});
const rotatedRuntime = {
	...runtimePin.provenance.runtime,
	workerVersionId: "worker-v3",
	executionCompatibilityHash:
		rotatedCredentialCompatibility.executionCompatibilityHash,
	loaderConfigHash: "d".repeat(64),
};
await assert.rejects(
	pinRuntime(0, rotatedRuntime),
	/WORKFLOW_RUNTIME_DRIFT_BLOCKED: execution epoch 0 is pinned to execution surface.*restart the workflow/,
);
const {
	executionCompatibilityHash: _removedExecutionCompatibilityHash,
	...loaderOnlyRuntime
} = runtimePin.provenance.runtime;
await assert.rejects(
	pinRuntime(2, loaderOnlyRuntime as typeof runtimePin.provenance.runtime),
	/WORKFLOW_RUNTIME_PIN_UNREADABLE: run run-1 has an invalid runtime pin at epochs\/2\/runtime-pin.json/,
);
const runtimeEvidence = immutableArtifactSqlite
	.prepare(
		`SELECT path, outcome, sha256, content_inline FROM skill_run_artifacts
		 WHERE run_id = 'run-1'
		   AND (path = 'epochs/0/runtime-pin.json'
		     OR path LIKE 'epochs/0/runtime-compatible/%'
		     OR path LIKE 'epochs/0/runtime-drift/%')
		 ORDER BY path`,
	)
	.all() as Array<{
	path: string;
	outcome: string;
	sha256: string;
	content_inline: string;
}>;
assert.deepEqual(
	runtimeEvidence.map(({ path, outcome }) => ({ path, outcome })),
	[
		{
			path: `epochs/0/runtime-compatible/${"b".repeat(64)}.json`,
			outcome: "success",
		},
		{
			path: `epochs/0/runtime-drift/${"d".repeat(64)}.json`,
			outcome: "failure",
		},
		{ path: "epochs/0/runtime-pin.json", outcome: "success" },
	],
);
for (const artifact of runtimeEvidence) {
	assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
}
// Only a deliberate restart may use the rotated credential.
await pinRuntime(1, rotatedRuntime);

await recordWorkflowExecutionEpochStarted({
	db: immutableArtifactDb,
	runId: "run-1",
	executionEpoch: 1,
});
assert.equal(
	await hasWorkflowExecutionEpochStarted(immutableArtifactDb, "run-1", 1),
	true,
);
await recordWorkflowExecutionEpochOutcome({
	db: immutableArtifactDb,
	runId: "run-1",
	executionEpoch: 1,
	outcome: "completed",
	terminalFingerprint: "completed-fingerprint",
});
const epochEvidence = immutableArtifactSqlite
	.prepare(
		`SELECT content_inline, sha256 FROM skill_run_artifacts
		 WHERE run_id = 'run-1'
		   AND path IN ('epochs/1/started.json', 'epochs/1/completed.json')`,
	)
	.all() as Array<{ content_inline: string; sha256: string }>;
assert.equal(epochEvidence.length, 2);
for (const { content_inline, sha256 } of epochEvidence) {
	assert.equal(sha256, await sha256Hex(content_inline));
}
// Started and terminal evidence are independent. A late static-factory replay
// repairs a missing start record even if the catch path already wrote a
// terminal fence.
await recordWorkflowExecutionEpochOutcome({
	db: immutableArtifactDb,
	runId: "run-1",
	executionEpoch: 2,
	outcome: "failed",
	terminalFingerprint: "factory-failure",
});
await recordWorkflowExecutionEpochStarted({
	db: immutableArtifactDb,
	runId: "run-1",
	executionEpoch: 2,
});
assert.equal(
	await hasWorkflowExecutionEpochStarted(immutableArtifactDb, "run-1", 2),
	true,
);

async function recordRestartReceipt(
	request: Parameters<typeof claimWorkflowRestart>[0],
	status: "unknown" | "rejected",
	executionEpoch: number,
) {
	const { db, runId } = request;
	const { path, pendingContent } = await claimWorkflowRestart(request);
	const bound = await bindWorkflowRestartExecutionEpoch({
		db,
		runId,
		path,
		pendingContent,
		executionEpoch,
	});
	await finalizeWorkflowRestart({
		...request,
		path,
		pendingContent: bound,
		result: { status, executionEpoch },
	});
	return path;
}

// The abort receipt and epoch-start evidence are a two-sided SQLite lock. If
// the operator abort commits first, the static factory cannot enter tenant
// code for that epoch.
const abortWinsRequest = {
	db: immutableArtifactDb,
	runId: "run-abort-wins",
	restartId: "restart-abort-wins",
};
await recordRestartReceipt(abortWinsRequest, "unknown", 8);
await abortAmbiguousWorkflowRestart({
	...abortWinsRequest,
	executionEpoch: 8,
	reason: "verified epoch never started",
});
immutableArtifactSqlite
	.prepare(
		`UPDATE skill_runs
		    SET execution_epoch = 8,
		        restart_requested_at = '2026-07-12T00:00:00.000Z',
		        restart_command_id = ?
		  WHERE id = ?`,
	)
	.run(abortWinsRequest.restartId, abortWinsRequest.runId);
assert.equal(
	await finalizeAbortedSkillRunRestart(
		immutableArtifactDb,
		abortWinsRequest.runId,
		8,
		abortWinsRequest.restartId,
	),
	true,
);
await assert.rejects(
	recordWorkflowExecutionEpochStarted({
		db: immutableArtifactDb,
		runId: abortWinsRequest.runId,
		executionEpoch: 8,
	}),
	/WORKFLOW_INSTANCE_RETIRED/,
);
assert.equal(
	await hasWorkflowExecutionEpochStarted(
		immutableArtifactDb,
		abortWinsRequest.runId,
		8,
	),
	false,
);
await assert.rejects(
	claimWorkflowRestart({
		db: immutableArtifactDb,
		runId: abortWinsRequest.runId,
		restartId: "restart-after-operator-abort",
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /permanently retired/);
		return true;
	},
);
assert.equal(
	(
		immutableArtifactSqlite
			.prepare(
				`SELECT COUNT(*) AS count FROM skill_run_artifacts
			 WHERE run_id = ? AND path LIKE 'controls/restarts/%'`,
			)
			.get(abortWinsRequest.runId) as { count: number }
	).count,
	1,
);
await assert.rejects(
	recordWorkflowExecutionEpochStarted({
		db: immutableArtifactDb,
		runId: abortWinsRequest.runId,
		executionEpoch: 9,
	}),
	/WORKFLOW_INSTANCE_RETIRED/,
);
assert.equal(
	await hasWorkflowExecutionEpochStarted(
		immutableArtifactDb,
		abortWinsRequest.runId,
		9,
	),
	false,
);
assert.ok(
	(
		immutableArtifactSqlite
			.prepare("SELECT workflow_retired_at FROM skill_runs WHERE id = ?")
			.get(abortWinsRequest.runId) as { workflow_retired_at: string | null }
	).workflow_retired_at,
);
immutableArtifactSqlite
	.prepare("DELETE FROM skill_run_artifacts WHERE run_id = ?")
	.run(abortWinsRequest.runId);
await assert.rejects(
	claimWorkflowRestart({
		db: immutableArtifactDb,
		runId: abortWinsRequest.runId,
		restartId: "restart-after-artifact-revocation",
	}),
	/permanently retired/,
);
await assert.rejects(
	recordWorkflowExecutionEpochStarted({
		db: immutableArtifactDb,
		runId: abortWinsRequest.runId,
		executionEpoch: 10,
	}),
	/WORKFLOW_INSTANCE_RETIRED/,
);
await assert.rejects(
	recordWorkflowExecutionEpochOutcome({
		db: immutableArtifactDb,
		runId: abortWinsRequest.runId,
		executionEpoch: 10,
		outcome: "failed",
		terminalFingerprint: "must-not-regrow-after-revoke",
	}),
	/WORKFLOW_INSTANCE_RETIRED/,
);
for (const decision of ["approved", "rejected"] as const) {
	await assert.rejects(
		claimWorkflowApprovalDecision({
			db: immutableArtifactDb,
			runId: abortWinsRequest.runId,
			executionEpoch: 8,
			approvalId: `approval-after-revoke-${decision}`,
			decision,
			payload: {},
		}),
		/permanently retired/,
	);
}
assert.equal(
	(
		immutableArtifactSqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM skill_run_artifacts WHERE run_id = ?",
			)
			.get(abortWinsRequest.runId) as { count: number }
	).count,
	0,
);
await assert.rejects(
	claimWorkflowRestart({
		db: immutableArtifactDb,
		runId: "run-open-restart",
		restartId: "restart-must-not-pass-open-intent",
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /another restart intent is open/);
		return true;
	},
);
assert.equal(
	(
		immutableArtifactSqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM skill_run_artifacts WHERE run_id = 'run-open-restart'",
			)
			.get() as { count: number }
	).count,
	0,
);

// Identical concurrent operator aborts collapse to one CAS winner and one
// deduplicated re-read, with a single durable resolution.
const concurrentAbortRequest = {
	db: immutableArtifactDb,
	runId: "run-concurrent-abort",
	restartId: "restart-concurrent-abort",
};
await recordRestartReceipt(concurrentAbortRequest, "unknown", 10);
const concurrentAborts = await Promise.all([
	abortAmbiguousWorkflowRestart({
		...concurrentAbortRequest,
		executionEpoch: 10,
		reason: "same operator resolution",
	}),
	abortAmbiguousWorkflowRestart({
		...concurrentAbortRequest,
		executionEpoch: 10,
		reason: "same operator resolution",
	}),
]);
assert.deepEqual(concurrentAborts.map((result) => result.deduplicated).sort(), [
	false,
	true,
]);

// In the opposite interleaving, the start INSERT executes while abort is
// between its receipt read and CAS update. The start wins and the abort cannot
// overwrite it, proving both states cannot commit for the same epoch.
const startWinsRequest = {
	db: immutableArtifactDb,
	runId: "run-start-wins",
	restartId: "restart-start-wins",
};
const startWinsPath = await recordRestartReceipt(
	startWinsRequest,
	"unknown",
	9,
);
const [abortRace, startRace] = await Promise.allSettled([
	abortAmbiguousWorkflowRestart({
		...startWinsRequest,
		executionEpoch: 9,
		reason: "raced the static factory",
	}),
	recordWorkflowExecutionEpochStarted({
		db: immutableArtifactDb,
		runId: startWinsRequest.runId,
		executionEpoch: 9,
	}),
]);
assert.equal(startRace.status, "fulfilled");
assert.equal(abortRace.status, "rejected");
if (abortRace.status === "rejected") {
	assert.ok(abortRace.reason instanceof WorkflowRestartConflictError);
}
assert.equal(
	await hasWorkflowExecutionEpochStarted(
		immutableArtifactDb,
		startWinsRequest.runId,
		9,
	),
	true,
);
const startWinsReceipt = immutableArtifactSqlite
	.prepare(
		"SELECT content_inline, outcome FROM skill_run_artifacts WHERE run_id = ? AND path = ?",
	)
	.get(startWinsRequest.runId, startWinsPath) as {
	content_inline: string;
	outcome: string;
};
assert.equal(JSON.parse(startWinsReceipt.content_inline).status, "unknown");
assert.equal(startWinsReceipt.outcome, "pending");

// Malformed legacy control content must not make JSON inspection abort the
// start INSERT for an unrelated, valid epoch.
immutableArtifactSqlite
	.prepare(
		`INSERT INTO skill_run_artifacts
		 (id, run_id, path, content_inline, outcome)
		 VALUES (?, ?, ?, ?, 'pending')`,
	)
	.run(
		"malformed-control",
		"run-malformed-control",
		"controls/restarts/malformed.json",
		"not-json",
	);
await recordWorkflowExecutionEpochStarted({
	db: immutableArtifactDb,
	runId: "run-malformed-control",
	executionEpoch: 11,
});
assert.equal(
	await hasWorkflowExecutionEpochStarted(
		immutableArtifactDb,
		"run-malformed-control",
		11,
	),
	true,
);

const reconcileScanSqlite = createTestDatabase(skillRuns);
reconcileScanSqlite.exec(`
	INSERT INTO skill_runs
		(id, workflow_instance_id, organization_id, skill_id, tedi_id, params,
		 status, error, execution_epoch, restart_requested_at, restart_command_id,
		 runtime_environment, last_reconciled_at, started_at)
	VALUES
		('prod-old', 'wf-prod-old', 'org-1', 'skill-1', 'tedi-1', '{}', 'running', NULL, 0, NULL, NULL, 'production', NULL, '2026-07-11T00:00:00.000Z'),
		('stage-run', 'wf-stage', 'org-1', 'skill-1', 'tedi-1', '{}', 'running', NULL, 0, NULL, NULL, 'staging', NULL, '2026-07-11T00:00:30.000Z'),
		('prod-run', 'wf-prod', 'org-1', 'skill-1', 'tedi-1', '{}', 'queued', NULL, 0, NULL, NULL, 'production', NULL, '2026-07-11T00:01:00.000Z'),
		('prod-marker-collision', 'wf-marker-collision', 'org-1', 'skill-1', 'tedi-1', '{}', 'running', 'REVOKED_TOKEN_REFRESH_FAILED', 0, NULL, NULL, 'production', NULL, '2026-07-11T00:01:30.000Z'),
		('prod-admission', 'wf-admission', 'org-1', 'skill-1', 'tedi-1', '{}', 'failed', 'WORKFLOW_ADMISSION_CREATE_FAILED: timeout', 0, NULL, NULL, 'production', NULL, '2026-07-11T00:02:00.000Z'),
		('prod-done', 'wf-done', 'org-1', 'skill-1', 'tedi-1', '{}', 'completed', NULL, 0, NULL, NULL, 'production', NULL, '2026-07-11T00:03:00.000Z');
`);
const reconcileScanDb = createD1Facade(reconcileScanSqlite);
assert.equal(
	(await getSkillRun(reconcileScanDb, "prod-run", "production"))?.runId,
	"prod-run",
);
assert.equal(
	await getSkillRun(reconcileScanDb, "stage-run", "production"),
	null,
);
const productionScan = await listNonTerminalRuns(
	reconcileScanDb,
	"production",
	10,
);
assert.deepEqual(
	productionScan.map((row) => row.runId),
	["prod-old", "prod-run", "prod-marker-collision", "prod-admission"],
);
assert.equal(productionScan.at(-1)?.admissionRecovery, true);
assert.deepEqual(
	(await listNonTerminalRuns(reconcileScanDb, "staging", 10)).map(
		(row) => row.runId,
	),
	["stage-run"],
);
assert.equal(productionScan[0]?.startedAt, "2026-07-11T00:00:00.000Z");
{
	const { isWorkflowInstanceMissing, runIsOlderThan } =
		await import("../src/reconciler");
	// A run whose engine instance vanished (for example after a platform move)
	// is ended instead of being skipped forever.
	assert.equal(
		isWorkflowInstanceMissing(new Error("instance.not_found")),
		true,
	);
	assert.equal(
		isWorkflowInstanceMissing(new Error("Instance not found")),
		true,
	);
	assert.equal(isWorkflowInstanceMissing(new Error("network timeout")), false);
	const now = Date.parse("2026-07-12T01:00:00.000Z");
	const day = 24 * 60 * 60 * 1000;
	assert.equal(runIsOlderThan("2026-07-11T00:00:00.000Z", day, now), true);
	assert.equal(runIsOlderThan("2026-07-11 00:30:00", day, now), true);
	assert.equal(runIsOlderThan("2026-07-11T12:00:00.000Z", day, now), false);
	assert.equal(runIsOlderThan(null, day, now), false);
}
await touchSkillRunReconciled(reconcileScanDb, "prod-old", 0);
assert.equal(
	(await listNonTerminalRuns(reconcileScanDb, "production", 1))[0]?.runId,
	"prod-run",
);

const lifecycleSqlite = createTestDatabase(
	skillRuns,
	skillRunArtifacts,
	skillEntries,
	skillUsageEvents,
	tediRationaleRecords,
);
lifecycleSqlite.exec(`
	WITH fixtures(id, status, result, error, cost_summary, started_at, completed_at) AS (VALUES
		('run-cas', 'completed', '{"old":true}', NULL, NULL, '2026-07-11T00:00:00.000Z', '2026-07-11T00:00:01.000Z'),
		('run-stale-active', 'running', NULL, NULL, NULL, '2026-07-10T00:00:00.000Z', NULL),
		('run-revoked-token-collision', 'failed', NULL, 'REVOKED_TOKEN_REFRESH_FAILED', NULL, '2026-07-10T00:00:00.000Z', NULL),
		('run-abort-terminal', 'completed', '{"old":true}', NULL, '{"schemaVersion":1}', '2026-07-09T00:00:00.000Z', '2026-07-09T00:00:01.000Z'),
		('run-rationale-failure', 'running', NULL, NULL, NULL, '2026-07-11T00:00:02.000Z', NULL),
		('run-admission-recovery', 'failed', NULL, 'WORKFLOW_ADMISSION_CREATE_FAILED: timeout', NULL, '2026-07-11T00:00:02.000Z', NULL)
	)
	INSERT INTO skill_runs (id, workflow_instance_id, organization_id, skill_id, tedi_id,
		runtime_environment, status, result, error, cost_summary, started_at, completed_at)
	SELECT id, id, 'org-1', 'skill-1', 'tedi-1', 'production',
		status, result, error, cost_summary, started_at, completed_at
	FROM fixtures;
	INSERT INTO tedi_rationale_records
		(id, run_id, evidence, outcome, outcome_status, proof_ref, completed_at, tedi_id, org_id, action, rationale, created_at)
	VALUES (
		'dispatch-rationale', 'run-rationale-failure',
		'{"kind":"skill_workflow_dispatch"}',
		'Workflow run created.', 'success',
		'{"kind":"run","ref":"run-rationale-failure"}',
		'2026-07-11T00:00:02.000Z', 'tedi-1', 'org-1', 'dispatch', 'fixture rationale', '2026-07-11T00:00:02.000Z'
	);
	INSERT INTO tedi_rationale_records
		(id, run_id, evidence, tedi_id, org_id, action, rationale, created_at)
	VALUES
		('workflow-receipt-rationale', 'run-rationale-failure', '{"kind":"workflow_receipt"}', 'tedi-1', 'org-1', 'dispatch', 'fixture rationale', '2026-07-11T00:00:02.000Z'),
		('completed-workflow-receipt-rationale', 'run-admission-recovery', '{"kind":"workflow_receipt"}', 'tedi-1', 'org-1', 'dispatch', 'fixture rationale', '2026-07-11T00:00:02.000Z');
	INSERT INTO skill_run_artifacts
		(id, run_id, path, content_inline, attempt, outcome)
	VALUES
		('call-attempt-1', 'run-rationale-failure',
		 'epochs/0/steps/read/1/attempts/1/calls/main/1.json',
		 '{"kind":"workflow_mcp_call","status":"succeeded","namespace":"home","method":"read_home_run_set","idempotencyKey":"logical-read"}',
		 1, 'success'),
		('call-attempt-2', 'run-rationale-failure',
		 'epochs/0/steps/read/1/attempts/2/calls/main/1.json',
		 '{"kind":"workflow_mcp_call","status":"succeeded","namespace":"home","method":"read_home_run_set","idempotencyKey":"logical-read"}',
		 2, 'success');
`);
const lifecycleDb = createD1Facade(lifecycleSqlite);
assert.equal(
	await reconcileSkillRun(lifecycleDb, "run-rationale-failure", {
		status: "failed",
		error: "NonRetryableError: fixture failed",
	}),
	true,
);
const failureRationales = lifecycleSqlite
	.prepare(`SELECT outcome_status AS outcomeStatus, outcome, tool_call_refs AS toolCallRefs, proof_ref AS proofRef
		FROM tedi_rationale_records WHERE run_id = 'run-rationale-failure'`)
	.all() as {
	outcomeStatus: string;
	outcome: string;
	toolCallRefs: string;
	proofRef: string | null;
}[];
assert.equal(failureRationales.length, 2);
for (const row of failureRationales) {
	assert.equal(row.outcomeStatus, "failure");
	assert.match(row.outcome, /NonRetryableError/);
	assert.deepEqual(JSON.parse(row.toolCallRefs), [
		"run-rationale-failure:step:0:0:home.read_home_run_set",
	]);
	assert.equal(row.proofRef, null);
}
assert.equal(
	await updateSkillRunAfterControl(
		lifecycleDb,
		"run-admission-recovery",
		"running",
		{ restart: true, requireAdmissionMarker: true },
	),
	true,
);
assert.equal(
	(
		lifecycleSqlite
			.prepare(
				"SELECT started_at FROM skill_runs WHERE id = 'run-admission-recovery'",
			)
			.get() as { started_at: string }
	).started_at,
	"2026-07-11T00:00:02.000Z",
);
assert.equal(
	await reconcileSkillRun(lifecycleDb, "run-admission-recovery", {
		status: "completed",
		result: { ok: true },
		error: null,
	}),
	true,
);
const recoveredAdmission = lifecycleSqlite
	.prepare(
		"SELECT status, result, error, completed_at FROM skill_runs WHERE id = 'run-admission-recovery'",
	)
	.get() as {
	status: string;
	result: string;
	error: string | null;
	completed_at: string | null;
};
assert.equal(recoveredAdmission.status, "completed");
assert.equal(recoveredAdmission.result, '{"ok":true}');
assert.equal(recoveredAdmission.error, null);
assert.ok(recoveredAdmission.completed_at);
const completedWorkflowReceipt = lifecycleSqlite
	.prepare(
		"SELECT outcome_status AS outcomeStatus, proof_ref AS proofRef FROM tedi_rationale_records WHERE id = 'completed-workflow-receipt-rationale'",
	)
	.get() as { outcomeStatus: string; proofRef: string };
assert.equal(completedWorkflowReceipt.outcomeStatus, "partial");
assert.deepEqual(JSON.parse(completedWorkflowReceipt.proofRef), {
	kind: "run",
	ref: "run-admission-recovery",
});
// A late concurrent admission recovery may not reset terminal truth after
// another observer already completed the recovered execution.
assert.equal(
	await updateSkillRunAfterControl(
		lifecycleDb,
		"run-admission-recovery",
		"running",
		{ restart: true, requireAdmissionMarker: true },
	),
	false,
);
assert.equal(
	await reserveSkillRunExecutionEpoch(lifecycleDb, "run-cas", 0, "restart-1"),
	1,
);
assert.equal(
	await reserveSkillRunExecutionEpoch(
		lifecycleDb,
		"run-revoked-token-collision",
		0,
		"restart-token-refresh",
	),
	1,
);
assert.equal(
	await reserveSkillRunExecutionEpoch(lifecycleDb, "run-cas", 0, "restart-2"),
	null,
);
assert.equal(
	(
		lifecycleSqlite
			.prepare("SELECT restart_command_id FROM skill_runs WHERE id = 'run-cas'")
			.get() as { restart_command_id: string }
	).restart_command_id,
	"restart-1",
);
assert.equal(
	await updateSkillRunAfterControl(lifecycleDb, "run-cas", "queued", {
		restart: true,
		expectedExecutionEpoch: 1,
		requireRestartIntent: true,
	}),
	true,
);
const firstRestartStartedAt = (
	lifecycleSqlite
		.prepare("SELECT started_at FROM skill_runs WHERE id = 'run-cas'")
		.get() as { started_at: string }
).started_at;
assert.notEqual(firstRestartStartedAt, "2026-07-11T00:00:00.000Z");
assert.equal(
	await updateSkillRunAfterControl(lifecycleDb, "run-cas", "queued", {
		restart: true,
		expectedExecutionEpoch: 1,
		requireRestartIntent: true,
	}),
	true,
);
assert.equal(
	(
		lifecycleSqlite
			.prepare("SELECT started_at FROM skill_runs WHERE id = 'run-cas'")
			.get() as { started_at: string }
	).started_at,
	firstRestartStartedAt,
);
assert.equal(await clearSkillRunRestartIntent(lifecycleDb, "run-cas", 1), true);

// Abort clears a provisional active restart as well as a terminal run's old
// result and cost, even when the queued projection never ran.
const intentTime = lifecycleSqlite.query<{ at: string | null }, [string]>(
	"SELECT restart_requested_at AS at FROM skill_runs WHERE id = ?",
);
const startedTime = lifecycleSqlite.query<{ at: string | null }, [string]>(
	"SELECT started_at AS at FROM skill_runs WHERE id = ?",
);
const abortedRun = lifecycleSqlite.query<
	Record<string, string | null>,
	[string]
>(
	`SELECT status, result, error, cost_summary, started_at, completed_at,
		paused_at, restart_requested_at, restart_command_id FROM skill_runs WHERE id = ?`,
);
for (const [runId, restartId, projectQueued] of [
	["run-stale-active", "restart-stale-active", true],
	["run-abort-terminal", "restart-abort-terminal", false],
] as const) {
	assert.equal(
		await reserveSkillRunExecutionEpoch(lifecycleDb, runId, 0, restartId),
		1,
	);
	const intent = intentTime.get(runId);
	assert.ok(intent?.at);
	if (projectQueued) {
		for (let attempt = 0; attempt < 2; attempt++) {
			assert.equal(
				await updateSkillRunAfterControl(lifecycleDb, runId, "queued", {
					restart: true,
					expectedExecutionEpoch: 1,
					requireRestartIntent: true,
				}),
				true,
			);
			assert.deepEqual(startedTime.get(runId), intent);
		}
	}
	assert.equal(
		await finalizeAbortedSkillRunRestart(lifecycleDb, runId, 1, restartId),
		true,
	);
	const row = abortedRun.get(runId);
	assert.ok(row, runId);
	const { completed_at, ...projection } = row;
	assert.ok(completed_at, runId);
	assert.deepEqual(
		projection,
		{
			status: "canceled",
			started_at: intent.at,
			result: null,
			error: null,
			cost_summary: null,
			paused_at: null,
			restart_requested_at: null,
			restart_command_id: null,
		},
		runId,
	);
	assert.equal(
		await finalizeAbortedSkillRunRestart(lifecycleDb, runId, 1, restartId),
		false,
	);
}
assert.equal(
	await reconcileSkillRun(lifecycleDb, "run-cas", {
		status: "completed",
		result: { epoch: 1 },
		expectedExecutionEpoch: 1,
	}),
	true,
);
// A stale same-epoch read/control may never regress terminal truth.
assert.equal(
	await reconcileSkillRun(lifecycleDb, "run-cas", {
		status: "running",
		expectedExecutionEpoch: 1,
	}),
	false,
);
assert.equal(
	await updateSkillRunAfterControl(lifecycleDb, "run-cas", "queued", {
		expectedExecutionEpoch: 1,
	}),
	false,
);
// The restart handler's late provisional reset must not erase a completion
// after the reconciler has released the intent fence.
assert.equal(
	await updateSkillRunAfterControl(lifecycleDb, "run-cas", "queued", {
		restart: true,
		expectedExecutionEpoch: 1,
		requireRestartIntent: true,
	}),
	false,
);
assert.equal(
	await reserveSkillRunExecutionEpoch(lifecycleDb, "run-cas", 1, "restart-2"),
	2,
);
assert.equal(
	await reconcileSkillRun(lifecycleDb, "run-cas", {
		status: "failed",
		error: "stale epoch one poll",
		expectedExecutionEpoch: 1,
	}),
	false,
);
const lifecycleRow = lifecycleSqlite
	.prepare(
		"SELECT execution_epoch, status, result, error, restart_command_id FROM skill_runs WHERE id = 'run-cas'",
	)
	.get() as {
	execution_epoch: number;
	status: string;
	result: string;
	error: string | null;
	restart_command_id: string;
};
assert.equal(lifecycleRow.execution_epoch, 2);
assert.equal(lifecycleRow.status, "completed");
assert.deepEqual(JSON.parse(lifecycleRow.result), { epoch: 1 });
assert.equal(lifecycleRow.error, null);
assert.equal(lifecycleRow.restart_command_id, "restart-2");

assert.deepEqual(
	buildWorkflowApprovalEvent({
		approved: false,
		reason: "needs sources",
		approvalId: "approval-1",
		metadata: { reviewer: "operator" },
	}),
	{
		type: "approval",
		payload: {
			approved: false,
			reason: "needs sources",
			metadata: { reviewer: "operator", approvalId: "approval-1" },
		},
	},
);

const approvalStore = createRestartReceiptDb();
const approvalRequest = {
	db: approvalStore.db,
	runId: "00000000-0000-4000-8000-000000000001",
	executionEpoch: 0,
	approvalId: "publish/approval 1",
	decision: "approved" as const,
	reason: "sources verified",
	payload: { reviewer: "operator", score: 1 },
};
const approvalClaim = await claimWorkflowApprovalDecision(approvalRequest);
assert.equal(
	approvalClaim.path,
	"epochs/0/controls/approvals/x:publish%2Fapproval%201.json",
);
await assert.rejects(
	claimWorkflowApprovalDecision({
		...approvalRequest,
		payload: { ...approvalRequest.payload, score: 2 },
	}),
	/different decision, reason, or payload/,
);
assert.ok(approvalClaim.pendingContent);
await finalizeWorkflowApprovalDecision({
	...approvalRequest,
	path: approvalClaim.path,
	requestDigest: approvalClaim.requestDigest,
	pendingContent: approvalClaim.pendingContent,
	delivered: true,
});
assert.equal(
	(
		await claimWorkflowApprovalDecision({
			...approvalRequest,
			payload: { score: 1, reviewer: "operator" },
		})
	).deduplicated,
	true,
);
approvalStore.sqlite.exec("UPDATE skill_runs SET execution_epoch = 1");
assert.equal(
	(
		await claimWorkflowApprovalDecision({
			...approvalRequest,
			executionEpoch: 1,
		})
	).deduplicated,
	false,
);

const restartStore = createRestartReceiptDb();
const restartRequest = {
	db: restartStore.db,
	runId: "00000000-0000-4000-8000-000000000001",
	restartId: "operator/restart 1",
	from: { name: "publish", count: 2, type: "do" as const },
};
const restartClaim = await claimWorkflowRestart(restartRequest);
assert.equal(
	restartClaim.path,
	"controls/restarts/x:operator%2Frestart%201.json",
);
await assert.rejects(
	claimWorkflowRestart({
		...restartRequest,
		from: { ...restartRequest.from, count: 3 },
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /different from request/);
		return true;
	},
);
const boundRestartContent = await bindWorkflowRestartExecutionEpoch({
	db: restartStore.db,
	runId: restartRequest.runId,
	path: restartClaim.path,
	pendingContent: restartClaim.pendingContent,
	executionEpoch: 4,
});
await finalizeWorkflowRestart({
	...restartRequest,
	path: restartClaim.path,
	pendingContent: boundRestartContent,
	result: { status: "accepted", executionEpoch: 4 },
});
const acceptedRestart = await claimWorkflowRestart(restartRequest);
await assert.rejects(
	finalizeWorkflowRestart({
		...restartRequest,
		path: restartClaim.path,
		pendingContent: boundRestartContent,
		result: { status: "rejected" },
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		return true;
	},
);

assert.notEqual(
	await fingerprintWorkflowOutput({ answer: 42 }),
	await fingerprintWorkflowOutput({ answer: 43 }),
);
assert.notEqual(
	await fingerprintWorkflowOutput("same"),
	await fingerprintWorkflowError("same"),
);
const restartBarrier = {
	restartRequestedAt: "2026-07-11T10:00:00.000Z",
	acceptedRestart: acceptedRestart.receipt,
	executionEpochOutcome: null,
	engineTerminalFingerprint: null,
};
assert.equal(
	workflowRestartBarrierState({
		...restartBarrier,
		restartRequestedAt: null,
		engineStatus: "completed",
	}),
	"none",
);
assert.equal(
	workflowRestartBarrierState({
		...restartBarrier,
		acceptedRestart: null,
		engineStatus: "canceled",
	}),
	"blocked",
);
assert.equal(
	workflowRestartBarrierState({
		...restartBarrier,
		engineStatus: "completed",
		engineTerminalFingerprint: "new-output",
	}),
	"blocked",
);
for (const engineStatus of ["completed", "failed"] as const) {
	const input = {
		...restartBarrier,
		engineStatus,
		executionEpochOutcome: {
			outcome: engineStatus,
			terminalFingerprint: "new",
		},
	};
	assert.equal(
		workflowRestartBarrierState({ ...input, engineTerminalFingerprint: "old" }),
		"blocked",
	);
	assert.equal(
		workflowRestartBarrierState({ ...input, engineTerminalFingerprint: "new" }),
		"released",
	);
}
for (const engineStatus of ["running", "paused", "canceled"]) {
	assert.equal(
		workflowRestartBarrierState({ ...restartBarrier, engineStatus }),
		"released",
	);
}

const unknownStore = createRestartReceiptDb();
const unknownRequest = {
	db: unknownStore.db,
	runId: restartRequest.runId,
	restartId: "restart-unknown",
};
await recordRestartReceipt(unknownRequest, "unknown", 5);
await assert.rejects(claimWorkflowRestart(unknownRequest), (error: unknown) => {
	assert.ok(error instanceof WorkflowRestartConflictError);
	assert.equal(error.receiptStatus, "unknown");
	return true;
});
const recoveredUnknown = await resolveAcceptedWorkflowRestart({
	db: unknownStore.db,
	runId: unknownRequest.runId,
	executionEpoch: 5,
	restartCommandId: unknownRequest.restartId,
	executionEpochStarted: true,
});
assert.equal(recoveredUnknown?.status, "accepted");
assert.equal(recoveredUnknown?.executionEpoch, 5);

const abortStore = createRestartReceiptDb();
const abortRequest = {
	db: abortStore.db,
	runId: restartRequest.runId,
	restartId: "restart-operator-abort",
	from: { name: "publish", count: 2, type: "do" as const },
};
const abortPath = await recordRestartReceipt(abortRequest, "unknown", 6);
await assert.rejects(
	abortAmbiguousWorkflowRestart({
		...abortRequest,
		executionEpoch: 6,
		from: { ...abortRequest.from, count: 3 },
		reason: "verified no new epoch start evidence",
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /does not match/);
		return true;
	},
);
await abortAmbiguousWorkflowRestart({
	...abortRequest,
	executionEpoch: 6,
	reason: "verified no new epoch start evidence",
});
const abortedRow = abortStore.rows.get(`${abortRequest.runId}:${abortPath}`);
assert.equal(abortedRow?.outcome, "failure");
const abortedResolution = JSON.parse(
	abortedRow?.contentInline ?? "null",
).resolution;
assert.equal(abortedResolution.action, "operator_abort");
assert.equal(abortedResolution.reason, "verified no new epoch start evidence");
assert.match(abortedResolution.resolvedAt, /^\d{4}-\d{2}-\d{2}T/);
await assert.rejects(
	abortAmbiguousWorkflowRestart({
		...abortRequest,
		executionEpoch: 6,
		reason: "a different audit reason",
		dedupeOnly: true,
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /different reason/);
		return true;
	},
);
const inactivePendingStore = createRestartReceiptDb();
const inactivePendingRequest = {
	db: inactivePendingStore.db,
	runId: restartRequest.runId,
	restartId: "restart-inactive-pending",
};
const inactivePendingClaim = await claimWorkflowRestart(inactivePendingRequest);
const inactivePendingContent = await bindWorkflowRestartExecutionEpoch({
	db: inactivePendingStore.db,
	runId: inactivePendingRequest.runId,
	path: inactivePendingClaim.path,
	pendingContent: inactivePendingClaim.pendingContent,
	executionEpoch: 7,
});
await assert.rejects(
	abortAmbiguousWorkflowRestart({
		...inactivePendingRequest,
		executionEpoch: 7,
		reason: "must not mutate an inactive pending receipt",
		dedupeOnly: true,
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /no matching completed operator abort/);
		return true;
	},
);
assert.equal(
	inactivePendingStore.rows.get(
		`${inactivePendingRequest.runId}:${inactivePendingClaim.path}`,
	)?.contentInline,
	inactivePendingContent,
);

const abortCasStore = createRestartReceiptDb();
const abortCasRequest = {
	db: abortCasStore.db,
	runId: restartRequest.runId,
	restartId: "restart-abort-cas",
};
const abortCasPath = await recordRestartReceipt(abortCasRequest, "unknown", 7);
const abortCasKey = `${abortCasRequest.runId}:${abortCasPath}`;
abortCasStore.beforeNextUpdate(() => {
	const raced = abortCasStore.rows.get(abortCasKey);
	assert.ok(raced);
	abortCasStore.rows.set(abortCasKey, {
		contentInline: JSON.stringify({
			...JSON.parse(raced.contentInline),
			status: "accepted",
			updatedAt: new Date().toISOString(),
		}),
		outcome: "success",
	});
});
await assert.rejects(
	abortAmbiguousWorkflowRestart({
		...abortCasRequest,
		executionEpoch: 7,
		reason: "operator attempted abort during acceptance race",
	}),
	(error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.match(error.message, /receipt changed/);
		return true;
	},
);
assert.equal(
	JSON.parse(abortCasStore.rows.get(abortCasKey)?.contentInline ?? "null")
		.status,
	"accepted",
);

const rejectedStore = createRestartReceiptDb();
const rejectedRequest = {
	db: rejectedStore.db,
	runId: restartRequest.runId,
	restartId: "restart-rejected",
	from: null,
};
const rejectedPath = await recordRestartReceipt(rejectedRequest, "rejected", 6);
const rejectedRestart = await claimWorkflowRestart(rejectedRequest);
assert.equal(rejectedRestart.deduplicated, true);
assert.equal(rejectedRestart.receipt.status, "rejected");
assert.equal(
	rejectedStore.rows.get(`${rejectedRequest.runId}:${rejectedPath}`)?.outcome,
	"failure",
);

const usageStampSqlite = createTestDatabase(
	skillEntries,
	skillRuns,
	skillUsageEvents,
	skillRunArtifacts,
	tediRationaleRecords,
);
usageStampSqlite.exec(`
	INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content)
	VALUES ('skill-stamp', 'org-1', 'tedi-1', 'Stamped skill', 'stamped-skill', '# Skill');
	INSERT INTO skill_runs (
		id, organization_id, skill_id, tedi_id, workflow_instance_id,
		runtime_environment, status, workflow_source, skill_doc, started_at,
		completed_at
	) VALUES (
		'run-crash', 'org-1', 'skill-stamp', 'tedi-1', 'wf-crash',
		'production', 'completed', 'export default {}', '# Skill',
		'2026-07-16T00:00:00.000Z', '2026-07-16T00:05:00.000Z'
	);
	INSERT INTO skill_runs (
		id, organization_id, skill_id, tedi_id, workflow_instance_id,
		runtime_environment, status, workflow_source, skill_doc, started_at
	) VALUES (
		'run-race-stamp', 'org-1', 'skill-stamp', 'tedi-1', 'wf-race',
		'production', 'running', 'export default {}', '# Skill',
		'2026-07-16T01:00:00.000Z'
	);
`);

const usageEventRows = () =>
	usageStampSqlite
		.prepare(
			`SELECT run_id AS runId, execution_epoch AS executionEpoch,
			        outcome, error
			   FROM skill_usage_events ORDER BY execution_epoch ASC`,
		)
		.all() as Array<{
		runId: string;
		executionEpoch: number;
		outcome: string;
		error: string | null;
	}>;

// Crash backstop: the row is already terminal (a previous reconciler won the
// CAS then crashed before stamping). This pass loses the CAS but must still
// stamp the observed terminal-but-unstamped outcome.
{
	const stampDb = createD1Facade(usageStampSqlite);
	assert.equal(
		await reconcileSkillRun(stampDb, "run-crash", {
			status: "completed",
			result: { ok: true },
		}),
		false,
	);
	const stamped = usageEventRows().filter((row) => row.runId === "run-crash");
	assert.equal(stamped.length, 1);
	assert.equal(stamped[0]?.outcome, "success");
	assert.equal(stamped[0]?.executionEpoch, 0);
	// Idempotent: a second backstop pass may not double-count.
	assert.equal(
		await reconcileSkillRun(stampDb, "run-crash", {
			status: "completed",
			result: { ok: true },
		}),
		false,
	);
	assert.equal(
		usageEventRows().filter((row) => row.runId === "run-crash").length,
		1,
	);
	assert.equal(
		(
			usageStampSqlite
				.prepare(
					"SELECT success_count AS successCount FROM skill_entries WHERE id = 'skill-stamp'",
				)
				.get() as { successCount: number }
		).successCount,
		1,
	);
}

// Epoch-restart race: an operator restart reservation lands between the
// terminal CAS and the usage stamp's re-read. The stamp must carry the
// CAS-captured epoch (0), not the bumped one, so the restarted epoch's own
// terminal stamp is never suppressed.
{
	let raceArmed = true;
	const racingDb: D1Database = {
		...createD1Facade(usageStampSqlite),
		prepare: (query: string) => {
			if (
				raceArmed &&
				/^\s*select/i.test(query) &&
				query.includes('from "skill_runs"')
			) {
				raceArmed = false;
				usageStampSqlite
					.prepare(
						`UPDATE skill_runs
						    SET execution_epoch = execution_epoch + 1,
						        restart_requested_at = '2026-07-16T01:01:00.000Z',
						        restart_command_id = 'restart-race'
						  WHERE id = 'run-race-stamp'`,
					)
					.run();
			}
			return createD1Facade(usageStampSqlite).prepare(query);
		},
	} as unknown as D1Database;

	assert.equal(
		await reconcileSkillRun(racingDb, "run-race-stamp", {
			status: "failed",
			error: "step boom",
		}),
		true,
	);
	const raced = usageEventRows().filter(
		(row) => row.runId === "run-race-stamp",
	);
	assert.equal(raced.length, 1);
	assert.equal(raced[0]?.executionEpoch, 0);
	assert.equal(raced[0]?.outcome, "failure");
	assert.equal(raced[0]?.error, "step boom");

	// The restarted epoch (1) later completes and stamps its own slot.
	usageStampSqlite
		.prepare(
			`UPDATE skill_runs
			    SET status = 'running', error = NULL,
			        restart_requested_at = NULL, restart_command_id = NULL
			  WHERE id = 'run-race-stamp'`,
		)
		.run();
	assert.equal(
		await reconcileSkillRun(
			createD1Facade(usageStampSqlite),
			"run-race-stamp",
			{
				status: "completed",
				result: { ok: true },
				expectedExecutionEpoch: 1,
			},
		),
		true,
	);
	const bothEpochs = usageEventRows().filter(
		(row) => row.runId === "run-race-stamp",
	);
	assert.deepEqual(
		bothEpochs.map((row) => [row.executionEpoch, row.outcome]),
		[
			[0, "failure"],
			[1, "success"],
		],
	);
}

const inspectMcpCompletionFailure = new Function(
	`${MCP_COMPLETION_FAILURE_INSPECTOR_SOURCE}; return workflowMcpCompletionFailure;`,
)() as (result: unknown) => {
	status: "failed" | "canceled";
	detail: string;
	nonRetryable: boolean;
} | null;
const inspectMcpProviderConfirmation = new Function(
	"testWorkflowRegex",
	"sliceWorkflowString",
	`${MCP_PROVIDER_CONFIRMATION_INSPECTOR_SOURCE}; return workflowMcpProviderConfirmation;`,
)(
	(pattern: RegExp, value: string) => pattern.test(value),
	(value: string, start: number, end: number) => value.slice(start, end),
) as (result: unknown) => string;
assert.equal(
	inspectMcpProviderConfirmation({
		completionEvidence: {
			status: "succeeded",
			providerConfirmation: "gmail-message:18f0a1",
		},
	}),
	"gmail-message:18f0a1",
);
for (const result of [
	null,
	{},
	{ completionEvidence: { status: "succeeded" } },
	{ completionEvidence: { providerConfirmation: "   " } },
	{ completionEvidence: { evidenceRefs: ["gmail-message:18f0a1"] } },
	{ completionEvidence: { target: "gmail-message:18f0a1" } },
	{ completionEvidence: { providerConfirmation: 123 } },
]) {
	assert.equal(inspectMcpProviderConfirmation(result), "unknown");
}
assert.deepEqual(
	inspectMcpCompletionFailure({
		ok: false,
		error: "BAD_REQUEST: gadgetId must be a number",
		completionEvidence: {
			operation: "revise_os_output",
			status: "failed",
			retry: { blocked: false, retryable: true },
		},
	}),
	{
		status: "failed",
		detail: "BAD_REQUEST: gadgetId must be a number",
		nonRetryable: true,
	},
);
assert.deepEqual(
	inspectMcpCompletionFailure({
		completionEvidence: {
			operation: "cancel_skill_workflow",
			status: "canceled",
			retry: { blocked: true, retryable: false },
		},
	}),
	{
		status: "canceled",
		detail: "cancel_skill_workflow reported canceled",
		nonRetryable: true,
	},
);
assert.equal(
	inspectMcpCompletionFailure({
		ok: false,
		completionEvidence: { status: "partial" },
	}),
	null,
);
// A failed or cancelled tedi turn is final; replay could dispatch a new turn.
assert.ok(DISPATCH_SHIM.includes("MCP_TASK_(?:FAILED|CANCELLED):"));

import { fullyRefusedWorkflowStep } from "../src/workflow-call-outcome";
const callReceipt = (
	step: string,
	status: string,
	attempt = 1,
	message = "Action requires approval",
) => ({
	kind: "workflow_mcp_call",
	step: { id: step, name: step },
	attempt,
	status,
	error: { message },
});
assert.equal(
	fullyRefusedWorkflowStep([
		callReceipt("fetch", "succeeded"),
		callReceipt("read", "failed"),
		callReceipt("judge", "failed"),
	]),
	"read",
);
assert.equal(
	fullyRefusedWorkflowStep([
		callReceipt("judge", "failed", 1, "MCP_INPUT_REQUIRED"),
	]),
	"judge",
);
assert.equal(
	fullyRefusedWorkflowStep([
		callReceipt(
			"judge-read",
			"failed",
			1,
			"MCP tool error: Execution error: Skill manifest authorization is unavailable; no side effect was executed.",
		),
	]),
	null,
);
for (const message of [
	"Inference daily budget exhausted for 2026-10-25 (100/100 tokens used)",
	"Monthly budget exceeded",
	"Monthly budget limit exceeded",
	"BUDGET_EXHAUSTED: no remaining capacity",
	"budget_denied",
]) {
	const denied = {
		...callReceipt("judge", "failed", 1, message),
		namespace: "judge",
		method: "run_tedi_turn",
	};
	assert.equal(
		fullyRefusedWorkflowStep([
			callReceipt("research", "succeeded"),
			denied,
			denied,
		]),
		"judge",
		message,
	);
}
assert.equal(
	fullyRefusedWorkflowStep([
		{
			...callReceipt("judge", "failed"),
			refused: true,
			error: { message: "[redacted]" },
		},
	]),
	"judge",
);

for (const message of [
	"getaddrinfo ENOTFOUND unauthorized.example",
	"Upstream lookup failed for forbidden.example",
	"HTTP 429",
]) {
	for (const refused of [false, true, undefined]) {
		assert.equal(
			fullyRefusedWorkflowStep([
				{
					...callReceipt("fetch", "failed", 1, message),
					...(refused === undefined ? {} : { refused }),
				},
			]),
			refused === true || (refused === undefined && message !== "HTTP 429")
				? "fetch"
				: null,
			`refused=${refused}, message=${message}`,
		);
	}
}
assert.equal(
	fullyRefusedWorkflowStep([
		{ ...callReceipt("fetch", "failed"), refused: true },
		{ ...callReceipt("fetch", "failed"), refused: false },
	]),
	null,
);
assert.equal(
	fullyRefusedWorkflowStep([
		{ ...callReceipt("fetch", "succeeded"), refused: true },
	]),
	null,
);

const receiptSqlite = new Database(":memory:");
receiptSqlite.exec(
	"CREATE TABLE skill_runs (id TEXT PRIMARY KEY, organization_id TEXT)",
);
receiptSqlite
	.prepare("INSERT INTO skill_runs VALUES (?, ?)")
	.run("run-receipts", "org-receipts");
receiptSqlite.exec(
	"CREATE TABLE skill_run_artifacts (run_id TEXT, path TEXT, content_inline TEXT, content_r2_key TEXT)",
);
for (let i = 0; i < 205; i++) {
	receiptSqlite
		.prepare("INSERT INTO skill_run_artifacts VALUES (?, ?, ?, NULL)")
		.run(
			"run-receipts",
			`epochs/2/steps/read/1/attempts/1/calls/run/${String(i).padStart(3, "0")}.json`,
			"{}",
		);
}
receiptSqlite
	.prepare("INSERT INTO skill_run_artifacts VALUES (?, ?, ?, NULL)")
	.run(
		"other-run",
		"epochs/2/steps/read/1/attempts/1/calls/run/999.json",
		"{}",
	);
receiptSqlite
	.prepare("INSERT INTO skill_run_artifacts VALUES (?, ?, ?, NULL)")
	.run(
		"run-receipts",
		"epochs/1/steps/read/1/attempts/1/calls/run/999.json",
		"{}",
	);
const firstReceipts = await listWorkflowCallReceiptStorage(
	createD1Facade(receiptSqlite),
	"org-receipts",
	"run-receipts",
	2,
	"",
);
assert.equal(firstReceipts.length, 200);
assert.equal(
	(
		await listWorkflowCallReceiptStorage(
			createD1Facade(receiptSqlite),
			"org-receipts",
			"run-receipts",
			2,
			firstReceipts.at(-1)!.path,
		)
	).length,
	5,
);
assert.equal(
	(
		await listWorkflowCallReceiptStorage(
			createD1Facade(receiptSqlite),
			"other-org",
			"run-receipts",
			2,
			"",
		)
	).length,
	0,
);
receiptSqlite.close();

assert.equal(
	fullyRefusedWorkflowStep([
		{
			...callReceipt("research", "succeeded"),
			namespace: "reddit",
			method: "list_threads",
		},
		{
			...callReceipt("research", "failed"),
			namespace: "firecrawl",
			method: "firecrawl_agent",
		},
		{
			...callReceipt("research", "failed"),
			namespace: "tedi",
			method: "run_tedi_turn",
		},
	]),
	"research",
);
assert.equal(
	fullyRefusedWorkflowStep([
		{
			...callReceipt("research", "failed"),
			namespace: "firecrawl",
			method: "firecrawl_agent",
		},
		{
			...callReceipt("research", "succeeded"),
			namespace: "firecrawl",
			method: "firecrawl_agent",
		},
	]),
	null,
);
const priorRefusal = {
	...callReceipt("research", "failed"),
	namespace: "firecrawl",
	method: "firecrawl_agent",
};
const retrySuccess = {
	...callReceipt("research", "succeeded", 2),
	namespace: "reddit",
	method: "list_threads",
};
for (const receipts of [
	[priorRefusal, retrySuccess],
	[retrySuccess, priorRefusal],
]) {
	assert.equal(fullyRefusedWorkflowStep(receipts), null);
}

const { checkUnstartedRestartRetirement } =
	await import("./workflow-restart-retirement.test");
await checkUnstartedRestartRetirement(skillWorkflowFactory);
