import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { buildWorkMentionRequest } from "../../api/src/jobs/tedi-context-wake";
import { buildWorkRoutingRequest } from "../../api/src/jobs/work-routing";
import {
	facetWorkflowTurnProbe,
	mcpFacetTurnProbe,
	memoryStorage,
	tediDo,
	workflowImageBucketProbe,
} from "../test/tedi-do";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-turn-identity";

// Native Workflow IDs are colon-free, at most 64 chars, and distinct even for
// long shared prefixes.
assert.ok(!buildWorkflowInstanceId("kern:req:abc-123").includes(":"));
assert.ok(buildWorkflowInstanceId("a".repeat(100)).length <= 64);
const longPrefix = "home:runtime-identity-collision-proof:";
assert.notEqual(
	buildWorkflowInstanceId(`${longPrefix}1782653623649:turn`),
	buildWorkflowInstanceId(`${longPrefix}1782653561799:turn`),
);

// Cancel-before-admission: native `terminate()` is not the durable fence
// because the matching inject can still be in flight. The run-id tombstone is
// written before termination and checked before Workflow creation and before
// assistant settlement.
const TENANT = { tediId: "tedi-1", orgId: "org-1" };
const RUN_ID = buildRunId("tedi-1", "req-1", "mcp");
const WORKFLOW_ID = buildWorkflowInstanceId("req-1");
const post = (path: string, body: unknown) =>
	new Request(`https://do.internal${path}`, {
		method: "POST",
		headers: { "X-Service-Binding": "true" },
		body: JSON.stringify(body),
	});
const inject = (agent: ReturnType<typeof tediDo>, body: object) =>
	agent.onRequest(post("/__internal/inject", { async: true, ...body }));
const cancel = (agent: ReturnType<typeof tediDo>) =>
	agent.onRequest(
		post("/__internal/cancel", { client_request_id: "req-1", run_id: RUN_ID }),
	);
// An async-inject parent with no cached turn and a working watchdog schedule.
const injectAgent = (fields: Record<string, unknown>) =>
	tediDo({
		state: { ...TENANT, slug: "acme" },
		ctx: { storage: memoryStorage() },
		sessionRepo: { findTurnByIdempotencyKey: () => null },
		async ensureIdentity() {},
		async schedule() {
			return { id: "watchdog" };
		},
		...fields,
	});

{
	const storage = memoryStorage();
	const order: string[] = [];
	const abort = new AbortController();
	abort.signal.addEventListener("abort", () => {
		order.push(`abort:tombstone=${storage.data.has(`wfcancel:${RUN_ID}`)}`);
	});
	const agent = tediDo({
		state: TENANT,
		ctx: { storage },
		activeTurnAborts: new Map([[RUN_ID, abort]]),
		async cascadeCancelFanout() {
			return { terminated: [] };
		},
		env: {
			CHAT_TURN_WORKFLOW: {
				async get(id: string) {
					assert.equal(id, WORKFLOW_ID);
					return {
						async status() {
							return { status: "running" };
						},
						async terminate() {
							order.push(
								`terminate:tombstone=${storage.data.has(`wfcancel:${RUN_ID}`)}`,
							);
						},
					};
				},
			},
		},
	});
	const response = await cancel(agent);
	assert.equal(response.status, 200);
	assert.deepEqual(order, ["abort:tombstone=true", "terminate:tombstone=true"]);
}

{
	// A tombstone that cannot be persisted must not abort or terminate anything.
	const storage = memoryStorage();
	storage.put = async () => {
		throw new Error("storage unavailable");
	};
	const abort = new AbortController();
	const agent = tediDo({
		state: TENANT,
		ctx: { storage },
		activeTurnAborts: new Map([[RUN_ID, abort]]),
		env: {
			CHAT_TURN_WORKFLOW: {
				async get() {
					throw new Error("must not terminate without a tombstone");
				},
			},
		},
	});
	const response = await cancel(agent);
	assert.equal(response.status, 500);
	assert.equal(abort.signal.aborted, false);
}

{
	// The cancel lands while the inject persists its dispatch context: the
	// re-check immediately before native Workflow creation must win.
	const storage = memoryStorage();
	const created: unknown[] = [];
	const cleared: string[] = [];
	const agent = injectAgent({
		ctx: { storage },
		async schedule() {
			// Interleaved cancel during dispatch-context persistence.
			await storage.put(`wfcancel:${RUN_ID}`, { runId: RUN_ID });
			return { id: "watchdog" };
		},
		async runWorkflow(...args: unknown[]) {
			created.push(args);
		},
		async clearWorkflowDispatch(id: string) {
			cleared.push(id);
		},
	});
	const response = await inject(agent, {
		text: "hello",
		client_request_id: "req-1",
	});
	assert.equal(response.status, 202);
	const body = (await response.json()) as Record<string, unknown>;
	assert.equal(body.canceled, true);
	assert.equal(body.accepted, false);
	assert.deepEqual(created, [], "a recorded cancel owns admission");
	assert.deepEqual(cleared, [WORKFLOW_ID]);
}

{
	// Assistant settlement observes the tombstone before materializing a row.
	const appended: unknown[] = [];
	const agent = tediDo({
		ctx: {
			storage: memoryStorage({ [`wfcancel:${RUN_ID}`]: { runId: RUN_ID } }),
		},
		async ensureIdentity() {},
		sessionHarness: {
			async appendTurn(...args: unknown[]) {
				appended.push(args);
				return true;
			},
		},
	});
	await agent.commitAssistantTurnImpl({
		sessionKey: "main",
		runId: RUN_ID,
		conversationId: "conversation",
		userTs: 1,
		userText: "hello",
		assistantText: "done",
		stopReason: "stop",
		toolCalls: [],
	});
	assert.deepEqual(appended, []);
}

// A started workflow can finish without an Agent SDK completion or error
// callback, so the started hook arms native-status reconciliation; a reset
// during arming must be retryable with the same schedule.

{
	const scheduled: unknown[][] = [];
	const storage = memoryStorage({
		[`wfctx:${WORKFLOW_ID}`]: { runId: RUN_ID, sessionKey: "main" },
	});
	const agent = tediDo({
		ctx: { storage },
		async schedule(...args: unknown[]) {
			scheduled.push(args);
			if (scheduled.length === 1)
				throw new Error(
					"Durable Object's isolate exceeded its memory limit and was reset",
				);
			return { id: "terminal-watchdog" };
		},
	});
	await assert.rejects(
		agent.markChatWorkflowStarted(WORKFLOW_ID, RUN_ID),
		/exceeded its memory limit/,
	);
	assert.equal(await agent.markChatWorkflowStarted(WORKFLOW_ID, RUN_ID), true);
	assert.equal(scheduled.length, 2);
	assert.deepEqual(scheduled[0], scheduled[1]);
	assert.deepEqual(scheduled[0]?.slice(1, 3), [
		"reconcileChatWorkflowTerminal",
		{ workflowInstanceId: WORKFLOW_ID, attempt: 0 },
	]);
	assert.equal(
		typeof (storage.data.get(`wfctx:${WORKFLOW_ID}`) as { startedAt?: number })
			.startedAt,
		"number",
	);
}

const IMAGE = {
	kind: "base64",
	data: "aGk=",
	mediaType: "image/png",
	fileName: "image.png",
};
// Real async admission retains compact references rather than dropping images.
{
	const store = workflowImageBucketProbe();
	const dispatched: Array<Record<string, unknown>> = [];
	const agent = injectAgent({
		name: "isolate-acme",
		env: { TEDI_STORAGE: store.bucket },
		async resolveAttachmentTurn() {
			return { content: "inspect this", images: [IMAGE] };
		},
		async runWorkflow(_name: string, params: Record<string, unknown>) {
			dispatched.push(params);
		},
		async getPlatformClient() {
			return { async recordRuntimeEvent() {} };
		},
	});
	const response = await inject(agent, {
		text: "inspect",
		client_request_id: "images",
		attachments: [
			{
				type: "image",
				content: "https://example.com/image.png",
				fileName: "image.png",
				mimeType: "image/png",
			},
		],
	});
	assert.equal(response.status, 202, await response.clone().text());
	assert.equal((dispatched[0]?.imageRefs as unknown[]).length, 1);
	assert.equal("images" in dispatched[0]!, false);
	assert.ok(store.objects.size > 0);
}
// A caller can ask for a longer turn. Its first delivery fixes the end; a retry
// (also from an older or newer caller) neither extends the turn nor is refused.
{
	const dispatched: Array<Record<string, unknown>> = [];
	const agent = injectAgent({
		name: "isolate-acme",
		async runWorkflow(_name: string, params: Record<string, unknown>) {
			dispatched.push(params);
		},
		async getPlatformClient() {
			return { async recordRuntimeEvent() {} };
		},
	});
	const send = (extra: object) => {
		const request = post("/__internal/inject", {
			async: true,
			text: "build it",
			client_request_id: "long",
			...extra,
		});
		request.headers.set("x-tedix-caller-trust", "member");
		return agent.onRequest(request);
	};
	assert.equal((await send({ time_limit_minutes: 600 })).status, 400);
	assert.equal((await send({ time_limit_minutes: 60 })).status, 202);
	assert.equal((await send({})).status, 202);
	const start = dispatched[0]?.userTs as number;
	const minutes = (value: number) => start + value * 60_000;
	const budget = {
		deadlineAt: minutes(57),
		closing: { noticeAt: minutes(47), until: minutes(59) },
	};
	assert.deepEqual(
		dispatched.map((params) => params.delegationBudget),
		dispatched.map(() => budget),
	);
}
// A mention and steward work, exactly as the API sends them, reach the model.
// The start guards are real here: a wrong field once stopped every such turn.
{
	const work = { id: "work-1", title: "Weekly notes", description: null };
	const env = { ENVIRONMENT: "production" };
	const wakes = {
		mention: buildWorkMentionRequest(
			work,
			{ id: "comment-1", body: "@Acme can you check this?" },
			{ id: "tedi-1", slug: "acme" },
			env,
		),
		steward: buildWorkRoutingRequest(
			{
				...work,
				workKind: "research",
				projectId: null,
				version: 1,
				doneWhen: "A note",
				tediId: "tedi-1",
				tediSlug: "acme",
				tediName: "Acme",
			},
			env,
		),
	};
	for (const [kind, wake] of Object.entries(wakes)) {
		const dispatched: Array<Record<string, unknown>> = [];
		const agent = injectAgent({
			name: "isolate-acme",
			async runWorkflow(_name: string, params: Record<string, unknown>) {
				dispatched.push(params);
			},
			async getPlatformClient() {
				return { async recordRuntimeEvent() {} };
			},
		});
		const response = await inject(agent, (await wake.json()) as object);
		assert.equal(response.status, 202, kind);
		const setup = mcpFacetTurnProbe();
		const turn = facetWorkflowTurnProbe({
			fields: {
				prepareMcpFacetTurn: (input: Record<string, unknown>) =>
					setup.prepareMcpFacetTurn(input),
			},
		});
		assert.equal((await turn.run(dispatched[0]!)).text, "done", kind);
		assert.equal(turn.facetInputs.length, 1, kind);
	}
}
// The Workflow starts while the queued record is being written, but the caller
// hears "accepted" only once that record is saved, and hears if it was not.
for (const saved of [true, false]) {
	const started = Promise.withResolvers<void>();
	const record = Promise.withResolvers<void>();
	const agent = injectAgent({
		name: "isolate-acme",
		async runWorkflow() {
			started.resolve();
		},
		async getPlatformClient() {
			return { recordRuntimeEvent: () => record.promise };
		},
	});
	let answered = false;
	const answer = inject(agent, {
		text: "hello",
		client_request_id: `record-${saved}`,
	}).then((response: Response) => {
		answered = true;
		return response;
	});
	await started.promise;
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(answered, false);
	if (saved) record.resolve();
	else record.reject(new Error("ledger unavailable"));
	assert.equal((await answer).status === 202, saved);
}
// Source-only parent fixture accepts the original upload, then persists the
// independent immutable cleanup claim before any R2 write. Native custody and
// eviction are tested separately under workerd.
async function originalImageFixture(status: string) {
	const store = workflowImageBucketProbe(),
		storage = memoryStorage();
	const scheduled: unknown[][] = [];
	let statusReads = 0;
	const agent = tediDo({
		state: TENANT,
		ctx: { storage },
		env: {
			TEDI_STORAGE: store.bucket,
			CHAT_TURN_WORKFLOW: {
				get: async () => {
					statusReads++;
					if (status === "not_found") throw new Error("(instance.not_found)");
					return { status: async () => ({ status }) };
				},
			},
		},
		schedule: async (...args: unknown[]) => {
			scheduled.push(args);
		},
	});
	await agent.runtimeAdmission().beginAcceptedTurn({
		runId: "run-1",
		sessionKey: "main",
		principalId: "tedi-1",
		input: { kind: "original-upload", text: "inspect" },
		expectedGeneration: 1,
	});
	const refs = await agent.prepareWorkflowImages(
		"run-1",
		"workflow-1",
		[IMAGE],
		"main",
	);
	await agent.imageCleanupJournal().beforeDispatch("run-1", "workflow-1");
	return { agent, store, storage, refs, scheduled, reads: () => statusReads };
}
const terminalInput = {
	workflowInstanceId: "workflow-1",
	runId: "run-1",
	intent: "terminal" as const,
};
for (const status of [
	"running",
	"complete",
	"errored",
	"terminated",
	"not_found",
]) {
	const f = await originalImageFixture(status);
	await f.storage.put("wfctx:workflow-1", { runId: "run-1" });
	await f.agent.cleanupChatWorkflowImages(terminalInput);
	assert.equal(
		f.store.deleted.length,
		0,
		"live original consumer retains images",
	);
	await f.storage.delete("wfctx:workflow-1");
	await f.agent.cleanupChatWorkflowImages(terminalInput);
	assert.equal(
		f.store.deleted.length > 0,
		["complete", "errored", "terminated"].includes(status),
	);
	if (status === "running" || status === "not_found")
		assert.ok(
			f.scheduled.length > 0,
			"original cleanup authority permits bounded status retry",
		);
	if (status === "not_found") {
		await f.storage.put("wfcancel:run-1", { runId: "run-1" });
		await f.agent.cleanupChatWorkflowImages({
			...terminalInput,
			intent: "cancelled",
		});
		assert.equal(
			f.store.objects.size,
			0,
			"independent original cleanup survives chat cancellation",
		);
	}
}
// Unknown provider delete ACK is not a license to repeat the effect.
{
	const f = await originalImageFixture("complete");
	let deletes = 0;
	const originalDelete = f.store.bucket.delete;
	f.store.bucket.delete = async () => {
		deletes++;
		throw new Error("R2 acknowledgement unavailable");
	};
	await f.agent.cleanupChatWorkflowImages(terminalInput);
	assert.equal(deletes, 1);
	assert.equal(f.scheduled.length, 0);
	assert.ok(f.store.objects.size > 0);
	f.store.bucket.delete = originalDelete;
	await f.agent.imageCleanupJournal().redrive();
	// The real delete is restored, so any repeat would empty the bucket.
	await f.agent.cleanupChatWorkflowImages(terminalInput);
	assert.ok(f.store.objects.size > 0, "unknown effect remains unresolved");
}
// A foreign workflow cannot use an actual original cleanup claim.
{
	const f = await originalImageFixture("complete");
	await f.agent.cleanupChatWorkflowImages({
		...terminalInput,
		workflowInstanceId: "foreign-complete-workflow",
	});
	assert.equal(f.reads(), 0);
	assert.equal(f.store.objects.size, 2);
}
// Historical claimless markers stay blocked even when cancellation and terminal status exist.
{
	const storage = memoryStorage({
		"wfimages:run-1": { hasImages: true, workflowInstanceId: "workflow-1" },
		"wfcancel:run-1": true,
	});
	const store = workflowImageBucketProbe();
	store.objects.set(
		"__runtime/workflow-images/tedi-1/run-1/unknown",
		"private",
	);
	const agent = tediDo({
		state: TENANT,
		ctx: { storage },
		env: { TEDI_STORAGE: store.bucket },
	});
	await agent.cleanupChatWorkflowImages({
		...terminalInput,
		intent: "cancelled",
	});
	assert.equal(store.deleted.length, 0);
	assert.equal(
		agent.runtimeAdmission().gate.claim("workflow-image-cleanup:run-1"),
		null,
	);
}

// A cached assistant is not delivery proof until its original queued evidence
// is visible. Replaying a failed result must keep the failed outcome.
for (const kind of ["run.completed", "run.failed"]) {
	const calls: string[] = [];
	const expectedRun = buildRunId("tedi-1", "cached-wake", "mcp");
	const agent = injectAgent({
		sessionRepo: {
			findTurnByIdempotencyKey: () => ({ content: "cached", ts: 1 }),
		},
		eventOutbox: {
			async redriveRun(run: string) {
				assert.equal(run, expectedRun);
				calls.push("restore");
				return false;
			},
		},
		async getPlatformClient() {
			return {
				async listRuntimeEvents({ runId }: { runId: string }) {
					assert.equal(runId, expectedRun);
					assert.deepEqual(calls, ["restore"]);
					calls.push("read");
					return {
						events: [{ kind, payload: {}, createdAt: "2026-11-03T00:00:00Z" }],
					};
				},
			};
		},
		async runWorkflow() {
			assert.fail("a cached wake must not dispatch inference again");
		},
	});
	const response = await inject(agent, {
		text: "original recovery request",
		client_request_id: "cached-wake",
	});
	assert.deepEqual(calls, ["restore", "read"]);
	assert.equal(response.status, kind === "run.completed" ? 200 : 500);
	const receipt = (await response.json()) as Record<string, unknown>;
	assert.equal(receipt.run_id, expectedRun);
	if (kind === "run.failed") assert.equal(receipt.outcome, "failed");
}
