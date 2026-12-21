import { afterAll, mock, spyOn, test } from "bun:test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { apps } from "@tedix/db/schema/apps";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import setupTestPostgres from "../../../packages/db/src/test/postgres-global-setup";
import { schemaDdl, type tableDdl } from "@tedix/db/test/schema-ddl";
import {
	skillEntries,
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
import trajectoryMining from "../examples/trajectory-mining/scripts/workflow";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { recordArtifactOnceForRun } from "../src/artifact-immutability";
import { listWorkflowCallReceiptStorage } from "../src/db-artifacts";
import {
	clearSkillRunRestartIntent,
	finalizeAbortedSkillRunRestart,
	getSkillRun,
	listNonTerminalRuns,
	loadSkillRunSnapshot,
	reconcileSkillRun,
	reserveSkillRunExecutionEpoch,
	touchSkillRunReconciled,
	updateSkillRunAfterControl,
} from "../src/db-runs";
import { assertTenantRuntimeImports } from "../src/runner";
import { type SkillRuntimeExportFactories } from "../src/runner-context";
import { FACTORY_WORK_DEFAULTS_SOURCE } from "../src/runner-factory-work-defaults";
import { WORKFLOW_FETCH_GATE_FACTORY_SOURCE } from "../src/runner-fetch-gate-factory";
import {
	MCP_COMPLETION_FAILURE_INSPECTOR_SOURCE,
	MCP_PROVIDER_CONFIRMATION_INSPECTOR_SOURCE,
} from "../src/runner-mcp-result";
import { SENSITIVE_WORKFLOW_ERROR_FACTORY_SOURCE } from "../src/runner-sandbox-primitives";
import {
	deriveIdempotentRunId,
	isRecoverableAdmissionFailure,
	workflowAdmissionFingerprint,
} from "../src/workflow-admission";
import {
	claimWorkflowApprovalDecision,
	finalizeWorkflowApprovalDecision,
} from "../src/workflow-approval";
import { fullyRefusedWorkflowStep } from "../src/workflow-call-outcome";
import {
	hasWorkflowExecutionEpochStarted,
	recordWorkflowExecutionEpochOutcome,
	recordWorkflowExecutionEpochStarted,
} from "../src/workflow-execution-epoch";
import {
	buildWorkflowMcpCallIdentity,
	isWorkflowMcpCallContext,
} from "../src/workflow-identity";
import { encodeWorkflowArtifactPathSegment } from "../src/workflow-path";
import {
	abortAmbiguousWorkflowRestart,
	workflowRestartBarrierState,
} from "../src/workflow-restart";
import {
	bindWorkflowRestartExecutionEpoch,
	claimWorkflowRestart,
	finalizeWorkflowRestart,
	resolveAcceptedWorkflowRestart,
	WorkflowRestartConflictError,
} from "../src/workflow-restart-receipt";
import { assertWorkflowExecutionEpochRuntimePin } from "../src/workflow-runtime-pin";
import {
	buildOutboundProxyConfigVersion,
	buildWorkflowLoaderConfigHash,
	outboundProxyConfig,
} from "../src/workflow-runtime-compatibility";
import { workflowSubmissionHasAbortIntent } from "../src/workflow-submission";

function createTestDatabase(...tables: Parameters<typeof tableDdl>[0][]) {
	const sqlite = new Database(":memory:");
	sqlite.exec(schemaDdl({ foreignKeys: false }, ...tables));
	return sqlite;
}

let postgresServer: ReturnType<typeof setupTestPostgres> | undefined;
afterAll(async () => (await postgresServer)?.());

const unusedD1 = {
	prepare() {
		assert.fail("Postgres workflow fixture used D1");
	},
} as unknown as D1Database;

async function workflowCoreFixture(runId?: string, status = "completed") {
	await (postgresServer ??= setupTestPostgres());
	const fixture = await createMigratedPostgres();
	try {
		await fixture.engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Fixture', 'fixture');
			INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'Fixture', 'fixture');
			INSERT INTO skill_entries (id, organization_id, title, content, slug)
			VALUES ('skill-1', 'org-1', 'Fixture', 'Fixture', 'fixture');
		`);
		if (runId)
			await fixture.engine.query(
				`INSERT INTO skill_runs (id, workflow_instance_id, organization_id, skill_id, tedi_id,
				 runtime_environment, status) VALUES ($1, $1, 'org-1', 'skill-1', 'tedi-1', 'production', $2)`,
				[runId, status],
			);
		return {
			...fixture,
			env: {
				CORE_STORE: "postgres" as const,
				CORE_DATABASE_URL: fixture.url,
				DB: unusedD1,
			},
			[Symbol.asyncDispose]: fixture.close,
		};
	} catch (error) {
		await fixture.close();
		throw error;
	}
}

// The lost-response test injects failures in D1PreparedStatement.raw(), including
// a committed insert whose response was lost. Keep its run and pointer on D1.
function createD1ArtifactFaultFixture(runId: string) {
	const sqlite = createTestDatabase(skillRuns, skillRunArtifacts);
	sqlite
		.prepare(
			`INSERT INTO skill_runs (id, workflow_instance_id, organization_id, skill_id, tedi_id,
				runtime_environment, status)
			 VALUES (?, ?, 'org-1', 'skill-1', 'tedi-1', 'production', 'completed')`,
		)
		.run(runId, runId);
	return { sqlite, db: createD1Facade(sqlite) };
}

async function createRestartReceiptFixture(restartId: string) {
	const runId = "restart-run";
	const fixture = await workflowCoreFixture(runId, "running");
	const { db, engine } = fixture;
	return {
		...fixture,
		request: { db, runId, restartId },
		async readReceipt(path: string) {
			const { rows } = await engine.query<{ content_inline: string }>(
				"SELECT content_inline FROM skill_run_artifacts WHERE run_id = $1 AND path = $2",
				[runId, path],
			);
			return rows[0]?.content_inline;
		},
	};
}

async function claimBoundRestart(
	request: Parameters<typeof claimWorkflowRestart>[0],
	executionEpoch: number,
) {
	const { db, runId } = request;
	const claim = await claimWorkflowRestart(request);
	const pendingContent = await bindWorkflowRestartExecutionEpoch({
		db,
		runId,
		path: claim.path,
		pendingContent: claim.pendingContent,
		executionEpoch,
	});
	return { path: claim.path, pendingContent };
}

async function recordRestartReceipt(
	request: Parameters<typeof claimWorkflowRestart>[0],
	status: "unknown" | "rejected" | "accepted",
	executionEpoch: number,
) {
	const claim = await claimBoundRestart(request, executionEpoch);
	await finalizeWorkflowRestart({
		...request,
		...claim,
		result: { status, executionEpoch },
	});
	return claim;
}

const isRestartConflict = (message?: RegExp) => (error: unknown) => {
	assert.ok(error instanceof WorkflowRestartConflictError);
	if (message) assert.match(error.message, message);
	return true;
};

// Stub Cloudflare's runtime classes so Bun can exercise the Worker routes and
// the registered workflow factory.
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
const skillWorkflowFactory: CapturedSkillWorkflowFactory =
	capturedSkillWorkflowFactory;
const {
	isWorkflowInstanceMissing,
	reconcileWorkflowAbortIntent,
	runIsOlderThan,
} = await import("../src/reconciler");
const { default: runtimeWorker } = await import("../src/index");
const { WORKFLOW_ADMISSION_CREATE_FAILED } =
	await import("../src/workflow-admission");

test("an abort intent for one epoch or an unreserved submission never terminates another execution", async () => {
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
});

test("abort reconciliation terminates once, skips completed runs, and survives a lost terminate reply", async () => {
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
});

// Driven through the Worker's real fetch against one skill_runs row.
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

test("every control route rejects a fenced run before any engine call or database write", async () => {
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
			assert.deepEqual(
				result.engine,
				[],
				`/${route} must not touch the engine`,
			);
			assert.deepEqual(
				result.writes,
				[],
				`/${route} must not write before the fence`,
			);
		}
	}
});

test("restart never starts an epoch while admission is ambiguous", async () => {
	const restartBody = { restartId: "restart-2" };
	const ambiguous = await control("restart", restartBody, fences[1][0]);
	assert.equal(ambiguous.status, 409);
	assert.equal(ambiguous.body.error, "workflow_admission_pending");
	assert.deepEqual(ambiguous.engine, []);
	assert.deepEqual(ambiguous.writes, []);
});

test("tenant code cannot reach env or the workflow call context through any import form", async () => {
	for (const code of [
		'import/* tenant bypass */{ env }from"cloudflare:workers"; export default {};',
		'import { workflowCallContext } from "./workflow-context.js"; export default {};',
		'import/* comment */("./workflow-context.js"); export default {};',
		'String(import.meta.url); import("./" + "workflow-context.js"); export default {};',
		'import("./" + "workflow-context.js"); export default {};',
		String.raw`import "./workflow-context.js"; export default {};`,
		'export { env } from "cloudflare:workers"; export default {};',
	]) {
		assert.throws(
			() => assertTenantRuntimeImports(code),
			/WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED/,
		);
	}
	// The guard must still admit the shipped examples.
	for (const example of ["runtime-proof", "trajectory-mining"]) {
		const source = await Bun.file(
			new URL(`../examples/${example}/scripts/workflow.ts`, import.meta.url),
		).text();
		assert.doesNotThrow(() => assertTenantRuntimeImports(source), example);
	}
});

test("trajectory mining cannot mine another tedi or publish proposals outside its declared limits", async () => {
	const emptyMiningResult = {
		episodesExamined: 0,
		runsExamined: 0,
		patterns: [],
		proposed: [],
		skipped: [],
	};
	type MiningEnv = Parameters<typeof trajectoryMining.run>[2];
	const miningCalls: Parameters<
		MiningEnv["MCP"]["tedi"]["mine_skill_candidates"]
	>[0][] = [];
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
		async do(_name, _options, callback) {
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
	assert.equal(miningCalls.length, 1);
	assert.equal(miningCalls[0]?.tediId, "admitted-tedi");
	assert.equal(miningCalls[0]?.dryRun, true);
	for (const payload of [
		{ tediId: "other-tedi" },
		{ maxProposals: 11 },
		{ dryRun: "false" },
	]) {
		await assert.rejects(() =>
			trajectoryMining.run({ payload }, miningStep, miningEnv),
		);
	}
	assert.equal(miningCalls.length, 1, "invalid input must fail before MCP");
	await assert.rejects(
		() =>
			trajectoryMining.run({}, miningStep, {
				...miningEnv,
				__RUN_CONTEXT__: { tediId: "" },
			}),
		/Admitted tedi identity/,
	);
	for (const status of ["failed", "canceled", "partial", "pending"]) {
		await assert.rejects(() =>
			trajectoryMining.run(
				{},
				miningStep,
				miningResponse({
					...emptyMiningResult,
					completionEvidence: { status },
				}),
			),
		);
	}
	await assert.rejects(
		() =>
			trajectoryMining.run(
				{},
				miningStep,
				miningResponse({ ...emptyMiningResult, proposed: [{ id: "draft-1" }] }),
			),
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
});

type FetchGateContext = {
	enabled: boolean;
	phase: "run" | "rollback" | "other";
	pendingOperations: Set<unknown>;
};
test("tenant fetch only forwards from an active run or rollback step", async () => {
	const createWorkflowFetchGate = new Function(
		`"use strict"; ${WORKFLOW_FETCH_GATE_FACTORY_SOURCE}; return createWorkflowFetchGate;`,
	)();
	let active: FetchGateContext | undefined;
	const platformFetch = mock(async (_url: string) => new Response("ok"));
	const trackOperation = mock(
		(_context: FetchGateContext, operation: Promise<Response>) => operation,
	);
	const gatedFetch = createWorkflowFetchGate(
		() => active,
		platformFetch,
		() => new Error("WORKFLOW_NETWORK_OUTSIDE_STEP"),
		(callback: () => Promise<Response>) => callback(),
		trackOperation,
		(error: Error) => Promise.reject(error),
	) as (url: string) => Promise<Response>;
	const blocked = /WORKFLOW_NETWORK_OUTSIDE_STEP/;
	await assert.rejects(() => gatedFetch("https://outside.example"), blocked);
	active = { enabled: true, phase: "run", pendingOperations: new Set() };
	await gatedFetch("https://inside.example");
	active.enabled = false;
	await assert.rejects(() => gatedFetch("https://late.example"), blocked);
	active = { ...active, enabled: true, phase: "rollback" };
	await gatedFetch("https://rollback.example");
	active = { ...active, phase: "other" };
	await assert.rejects(() => gatedFetch("https://other.example"), blocked);
	assert.deepEqual(platformFetch.mock.calls, [
		["https://inside.example"],
		["https://rollback.example"],
	]);
	assert.equal(trackOperation.mock.calls.length, 2);
});

test("sensitive step errors never expose provider secrets but keep non-retryable semantics", () => {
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
	const outward = createSensitiveWorkflowError(
		new Error("provider-secret-token"),
	);
	assert.doesNotMatch(outward.message, /provider-secret-token/);
	assert.equal(outward.code, "WORKFLOW_SENSITIVE_ERROR_REDACTED");
	assert.equal(outward instanceof TestNonRetryableError, false);
	const outwardNonRetryable = createSensitiveWorkflowError(
		new TestNonRetryableError("provider-secret-token"),
	);
	assert.doesNotMatch(outwardNonRetryable.message, /provider-secret-token/);
	assert.equal(outwardNonRetryable.code, "WORKFLOW_SENSITIVE_ERROR_REDACTED");
	assert.ok(outwardNonRetryable instanceof TestNonRetryableError);
});

test("step names cannot escape their artifact path through dot segments or unbounded length", () => {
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
	assert.throws(
		() => encodeWorkflowArtifactPathSegment(""),
		/between 1 and 160/,
	);
});

test("MCP call idempotency keys survive retries but never collide across calls or epochs", async () => {
	const baseContext = {
		stepName: "publish report",
		stepCount: 2,
		stepType: "do" as const,
		attempt: 1,
		phase: "run" as const,
		ordinal: 1,
	};
	const input = {
		runId: "00000000-0000-4000-8000-000000000001",
		executionEpoch: 0,
		namespace: "cms",
		method: "publish",
		context: baseContext,
	};
	const first = await buildWorkflowMcpCallIdentity(input);
	const retry = await buildWorkflowMcpCallIdentity({
		...input,
		context: { ...baseContext, attempt: 2 },
	});
	assert.equal(first.idempotencyKey, retry.idempotencyKey);
	assert.notEqual(first.callId, retry.callId);
	const nextCall = await buildWorkflowMcpCallIdentity({
		...input,
		context: { ...baseContext, ordinal: 2 },
	});
	assert.notEqual(first.idempotencyKey, nextCall.idempotencyKey);
	const restarted = await buildWorkflowMcpCallIdentity({
		...input,
		executionEpoch: 1,
	});
	assert.notEqual(first.idempotencyKey, restarted.idempotencyKey);
	// Coordinates beyond safe integers would round and collide.
	assert.equal(isWorkflowMcpCallContext({ ...baseContext, ordinal: 0 }), false);
	for (const coordinate of ["stepCount", "attempt", "ordinal"] as const) {
		assert.equal(
			isWorkflowMcpCallContext({
				...baseContext,
				[coordinate]: Number.MAX_SAFE_INTEGER + 1,
			}),
			false,
		);
	}
});

test("admission keys stay stable on replay and separate environments and distinct requests", async () => {
	const runIdInput = {
		orgId: "org-1",
		skillId: "skill-1",
		tediId: "tedi-1",
		runtimeEnvironment: "production" as const,
		idempotencyKey: "weekly-2026-07-11",
	};
	const runId = await deriveIdempotentRunId(runIdInput);
	assert.equal(runId, await deriveIdempotentRunId(runIdInput));
	assert.notEqual(
		runId,
		await deriveIdempotentRunId({
			...runIdInput,
			runtimeEnvironment: "development",
		}),
	);

	const identity = {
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
		certification: true,
		createdBy: "user:owner",
	};
	const fingerprint = await workflowAdmissionFingerprint(identity);
	assert.equal(
		fingerprint,
		await workflowAdmissionFingerprint({
			...identity,
			params: { mode: "proof", nested: { a: 1, b: 2 } },
		}),
	);
	for (const changed of [
		{ params: { mode: "publish", nested: { a: 1, b: 2 } } },
		{ originTediRunId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
		{ certification: false },
		{ createdBy: "user:other" },
	]) {
		assert.notEqual(
			fingerprint,
			await workflowAdmissionFingerprint({ ...identity, ...changed }),
		);
	}
});

test("admission recovery never re-runs a step failure or an execution that already started", () => {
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
});

test("retired or revoked runs load no snapshot, while a token-refresh failure is not mistaken for revocation", async () => {
	await using fixture = await workflowCoreFixture();
	const { db, engine } = fixture;
	await engine.exec(`
		WITH fixtures(id, retired_at, error) AS (VALUES
			('run-retired-snapshot', '2026-07-11T10:01:00.000Z', NULL),
			('run-legacy-revoked-snapshot', NULL, 'REVOKED: privacy cleanup'),
			('run-revoked-token-snapshot', NULL, 'REVOKED_TOKEN_REFRESH_FAILED')
		)
		INSERT INTO skill_runs (
			id, workflow_instance_id, skill_id, tedi_id, organization_id, params,
			execution_epoch, runtime_environment, workflow_retired_at, error,
			started_at, skill_slug, skill_revision, workflow_source, skill_doc, capability_manifest
		)
		SELECT id, id, 'skill-1', 'tedi-1', 'org-1', '{"mode":"proof"}'::jsonb, 2, 'production',
			retired_at, error, '2026-07-11T10:00:00.000Z', 'proof', 3,
			'export default {}', '---', '{"network":false}'::jsonb
		FROM fixtures;
	`);
	for (const runId of ["run-retired-snapshot", "run-legacy-revoked-snapshot"]) {
		assert.equal(await loadSkillRunSnapshot(db, runId), null);
	}
	assert.ok(await loadSkillRunSnapshot(db, "run-revoked-token-snapshot"));
}, 120_000);

const factoryContext = {
	workspaceId: "workspace",
	projectId: "project",
	objectiveId: "objective",
	blueprintRevisionId: "revision-1",
	ownerTediId: "owner",
	healthWorkItemId: null,
	output: null,
};

test("a resumed factory run keeps its pinned context instead of resolving a newer blueprint", async () => {
	await using fixture = await workflowCoreFixture("run-factory");
	await fixture.engine.exec(`
		INSERT INTO skill_runs (id, workflow_instance_id, organization_id, skill_id, tedi_id, runtime_environment, status)
		VALUES ('unbound-factory-run', 'unbound-factory-run', 'org-1', 'skill-1', 'tedi-1', 'production', 'completed')
	`);
	const { env } = fixture;
	const load = (
		runId: string,
		resolve: Parameters<typeof loadPinnedFactoryContext>[2],
	) =>
		withCoreStore(env, () => loadPinnedFactoryContext(env.DB, runId, resolve));
	assert.deepEqual(
		await load("run-factory", async () => factoryContext),
		factoryContext,
	);
	assert.deepEqual(
		await load("run-factory", async () => {
			throw new Error("must not resolve on resume");
		}),
		factoryContext,
	);
	assert.equal(await load("unbound-factory-run", async () => null), null);
	assert.equal(
		await load("unbound-factory-run", async () => factoryContext),
		null,
	);
});

test("factory work defaults fill only missing cycle fields and never mutate or override the request", () => {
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
});

test("sealed run evidence cannot be rewritten by a divergent replay, inline or in R2", async () => {
	await using fixture = await workflowCoreFixture("run-1");
	const { engine, env } = fixture;
	const record = (
		input: Parameters<typeof recordArtifactOnceForRun>[2],
		bucket?: R2Bucket,
	) =>
		withCoreStore(env, () =>
			recordArtifactOnceForRun(env.DB, "run-1", input, bucket),
		);
	const sealed = await record({
		path: "inputs.json",
		value: { version: 1 },
	});
	const replayed = await record({
		path: "inputs.json",
		value: { version: 1 },
	});
	assert.equal(replayed.divergent, false);
	const originalWarn = console.warn;
	const warnings: unknown[] = [];
	console.warn = (...values: unknown[]) => warnings.push(...values);
	let diverged: Awaited<ReturnType<typeof recordArtifactOnceForRun>>;
	try {
		diverged = await record({
			path: "inputs.json",
			value: { version: 2 },
		});
	} finally {
		console.warn = originalWarn;
	}
	assert.equal(diverged.divergent, true);
	assert.equal(diverged.sha256, sealed.sha256);
	// The divergence warning names the run but leaks neither path nor digest.
	assert.deepEqual(warnings, [
		{
			component: "skill-runtime.warning",
			service: "skill-runtime",
			event: "artifact.immutable_divergence",
			runId: "run-1",
			message: "Skill runtime diagnostic",
		},
	]);
	const [sealedRow] = (
		await engine.query<{ content_inline: string; sha256: string }>(
			"SELECT content_inline, sha256 FROM skill_run_artifacts WHERE run_id = 'run-1' AND path = 'inputs.json'",
		)
	).rows;
	assert.ok(sealedRow);
	assert.equal(sealedRow.content_inline, '{"version":1}');
	assert.equal(sealedRow.sha256, await sha256Hex(sealedRow.content_inline));

	const objects = new Map<string, string>();
	const bucket = {
		put: async (key: string, value: string) => {
			objects.set(key, value);
		},
		delete: async (key: string) => {
			objects.delete(key);
		},
	} as unknown as R2Bucket;
	await record(
		{ path: "inputs-large.json", value: "x".repeat(17_000) },
		bucket,
	);
	await record(
		{ path: "inputs-large.json", value: "y".repeat(17_000) },
		bucket,
	);
	assert.equal(objects.size, 1);
	const [row] = (
		await engine.query<{ content_r2_key: string }>(
			"SELECT content_r2_key FROM skill_run_artifacts WHERE run_id = 'run-1' AND path = 'inputs-large.json'",
		)
	).rows;
	assert.ok(row);
	assert.equal(
		objects.get(row.content_r2_key),
		JSON.stringify("x".repeat(17_000)),
	);
});

test("a failed or lost evidence insert never deletes R2 bytes a committed row still references", async () => {
	const { sqlite, db } = createD1ArtifactFaultFixture("run-1");
	for (const [scenario, storedBytes, survivingBytes] of [
		["delayed-commit", '"incoming"', ['"incoming"']],
		["commit-then-throw", '"incoming"', ['"incoming"']],
		["commit-readback-fails", '"incoming"', ['"incoming"']],
		["concurrent-inline-winner", '"winner"', []],
		["delete-fails", '"winner"', ['"incoming"', '"winner"']],
		["ignored-insert", '"winner"', ['"winner"']],
	] as const) {
		const path = `fault-${scenario}.json`;
		const objects = new Map<string, string>();
		const insertError = new Error(`insert-${scenario}`);
		let insertAttempted = false;
		let finishCommit: (() => Promise<unknown>) | undefined;
		const faultDb = {
			prepare: (query: string) => {
				const statement = db.prepare(query);
				return {
					bind: (...values: unknown[]) => {
						const bound = statement.bind(...values);
						return {
							raw: async () => {
								if (!/^insert/i.test(query)) {
									if (insertAttempted && scenario === "commit-readback-fails")
										throw new Error("readback unavailable");
									return bound.raw();
								}
								insertAttempted = true;
								if (scenario === "delayed-commit")
									finishCommit = () => bound.raw();
								if (
									scenario === "commit-then-throw" ||
									scenario === "commit-readback-fails"
								) {
									await bound.raw();
								}
								if (
									scenario === "concurrent-inline-winner" ||
									scenario === "ignored-insert" ||
									scenario === "delete-fails"
								) {
									const winnerKey =
										scenario === "concurrent-inline-winner"
											? null
											: `winner-${scenario}`;
									if (winnerKey) objects.set(winnerKey, '"winner"');
									sqlite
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
				objects.set(key, value);
			},
			delete: async (key: string) => {
				if (scenario === "delete-fails") throw new Error("delete unavailable");
				objects.delete(key);
			},
		} as unknown as R2Bucket;
		const write = recordArtifactOnceForRun(
			faultDb,
			"run-1",
			{ path, value: "incoming" },
			bucket,
		);
		if (scenario === "ignored-insert") {
			assert.equal((await write).id, "winner-ignored-insert");
		} else {
			await assert.rejects(
				write,
				(error) => error instanceof Error && error.cause === insertError,
			);
		}
		if (scenario === "delayed-commit") {
			assert.ok(finishCommit);
			await finishCommit();
		}
		assert.deepEqual([...objects.values()].sort(), survivingBytes, scenario);
		const row = await db
			.prepare(
				"SELECT content_inline, content_r2_key FROM skill_run_artifacts WHERE run_id = ? AND path = ?",
			)
			.bind("run-1", path)
			.first<{
				content_inline: string | null;
				content_r2_key: string | null;
			}>();
		const stored = row?.content_r2_key
			? objects.get(row.content_r2_key)
			: row?.content_inline;
		assert.equal(stored, storedBytes, scenario);
	}
});

test("every value passed to the outbound proxy versions the Loader, so a rotated credential never reuses an isolate", async () => {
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
});

test("the static factory refuses a rotated service token at the runtime pin before the Loader compiles tenant code", async () => {
	const sqlite = createTestDatabase(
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
	sqlite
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
	sqlite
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
	sqlite
		.prepare(
			"INSERT INTO tedis (id, organization_id, slug, name) VALUES (?, ?, ?, ?)",
		)
		.run("tedi-1", "org-1", "operator", "Operator");
	sqlite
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
	const db = createD1Facade(sqlite);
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
			DB: db,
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
	sqlite.close();
});

test("an epoch pinned to one execution surface refuses drift, records it, and only a restart may move surfaces", async () => {
	await using fixture = await workflowCoreFixture("run-1");
	const { db, engine } = fixture;
	const runtime = {
		workerVersionId: "worker-v1",
		workerVersionTag: "production",
		workerVersionTimestamp: "2026-07-13T00:00:00.000Z",
		executionCompatibilityHash: "c".repeat(64),
		dispatchShimVersion: "v1",
		compatibilityDate: "2026-06-11",
		dynamicWorkflowsVersion: "0.1.1",
		loaderConfigHash: "a".repeat(64),
		tenantCpuMs: 60_000,
		tenantSubRequests: 1_000,
	};
	const pinRuntime = (
		executionEpoch: number,
		pinned: typeof runtime = runtime,
	) =>
		assertWorkflowExecutionEpochRuntimePin({
			db,
			runId: "run-1",
			pin: {
				executionEpoch,
				provenance: {
					source: {
						workflowSha256: "1".repeat(64),
						skillDocSha256: "2".repeat(64),
						skillRevision: 7,
						skillSlug: "runtime-pin-proof",
					},
					runtime: pinned,
				},
			},
		});
	await pinRuntime(0);
	await pinRuntime(0); // Same-runtime factory re-entry is a benign replay.
	// A deploy may change the Loader config without changing execution compatibility.
	await pinRuntime(0, {
		...runtime,
		workerVersionId: "worker-v2",
		loaderConfigHash: "b".repeat(64),
	});
	const rotatedRuntime = {
		...runtime,
		workerVersionId: "worker-v3",
		executionCompatibilityHash: "e".repeat(64),
		loaderConfigHash: "d".repeat(64),
	};
	await assert.rejects(
		pinRuntime(0, rotatedRuntime),
		/WORKFLOW_RUNTIME_DRIFT_BLOCKED: execution epoch 0 is pinned to execution surface.*restart the workflow/,
	);
	const { executionCompatibilityHash: _removed, ...loaderOnlyRuntime } =
		runtime;
	await assert.rejects(
		pinRuntime(2, loaderOnlyRuntime as typeof runtime),
		/WORKFLOW_RUNTIME_PIN_UNREADABLE: run run-1 has an invalid runtime pin at epochs\/2\/runtime-pin.json/,
	);
	assert.deepEqual(
		(
			await engine.query(
				`SELECT path, outcome FROM skill_run_artifacts
				 WHERE run_id = $1 AND path LIKE 'epochs/0/%' ORDER BY path`,
				["run-1"],
			)
		).rows,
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
	await pinRuntime(1, rotatedRuntime);
});

test("a late static-factory replay repairs a missing epoch start after the terminal fence was written", async () => {
	await using fixture = await workflowCoreFixture("run-1");
	const { db } = fixture;
	await recordWorkflowExecutionEpochOutcome({
		db,
		runId: "run-1",
		executionEpoch: 2,
		outcome: "failed",
		terminalFingerprint: "factory-failure",
	});
	await recordWorkflowExecutionEpochStarted({
		db,
		runId: "run-1",
		executionEpoch: 2,
	});
	assert.equal(await hasWorkflowExecutionEpochStarted(db, "run-1", 2), true);
});

test("after an operator abort retires a run, no epoch, restart, outcome, or approval can start, even once its artifacts are deleted", async () => {
	const runId = "run-abort-wins";
	await using fixture = await workflowCoreFixture(runId, "running");
	const { db, engine } = fixture;
	const request = { db, runId, restartId: "restart-abort-wins" };
	const claim = await claimBoundRestart(request, 1);
	assert.equal(
		await reserveSkillRunExecutionEpoch(db, runId, 0, request.restartId),
		1,
	);
	await finalizeWorkflowRestart({
		...request,
		...claim,
		result: { status: "unknown", executionEpoch: 1 },
	});
	await abortAmbiguousWorkflowRestart({
		...request,
		executionEpoch: 1,
		reason: "verified epoch never started",
	});
	assert.equal(
		await finalizeAbortedSkillRunRestart(db, runId, 1, request.restartId),
		true,
	);

	await engine.query("DELETE FROM skill_run_artifacts WHERE run_id = $1", [
		runId,
	]);
	await assert.rejects(
		claimWorkflowRestart({
			db,
			runId,
			restartId: "restart-after-artifact-revocation",
		}),
		/permanently retired/,
	);
	await assert.rejects(
		recordWorkflowExecutionEpochStarted({ db, runId, executionEpoch: 10 }),
		/WORKFLOW_INSTANCE_RETIRED/,
	);
	await assert.rejects(
		recordWorkflowExecutionEpochOutcome({
			db,
			runId,
			executionEpoch: 10,
			outcome: "failed",
			terminalFingerprint: "must-not-regrow-after-revoke",
		}),
		/WORKFLOW_INSTANCE_RETIRED/,
	);
	await assert.rejects(
		claimWorkflowApprovalDecision({
			db,
			runId,
			executionEpoch: 1,
			approvalId: "approval-after-revoke",
			decision: "approved",
			payload: {},
		}),
		/permanently retired/,
	);
	assert.deepEqual(
		(
			await engine.query(
				"SELECT id FROM skill_run_artifacts WHERE run_id = $1",
				[runId],
			)
		).rows,
		[],
	);
});

test("a second restart cannot pass an open restart intent", async () => {
	const runId = "run-open-restart";
	await using fixture = await workflowCoreFixture(runId);
	const { db, engine } = fixture;
	await engine.query(
		"UPDATE skill_runs SET restart_requested_at = '2026-07-12T00:00:00.000Z' WHERE id = $1",
		[runId],
	);
	await assert.rejects(
		claimWorkflowRestart({ db, runId, restartId: "restart-must-not-pass" }),
		isRestartConflict(/another restart intent is open/),
	);
	assert.deepEqual(
		(
			await engine.query(
				"SELECT id FROM skill_run_artifacts WHERE run_id = $1",
				[runId],
			)
		).rows,
		[],
	);
});

test("identical concurrent operator aborts produce one winner and one deduplicated read", async () => {
	const runId = "run-concurrent-abort";
	await using fixture = await workflowCoreFixture(runId);
	const { db } = fixture;
	const request = { db, runId, restartId: "restart-concurrent-abort" };
	await recordRestartReceipt(request, "unknown", 10);
	const abort = () =>
		abortAmbiguousWorkflowRestart({
			...request,
			executionEpoch: 10,
			reason: "same operator resolution",
		});
	const results = await Promise.all([abort(), abort()]);
	assert.deepEqual(results.map((result) => result.deduplicated).sort(), [
		false,
		true,
	]);
});

test("the reconciler only sees its own environment's runs and does not starve later runs", async () => {
	await using fixture = await workflowCoreFixture();
	const { db, engine } = fixture;
	await engine.exec(`
		INSERT INTO skill_runs
			(id, workflow_instance_id, organization_id, skill_id, tedi_id, params,
			 status, error, execution_epoch, runtime_environment, started_at)
		VALUES
			('prod-old', 'wf-prod-old', 'org-1', 'skill-1', 'tedi-1', '{}', 'running', NULL, 0, 'production', '2026-07-11T00:00:00.000Z'),
			('stage-run', 'wf-stage', 'org-1', 'skill-1', 'tedi-1', '{}', 'running', NULL, 0, 'staging', '2026-07-11T00:00:30.000Z'),
			('prod-run', 'wf-prod', 'org-1', 'skill-1', 'tedi-1', '{}', 'queued', NULL, 0, 'production', '2026-07-11T00:01:00.000Z'),
			('prod-marker-collision', 'wf-marker-collision', 'org-1', 'skill-1', 'tedi-1', '{}', 'running', 'REVOKED_TOKEN_REFRESH_FAILED', 0, 'production', '2026-07-11T00:01:30.000Z'),
			('prod-admission', 'wf-admission', 'org-1', 'skill-1', 'tedi-1', '{}', 'failed', 'WORKFLOW_ADMISSION_CREATE_FAILED: timeout', 0, 'production', '2026-07-11T00:02:00.000Z'),
			('prod-done', 'wf-done', 'org-1', 'skill-1', 'tedi-1', '{}', 'completed', NULL, 0, 'production', '2026-07-11T00:03:00.000Z');
	`);
	const productionScan = await listNonTerminalRuns(db, "production", 10);
	assert.deepEqual(
		productionScan.map((row) => row.runId),
		["prod-old", "prod-run", "prod-marker-collision", "prod-admission"],
	);
	assert.equal(productionScan.at(-1)?.admissionRecovery, true);
	await touchSkillRunReconciled(db, "prod-old", 0);
	assert.equal(
		(await listNonTerminalRuns(db, "production", 1))[0]?.runId,
		"prod-run",
	);
}, 120_000);

test("the reconciler ends runs whose engine instance vanished but not runs with transient errors", () => {
	assert.equal(
		isWorkflowInstanceMissing(new Error("instance.not_found")),
		true,
	);
	assert.equal(isWorkflowInstanceMissing(new Error("network timeout")), false);
	const now = Date.parse("2026-07-12T01:00:00.000Z");
	const day = 24 * 60 * 60 * 1000;
	// SQLite's space-separated timestamps must parse too.
	assert.equal(runIsOlderThan("2026-07-11 00:30:00", day, now), true);
	assert.equal(runIsOlderThan("2026-07-11T12:00:00.000Z", day, now), false);
	assert.equal(runIsOlderThan(null, day, now), false);
});

function createLifecycleDb() {
	const sqlite = createTestDatabase(
		skillRuns,
		skillRunArtifacts,
		skillEntries,
		skillUsageEvents,
		tediRationaleRecords,
	);
	sqlite.exec(`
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
		SELECT 'call-attempt-' || attempt, 'run-rationale-failure',
			'epochs/0/steps/read/1/attempts/' || attempt || '/calls/main/1.json',
			'{"kind":"workflow_mcp_call","status":"succeeded","namespace":"home","method":"read_home_run_set","idempotencyKey":"logical-read"}',
			attempt, 'success'
		FROM (SELECT 1 AS attempt UNION ALL SELECT 2);
	`);
	const startedAt = (runId: string) =>
		(
			sqlite
				.prepare("SELECT started_at FROM skill_runs WHERE id = ?")
				.get(runId) as { started_at: string }
		).started_at;
	return { sqlite, db: createD1Facade(sqlite), startedAt };
}

test("a failed run marks its rationales failed with one tool ref per logical call and no success proof", async () => {
	const { sqlite, db } = createLifecycleDb();
	assert.equal(
		await reconcileSkillRun(db, "run-rationale-failure", {
			status: "failed",
			error: "NonRetryableError: fixture failed",
		}),
		true,
	);
	const rows = sqlite
		.prepare(`SELECT outcome_status AS outcomeStatus, outcome, tool_call_refs AS toolCallRefs, proof_ref AS proofRef
			FROM tedi_rationale_records WHERE run_id = 'run-rationale-failure'`)
		.all() as {
		outcomeStatus: string;
		outcome: string;
		toolCallRefs: string;
		proofRef: string | null;
	}[];
	assert.equal(rows.length, 2);
	for (const row of rows) {
		assert.equal(row.outcomeStatus, "failure");
		assert.match(row.outcome, /NonRetryableError/);
		assert.deepEqual(JSON.parse(row.toolCallRefs), [
			"run-rationale-failure:step:0:0:home.read_home_run_set",
		]);
		assert.equal(row.proofRef, null);
	}
});

test("admission recovery keeps the original start time and a late recovery cannot reset a completed run", async () => {
	const { sqlite, db, startedAt } = createLifecycleDb();
	const runId = "run-admission-recovery";
	const recover = () =>
		updateSkillRunAfterControl(db, runId, "running", {
			restart: true,
			requireAdmissionMarker: true,
		});
	assert.equal(await recover(), true);
	assert.equal(startedAt(runId), "2026-07-11T00:00:02.000Z");
	assert.equal(
		await reconcileSkillRun(db, runId, {
			status: "completed",
			result: { ok: true },
			error: null,
		}),
		true,
	);
	assert.equal(await recover(), false);
	assert.equal((await getSkillRun(db, runId))?.status, "completed");
	const receipt = sqlite
		.prepare(
			"SELECT outcome_status AS outcomeStatus, proof_ref AS proofRef FROM tedi_rationale_records WHERE id = 'completed-workflow-receipt-rationale'",
		)
		.get() as { outcomeStatus: string; proofRef: string };
	assert.equal(receipt.outcomeStatus, "partial");
	assert.deepEqual(JSON.parse(receipt.proofRef), { kind: "run", ref: runId });
});

test("a token refresh failure does not prevent reserving a restart epoch", async () => {
	const { db } = createLifecycleDb();
	assert.equal(
		await reserveSkillRunExecutionEpoch(
			db,
			"run-revoked-token-collision",
			0,
			"restart-token-refresh",
		),
		1,
	);
});

function projectQueuedRestart(db: D1Database, runId: string) {
	return updateSkillRunAfterControl(db, runId, "queued", {
		restart: true,
		expectedExecutionEpoch: 1,
		requireRestartIntent: true,
	});
}

test("aborting a restart clears the provisional run and the previous result and cost", async () => {
	const { sqlite, db } = createLifecycleDb();
	const intentTime = sqlite.query<{ at: string | null }, [string]>(
		"SELECT restart_requested_at AS at FROM skill_runs WHERE id = ?",
	);
	const abortedRun = sqlite.query<Record<string, string | null>, [string]>(
		`SELECT status, result, error, cost_summary, started_at, completed_at,
			paused_at, restart_requested_at, restart_command_id FROM skill_runs WHERE id = ?`,
	);
	for (const [runId, restartId, projectQueued] of [
		["run-stale-active", "restart-stale-active", true],
		["run-abort-terminal", "restart-abort-terminal", false],
	] as const) {
		assert.equal(
			await reserveSkillRunExecutionEpoch(db, runId, 0, restartId),
			1,
		);
		const intent = intentTime.get(runId);
		assert.ok(intent?.at);
		if (projectQueued) {
			assert.equal(await projectQueuedRestart(db, runId), true);
		}
		assert.equal(
			await finalizeAbortedSkillRunRestart(db, runId, 1, restartId),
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
			await finalizeAbortedSkillRunRestart(db, runId, 1, restartId),
			false,
		);
	}
});

test("restart projection replays keep the start time and cannot regress a completed epoch", async () => {
	const { sqlite, db, startedAt } = createLifecycleDb();
	const project = () => projectQueuedRestart(db, "run-cas");
	assert.equal(
		await reserveSkillRunExecutionEpoch(db, "run-cas", 0, "restart-1"),
		1,
	);
	assert.equal(await project(), true);
	const firstRestartStartedAt = startedAt("run-cas");
	assert.notEqual(firstRestartStartedAt, "2026-07-11T00:00:00.000Z");
	assert.equal(await project(), true);
	assert.equal(startedAt("run-cas"), firstRestartStartedAt);
	assert.equal(await clearSkillRunRestartIntent(db, "run-cas", 1), true);
	assert.equal(
		await reconcileSkillRun(db, "run-cas", {
			status: "completed",
			result: { epoch: 1 },
			expectedExecutionEpoch: 1,
		}),
		true,
	);
	assert.equal(
		await reconcileSkillRun(db, "run-cas", {
			status: "running",
			expectedExecutionEpoch: 1,
		}),
		false,
	);
	assert.equal(
		await updateSkillRunAfterControl(db, "run-cas", "queued", {
			expectedExecutionEpoch: 1,
		}),
		false,
	);
	// The restart handler's late reset after the intent fence was released.
	assert.equal(await project(), false);
	assert.equal(
		await reserveSkillRunExecutionEpoch(db, "run-cas", 1, "restart-2"),
		2,
	);
	assert.equal(
		await reconcileSkillRun(db, "run-cas", {
			status: "failed",
			error: "stale epoch one poll",
			expectedExecutionEpoch: 1,
		}),
		false,
	);
	const row = sqlite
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
	assert.equal(row.execution_epoch, 2);
	assert.equal(row.status, "completed");
	assert.deepEqual(JSON.parse(row.result), { epoch: 1 });
	assert.equal(row.error, null);
	assert.equal(row.restart_command_id, "restart-2");
});

test("an approval decision cannot be replayed with a different payload, and a new epoch gets a fresh decision", async () => {
	await using fixture = await workflowCoreFixture("approval-run", "running");
	const { db, engine } = fixture;
	const request = {
		db,
		runId: "approval-run",
		executionEpoch: 0,
		approvalId: "publish/approval 1",
		decision: "approved" as const,
		reason: "sources verified",
		payload: { reviewer: "operator", score: 1 },
	};
	const claim = await claimWorkflowApprovalDecision(request);
	await assert.rejects(
		claimWorkflowApprovalDecision({
			...request,
			payload: { ...request.payload, score: 2 },
		}),
		/different decision, reason, or payload/,
	);
	assert.ok(claim.pendingContent);
	await finalizeWorkflowApprovalDecision({
		...request,
		path: claim.path,
		requestDigest: claim.requestDigest,
		pendingContent: claim.pendingContent,
		delivered: true,
	});
	assert.equal(
		(
			await claimWorkflowApprovalDecision({
				...request,
				payload: { score: 1, reviewer: "operator" },
			})
		).deduplicated,
		true,
	);
	await engine.exec("UPDATE skill_runs SET execution_epoch = 1");
	assert.equal(
		(await claimWorkflowApprovalDecision({ ...request, executionEpoch: 1 }))
			.deduplicated,
		false,
	);
});

test("a restart id cannot be reused for a different start point, and an accepted restart cannot be rejected", async () => {
	await using fixture = await createRestartReceiptFixture("operator/restart 1");
	const request = {
		...fixture.request,
		from: { name: "publish", count: 2, type: "do" as const },
	};
	const claim = await recordRestartReceipt(request, "accepted", 4);
	await assert.rejects(
		claimWorkflowRestart({ ...request, from: { ...request.from, count: 3 } }),
		isRestartConflict(/different from request/),
	);
	await assert.rejects(
		finalizeWorkflowRestart({
			...request,
			...claim,
			result: { status: "rejected" },
		}),
		isRestartConflict(),
	);
});

test("the restart barrier holds until the restarted epoch's own terminal outcome matches the engine", async () => {
	await using fixture = await createRestartReceiptFixture("accepted");
	const { request } = fixture;
	await recordRestartReceipt(request, "accepted", 4);
	const restartBarrier = {
		restartRequestedAt: "2026-07-11T10:00:00.000Z",
		acceptedRestart: (await claimWorkflowRestart(request)).receipt,
		executionEpochOutcome: null,
		engineTerminalFingerprint: null,
	};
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
			workflowRestartBarrierState({
				...input,
				engineTerminalFingerprint: "old",
			}),
			"blocked",
		);
		assert.equal(
			workflowRestartBarrierState({
				...input,
				engineTerminalFingerprint: "new",
			}),
			"released",
		);
	}
	assert.equal(
		workflowRestartBarrierState({ ...restartBarrier, engineStatus: "running" }),
		"released",
	);
});

test("an ambiguous restart blocks reuse until start evidence proves it was accepted", async () => {
	await using fixture = await createRestartReceiptFixture("restart-unknown");
	const { request } = fixture;
	await recordRestartReceipt(request, "unknown", 5);
	await assert.rejects(claimWorkflowRestart(request), (error: unknown) => {
		assert.ok(error instanceof WorkflowRestartConflictError);
		assert.equal(error.receiptStatus, "unknown");
		return true;
	});
	const recovered = await resolveAcceptedWorkflowRestart({
		db: request.db,
		runId: request.runId,
		executionEpoch: 5,
		restartCommandId: request.restartId,
		executionEpochStarted: true,
	});
	assert.equal(recovered?.status, "accepted");
	assert.equal(recovered?.executionEpoch, 5);
});

test("an operator abort must match the ambiguous restart and cannot be replayed with a different reason", async () => {
	await using fixture = await createRestartReceiptFixture(
		"restart-operator-abort",
	);
	const request = {
		...fixture.request,
		from: { name: "publish", count: 2, type: "do" as const },
	};
	await recordRestartReceipt(request, "unknown", 6);
	await assert.rejects(
		abortAmbiguousWorkflowRestart({
			...request,
			executionEpoch: 6,
			from: { ...request.from, count: 3 },
			reason: "verified no new epoch start evidence",
		}),
		isRestartConflict(/does not match/),
	);
	await abortAmbiguousWorkflowRestart({
		...request,
		executionEpoch: 6,
		reason: "verified no new epoch start evidence",
	});
	await assert.rejects(
		abortAmbiguousWorkflowRestart({
			...request,
			executionEpoch: 6,
			reason: "a different audit reason",
			dedupeOnly: true,
		}),
		isRestartConflict(/different reason/),
	);
});

test("a dedupe-only abort never mutates a pending restart receipt", async () => {
	await using fixture = await createRestartReceiptFixture(
		"restart-inactive-pending",
	);
	const { request, readReceipt } = fixture;
	const claim = await claimBoundRestart(request, 7);
	await assert.rejects(
		abortAmbiguousWorkflowRestart({
			...request,
			executionEpoch: 7,
			reason: "must not mutate an inactive pending receipt",
			dedupeOnly: true,
		}),
		isRestartConflict(/no matching completed operator abort/),
	);
	assert.equal(await readReceipt(claim.path), claim.pendingContent);
});

test("an operator abort loses to a restart accepted between its read and its write", async () => {
	await using fixture = await createRestartReceiptFixture("restart-abort-cas");
	const { request, engine, readReceipt } = fixture;
	const { path } = await recordRestartReceipt(request, "unknown", 7);
	const update = request.db.update.bind(request.db);
	let acceptance: ReturnType<typeof engine.query> | undefined;
	// Both clients use the fixture's serial session. Queue acceptance after
	// abort reads the old receipt and before it dispatches the guarded update.
	const updateSpy = spyOn(request.db, "update").mockImplementationOnce(
		(table) => {
			acceptance = engine.query(
				`UPDATE skill_run_artifacts
			 SET content_inline = jsonb_set(content_inline::jsonb, '{status}', '"accepted"')::text,
			     outcome = 'success'
			 WHERE run_id = $1 AND path = $2`,
				[request.runId, path],
			);
			return update(table);
		},
	);
	try {
		await assert.rejects(
			abortAmbiguousWorkflowRestart({
				...request,
				executionEpoch: 7,
				reason: "operator attempted abort during acceptance race",
			}),
			isRestartConflict(/receipt changed/),
		);
	} finally {
		updateSpy.mockRestore();
	}
	assert.equal((await acceptance)?.affectedRows, 1);
	assert.equal(
		JSON.parse((await readReceipt(path)) ?? "null").status,
		"accepted",
	);
});

test("a rejected restart replays as rejected instead of being retried", async () => {
	const runId = "rejected-restart-run";
	await using fixture = await workflowCoreFixture(runId, "running");
	const request = { db: fixture.db, runId, restartId: "restart-rejected" };
	await recordRestartReceipt(request, "rejected", 6);
	const replay = await claimWorkflowRestart(request);
	assert.equal(replay.deduplicated, true);
	assert.equal(replay.receipt.status, "rejected");
});

function createUsageStampDb() {
	const sqlite = createTestDatabase(
		skillEntries,
		skillRuns,
		skillUsageEvents,
		skillRunArtifacts,
		tediRationaleRecords,
	);
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content)
		VALUES ('skill-stamp', 'org-1', 'tedi-1', 'Stamped skill', 'stamped-skill', '# Skill');
		INSERT INTO skill_runs (
			id, organization_id, skill_id, tedi_id, workflow_instance_id,
			runtime_environment, status, workflow_source, skill_doc, started_at,
			completed_at
		) VALUES
			('run-crash', 'org-1', 'skill-stamp', 'tedi-1', 'wf-crash',
			 'production', 'completed', 'export default {}', '# Skill',
			 '2026-07-16T00:00:00.000Z', '2026-07-16T00:05:00.000Z'),
			('run-race-stamp', 'org-1', 'skill-stamp', 'tedi-1', 'wf-race',
			 'production', 'running', 'export default {}', '# Skill',
			 '2026-07-16T01:00:00.000Z', NULL);
	`);
	const usageEvents = (runId: string) =>
		sqlite
			.prepare(
				`SELECT execution_epoch AS executionEpoch, outcome, error
				   FROM skill_usage_events WHERE run_id = ? ORDER BY execution_epoch ASC`,
			)
			.all(runId) as Array<{
			executionEpoch: number;
			outcome: string;
			error: string | null;
		}>;
	return { sqlite, usageEvents };
}

test("a reconciler that crashed after the terminal write still gets exactly one usage stamp", async () => {
	const { sqlite, usageEvents } = createUsageStampDb();
	const db = createD1Facade(sqlite);
	for (let pass = 0; pass < 2; pass++) {
		assert.equal(
			await reconcileSkillRun(db, "run-crash", {
				status: "completed",
				result: { ok: true },
			}),
			false,
		);
	}
	assert.deepEqual(
		usageEvents("run-crash").map((row) => [row.executionEpoch, row.outcome]),
		[[0, "success"]],
	);
	assert.equal(
		(
			sqlite
				.prepare(
					"SELECT success_count AS successCount FROM skill_entries WHERE id = 'skill-stamp'",
				)
				.get() as { successCount: number }
		).successCount,
		1,
	);
});

test("a restart that lands mid-stamp does not move the usage stamp onto the restarted epoch", async () => {
	const { sqlite, usageEvents } = createUsageStampDb();
	let raceArmed = true;
	const racingDb: D1Database = {
		...createD1Facade(sqlite),
		prepare: (query: string) => {
			if (
				raceArmed &&
				/^\s*select/i.test(query) &&
				query.includes('from "skill_runs"')
			) {
				raceArmed = false;
				sqlite
					.prepare(
						`UPDATE skill_runs
						    SET execution_epoch = execution_epoch + 1,
						        restart_requested_at = '2026-07-16T01:01:00.000Z',
						        restart_command_id = 'restart-race'
						  WHERE id = 'run-race-stamp'`,
					)
					.run();
			}
			return createD1Facade(sqlite).prepare(query);
		},
	} as unknown as D1Database;
	assert.equal(
		await reconcileSkillRun(racingDb, "run-race-stamp", {
			status: "failed",
			error: "step boom",
		}),
		true,
	);
	assert.deepEqual(usageEvents("run-race-stamp"), [
		{ executionEpoch: 0, outcome: "failure", error: "step boom" },
	]);
	// The restarted epoch later completes and stamps its own slot.
	sqlite
		.prepare(
			`UPDATE skill_runs
			    SET status = 'running', error = NULL,
			        restart_requested_at = NULL, restart_command_id = NULL
			  WHERE id = 'run-race-stamp'`,
		)
		.run();
	assert.equal(
		await reconcileSkillRun(createD1Facade(sqlite), "run-race-stamp", {
			status: "completed",
			result: { ok: true },
			expectedExecutionEpoch: 1,
		}),
		true,
	);
	assert.deepEqual(
		usageEvents("run-race-stamp").map((row) => [
			row.executionEpoch,
			row.outcome,
		]),
		[
			[0, "failure"],
			[1, "success"],
		],
	);
});

test("only an explicit provider confirmation counts as confirmed, and failed or canceled MCP results are final", () => {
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
		{ completionEvidence: { status: "succeeded" } },
		{ completionEvidence: { providerConfirmation: "   " } },
		{ completionEvidence: { evidenceRefs: ["gmail-message:18f0a1"] } },
		{ completionEvidence: { providerConfirmation: 123 } },
	]) {
		assert.equal(inspectMcpProviderConfirmation(result), "unknown");
	}
	// The provider's own retryable flag must not reopen a failed operation.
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
});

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

test("a wholly refused capability stops the workflow, but transient failures and successful retries do not", () => {
	assert.equal(
		fullyRefusedWorkflowStep([
			callReceipt("judge", "failed", 1, "MCP_INPUT_REQUIRED"),
		]),
		"judge",
	);
	// "no side effect was executed" is an outage, not a denial.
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
		"budget_denied",
	]) {
		assert.equal(
			fullyRefusedWorkflowStep([
				callReceipt("research", "succeeded"),
				callReceipt("judge", "failed", 1, message),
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
	assert.equal(
		fullyRefusedWorkflowStep([callReceipt("fetch", "failed", 1, "HTTP 429")]),
		null,
	);
	// The explicit flag prevents a DNS error from looking like a denial.
	assert.equal(
		fullyRefusedWorkflowStep([
			{
				...callReceipt(
					"fetch",
					"failed",
					1,
					"getaddrinfo ENOTFOUND unauthorized.example",
				),
				refused: false,
			},
		]),
		null,
	);
	assert.equal(
		fullyRefusedWorkflowStep([
			{ ...callReceipt("fetch", "failed"), refused: true },
			{ ...callReceipt("fetch", "failed"), refused: false },
		]),
		null,
	);
	// Any success in the step, in either order or on a retry, clears the refusal.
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
});

test("call receipt listing pages past its limit without loss and ignores other runs and epochs", async () => {
	await using fixture = await workflowCoreFixture();
	const { db, engine } = fixture;
	await engine.exec(`
		INSERT INTO skill_runs (id, workflow_instance_id, organization_id, skill_id, tedi_id, runtime_environment)
		VALUES ('run-receipts', 'run-receipts', 'org-1', 'skill-1', 'tedi-1', 'production'),
			('other-run', 'other-run', 'org-1', 'skill-1', 'tedi-1', 'production');
		INSERT INTO skill_run_artifacts (id, run_id, path, content_inline)
		SELECT 'receipt-' || i, 'run-receipts',
			'epochs/2/steps/read/1/attempts/1/calls/run/' || lpad(i::text, 3, '0') || '.json', '{}'
		FROM generate_series(0, 204) AS n(i);
		INSERT INTO skill_run_artifacts (id, run_id, path, content_inline) VALUES
			('other-run', 'other-run', 'epochs/2/steps/read/1/attempts/1/calls/run/999.json', '{}'),
			('other-epoch', 'run-receipts', 'epochs/1/steps/read/1/attempts/1/calls/run/999.json', '{}');
	`);
	const list = (after: string) =>
		listWorkflowCallReceiptStorage(db, "org-1", "run-receipts", 2, after);
	const firstPage = await list("");
	assert.equal(firstPage.length, 200);
	assert.equal((await list(firstPage.at(-1)!.path)).length, 5);
});

test("an accepted restart that never started is retired instead of being admitted twice", async () => {
	const { checkUnstartedRestartRetirement } =
		await import("./workflow-restart-retirement.test");
	await checkUnstartedRestartRetirement(
		skillWorkflowFactory,
		workflowCoreFixture,
	);
}, 120_000);
