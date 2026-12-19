import assert from "node:assert/strict";
import type { CodemodeRuntimeHandle } from "@cloudflare/codemode";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { memoryStorage, tediDo } from "../test/tedi-do";
import { ComputerCodeRouting } from "./computer-codemode-routing";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import {
	durableCodeCorrelationKey,
	type DurableCodeRunCorrelation,
} from "./durable-codemode-lifecycle";

const OPERATOR = { kind: "operator", key: "operator" } as const;
const CONVERSATION = { kind: "conversation", key: "session-a" } as const;

type Execution = Awaited<
	ReturnType<CodemodeRuntimeHandle["executions"]>
>[number];
type Runtime = Pick<
	CodemodeRuntimeHandle,
	"executions" | "approve" | "reject" | "rollback"
>;

// Script SDK responses and record mutations. The authority under test decides
// whether to call the SDK and which workspace to use.
function fakeRuntime() {
	const executions = new Map<string, Execution>();
	const mutations: unknown[][] = [];
	const runtime: Runtime = {
		executions: async () => [...executions.values()],
		async approve(input) {
			mutations.push(["approve", input]);
			return {
				status: "completed",
				executionId: input.executionId,
				result: null,
			};
		},
		async reject(input) {
			mutations.push(["reject", input]);
			return true;
		},
		async rollback(input) {
			mutations.push(["rollback", input]);
		},
	};
	return { executions, mutations, runtime };
}

function harness(tediId = "tedi-unit-a") {
	const storage = memoryStorage();
	const operator = fakeRuntime();
	const conversation = fakeRuntime();
	const workspaces = new Map<string, ReturnType<typeof fakeRuntime>>([
		[OPERATOR.key, operator],
		[CONVERSATION.key, conversation],
	]);
	const workspace = (scope: ComputerWorkspaceScope) =>
		workspaces.get(scope.key)!;
	const runtimeFor = async (scope: ComputerWorkspaceScope) =>
		workspace(scope).runtime;
	const routing = new ComputerCodeRouting(
		storage as unknown as ConstructorParameters<typeof ComputerCodeRouting>[0],
		runtimeFor,
	);
	const events: TediRuntimeEvent[] = [];
	const proposals: Array<Record<string, unknown>> = [];
	const agent = tediDo({
		state: { tediId, orgId: "org-unit-a", slug: tediId },
		ctx: { storage },
		eventOutbox: {
			publish: async (event: TediRuntimeEvent) => events.push(event),
			publishTerminal: async (event: TediRuntimeEvent) => events.push(event),
		},
		computerCodeRouting: routing,
		getDurableCodemodeRuntime: runtimeFor,
		proposeCodemodeExecuteApproval: async (input: Record<string, unknown>) => {
			proposals.push(input);
			return null;
		},
	});
	async function seed(
		scope: ComputerWorkspaceScope,
		id: string,
		status: Execution["status"],
		{
			record = true,
			log = [],
		}: { record?: boolean; log?: Execution["log"] } = {},
	) {
		workspace(scope).executions.set(id, {
			id,
			code: "async () => null",
			status,
			log,
			createdAt: 1,
			updatedAt: 1,
		});
		await routing.register(scope.key, scope);
		if (record) await routing.record(id, scope);
	}
	return { agent, storage, operator, conversation, events, proposals, seed };
}

const correlation = {
	codeHash: "hash-a",
	conversationId: "conv-a",
	runId: "child-run-a",
	sessionKey: CONVERSATION.key,
	homeRunId: "home-run-a",
} satisfies DurableCodeRunCorrelation;

// Successful approval uses the recorded workspace and resolves the correlated run.
{
	const { agent, seed, storage, operator, conversation, events } = harness();
	const executionId = "exec-approve";
	await seed(CONVERSATION, executionId, "paused");
	await storage.put(durableCodeCorrelationKey(executionId), correlation);
	assert.equal(
		(await agent.approveDurableCodeExecution(executionId)).status,
		"completed",
	);
	assert.deepEqual(conversation.mutations, [["approve", { executionId }]]);
	assert.deepEqual(operator.mutations, []);
	assert.deepEqual(
		events.map(({ kind, runId, conversationId }) => [
			kind,
			runId,
			conversationId,
		]),
		["tool.completed", "approval.resolved", "run.completed"].map((kind) => [
			kind,
			correlation.runId,
			correlation.conversationId,
		]),
	);
	assert.equal(events[1]?.payload?.homeRunId, correlation.homeRunId);
}

// The same paused SDK response bridges only when there is a Home run.
{
	const { agent, seed, storage, conversation, proposals } = harness();
	const executionId = "exec-chain";
	await seed(CONVERSATION, executionId, "paused");
	conversation.runtime.approve = async () => ({
		status: "paused",
		executionId,
		pending: [
			{ executionId, seq: 1, connector: "mcp", method: "call_tool", args: {} },
		],
	});
	assert.equal(
		(await agent.approveDurableCodeExecution(executionId)).status,
		"paused",
	);
	assert.equal(proposals.length, 0);

	const key = durableCodeCorrelationKey(executionId);
	await storage.put(key, correlation);
	await agent.approveDurableCodeExecution(executionId);
	assert.equal(proposals.length, 1);
	const [proposal] = proposals;
	assert.equal(proposal!.executionId, executionId);
	assert.equal(proposal!.homeRunId, correlation.homeRunId);
	assert.equal(proposal!.pendingSeq, 1);
	const stored = await storage.get<DurableCodeRunCorrelation>(key);
	assert.ok(stored?.approvalRequestId);
	assert.equal(stored.approvalRequestId, proposal!.approvalRequestId);
}

// A terminal run with stale pending work must not reach SDK rejection.
{
	const { agent, seed, operator, events } = harness();
	const executionId = "exec-reject";
	const log: Execution["log"] = [
		{
			seq: 2,
			connector: "mcp",
			method: "call_tool",
			state: "pending",
			args: {},
			requiresApproval: true,
		},
	];
	await seed(OPERATOR, executionId, "error", { log });
	assert.equal(
		(await agent.rejectDurableCodeExecution(executionId, 2)).ok,
		false,
	);
	assert.deepEqual(operator.mutations, []);
	assert.deepEqual(
		events.map((event) => event.payload?.status ?? event.kind),
		["unchanged"],
	);

	await seed(OPERATOR, executionId, "paused", { log });
	assert.equal(
		(await agent.rejectDurableCodeExecution(executionId, 2)).ok,
		true,
	);
	assert.deepEqual(operator.mutations, [["reject", { executionId, seq: 2 }]]);
}

// Rollback must not reach the SDK for a live or pruned run.
{
	const { agent, seed, operator, events } = harness();
	const executionId = "exec-rollback";
	for (const status of ["paused", "running"] as const) {
		await seed(OPERATOR, executionId, status);
		await assert.rejects(agent.rollbackDurableCodeExecution(executionId), {
			message: new RegExp(`still ${status}`),
		});
	}
	operator.executions.delete(executionId);
	await assert.rejects(
		agent.rollbackDurableCodeExecution(executionId),
		/execution_not_found/,
	);
	assert.deepEqual(operator.mutations, []);
	assert.deepEqual(events, []);

	const terminalStatuses = ["completed", "rejected", "error"] as const;
	for (const status of terminalStatuses) {
		await seed(OPERATOR, status, status);
		await agent.rollbackDurableCodeExecution(status);
	}
	assert.deepEqual(
		operator.mutations,
		terminalStatuses.map((executionId) => ["rollback", { executionId }]),
	);
}

// Execution ownership is local to each tedi's DO, even for an existing ID.
{
	const local = harness();
	const other = harness("tedi-unit-b");
	const executionId = "exec-other-tedi";
	await other.seed(OPERATOR, executionId, "paused");
	await local.seed(OPERATOR, "exec-local", "paused");
	const { agent } = local;
	for (const operation of [
		() => agent.approveDurableCodeExecution(executionId),
		() => agent.rejectDurableCodeExecution(executionId, 0),
		() => agent.rollbackDurableCodeExecution(executionId),
	]) {
		await assert.rejects(operation, /workspace is unavailable/);
	}
	await assert.rejects(
		agent.approveDurableCodeExecution(""),
		/execution ID is required/,
	);
	assert.deepEqual(local.operator.mutations, []);
	assert.deepEqual(other.operator.mutations, []);
	assert.deepEqual(local.events, []);
}

// Recovery finds an unrecorded owner and pins it; a new ambiguous ID fails closed.
{
	const { agent, seed, operator, conversation } = harness();
	const recovered = "exec-unrecorded";
	await seed(CONVERSATION, recovered, "paused", { record: false });
	await agent.approveDurableCodeExecution(recovered);
	await seed(OPERATOR, recovered, "paused", { record: false });
	await agent.approveDurableCodeExecution(recovered);

	const ambiguous = "exec-ambiguous";
	await seed(CONVERSATION, ambiguous, "paused", { record: false });
	await seed(OPERATOR, ambiguous, "paused", { record: false });
	await assert.rejects(
		agent.approveDurableCodeExecution(ambiguous),
		/ambiguous workspace ownership/,
	);
	assert.deepEqual(conversation.mutations, [
		["approve", { executionId: recovered }],
		["approve", { executionId: recovered }],
	]);
	assert.deepEqual(operator.mutations, []);
}

// The audit carries the denial reason and host under the active turn. A recorder
// failure must not replace the denial with an exception.
{
	const recorded: TediRuntimeEvent[] = [];
	const errors: unknown[] = [];
	const warnings: string[] = [];
	const { warn, error } = console;
	const agent = tediDo({
		resolveTurnTelemetry: async () => ({
			tediId: "tedi-unit-a",
			runId: "run-egress",
			conversationId: "conv-egress",
			platform: {
				recordRuntimeEvent: async (event: TediRuntimeEvent) => {
					recorded.push(event);
					throw new Error("audit down");
				},
			},
		}),
	});
	console.warn = (message: string) => warnings.push(message);
	console.error = (entry: unknown) => errors.push(entry);
	try {
		await agent.recordBrowserEgressDenial(
			"browser_navigate",
			{ hostname: "blocked.example.test", reason: "hostname_blocked" },
			null,
		);
	} finally {
		console.warn = warn;
		console.error = error;
	}
	assert.deepEqual(
		recorded.map(({ kind, runId, payload }) => ({ kind, runId, payload })),
		[
			{
				kind: "browser.egress.deny",
				runId: "run-egress",
				payload: {
					toolName: "browser_navigate",
					hostname: "blocked.example.test",
					reason: "hostname_blocked",
				},
			},
		],
	);
	assert.equal(
		(errors[0] as { event?: string } | undefined)?.event,
		"tedi.browser.egress_denial_audit_failed",
	);
	assert.match(
		warnings[0] ?? "",
		/host=blocked\.example\.test reason=hostname_blocked/,
	);
}
