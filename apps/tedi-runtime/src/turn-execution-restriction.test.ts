import "../test/mocked-core-store";
import { SkillGuidanceTurnGate } from "./skill-guidance-store-do";
import { buildRetrievalCorpus } from "./skill-retrieval-corpus-store-do";
import assert from "node:assert/strict";
import {
	resolveTurnExecutionRestriction,
	assertOriginalExecutionRestriction,
	recordRestrictedProviderCall,
} from "./turn-execution-restriction";
import {
	facetRunnerProbe,
	mcpFacetTurnProbe,
	MCP_FACET_TURN_INPUT,
	memoryStorage,
	tediDo,
	nativeToolMarkers,
} from "../test/tedi-do";
const restriction = { tools: "none", learning: "disabled" } as const;
assert.throws(() =>
	resolveTurnExecutionRestriction({ tools: "none" }, { sessionKey: "main" }),
);
for (const input of [
	{ sessionKey: "workflow:synth:fixture" },
	{ sessionKey: "evidence:judge:fixture" },
	{ sessionKey: "main", evaluation: {} },
]) {
	assert.throws(
		() => resolveTurnExecutionRestriction(restriction, input),
		/ordinary chat turn/,
	);
}

// Historical replies without an admission record cannot be served as restricted.
await assert.rejects(
	() =>
		assertOriginalExecutionRestriction(
			memoryStorage() as unknown as DurableObjectStorage,
			"historical",
			restriction,
			true,
		),
	/unavailable/,
);

// A populated parent registry or an unsafe SDK call must fail before dispatch.
const noToolChoice = { type: "none" } as const;
for (const change of [
	{ facetToolCount: 1 },
	{ call: { tools: [], toolChoice: { type: "auto" as const } } },
	{ call: { tools: undefined, toolChoice: noToolChoice } },
]) {
	await assert.rejects(
		() =>
			recordRestrictedProviderCall({
				storage: memoryStorage() as unknown as DurableObjectStorage,
				runId: "run",
				providerAttemptId: "attempt",
				restriction,
				facetToolCount: 0,
				call: { tools: [], toolChoice: noToolChoice },
				...change,
			}),
		/tool surface is not empty/,
	);
}

// Tool preparation has separate paths for full turns and registry restoration.
for (const toolsOnly of [false, true]) {
	const prepare = mcpFacetTurnProbe();
	const input = { ...MCP_FACET_TURN_INPUT, toolsOnly };
	assert.ok(
		Object.keys((await prepare.prepareMcpFacetTurn(input)).tools).length,
	);
	assert.deepEqual(
		(
			await prepare.prepareMcpFacetTurn({
				...input,
				executionRestriction: restriction,
			})
		).tools,
		{},
	);
}

const limited = facetRunnerProbe();
await limited.agent.runConversationFacetTurn({
	sessionKey: "main",
	guardedUserText: "question",
	userTs: 1,
	system: "ORIGINAL PERSONA",
	runId: "run-1",
	maxSteps: 8,
	tools: {
		write: {
			execute: async () => {
				throw Error("must not run");
			},
		},
	},
	surface: "mcp",
	executionRestriction: restriction,
});
assert.deepEqual(limited.registryDuringTurn(), {});

async function commit(restricted: boolean) {
	const calls: string[] = [];
	const a = tediDo({
		ctx: { storage: memoryStorage(), waitUntil() {} },
		keepAliveWhile: (run: () => Promise<unknown>) => run(),
		mcpRuntime: null,
		async ensureIdentity() {},
		sessionHarness: {
			appendTurn: async () => {
				calls.push("transcript");
				return true;
			},
		},
		broadcast() {},
		toolCallRefsForRun: () => [],
		toolExecutionEvidenceForRun: () => [],
		async onLedgerMirror() {
			calls.push("ledger");
		},
		async dispatchTurnMemoryEffects() {
			calls.push("memory");
		},
		async enqueueCompaction() {
			calls.push("compaction");
		},
	});
	await a.commitAssistantTurnImpl({
		sessionKey: "main",
		runId: "run",
		conversationId: "c",
		userTs: 1,
		userText: "q",
		assistantText: "a",
		stopReason: "stop",
		toolCalls: [],
		...(restricted ? { executionRestriction: restriction } : {}),
	});
	return calls;
}
assert.deepEqual((await commit(true)).sort(), ["ledger", "transcript"]);
const ordinaryEffects = await commit(false);
assert.ok(ordinaryEffects.includes("memory"));
assert.ok(ordinaryEffects.includes("compaction"));

function injectRequest(body: Record<string, unknown>) {
	return new Request("https://internal/__internal/inject", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Service-Binding": "true",
			"x-tedix-caller-trust": "member",
		},
		body: JSON.stringify({ text: "q", client_request_id: "request", ...body }),
	});
}

for (const asyncMode of [false, true]) {
	const dispatched: Record<string, unknown>[] = [],
		durable: Record<string, unknown>[] = [],
		a = tediDo({
			env: {},
			name: "isolate-fixture",
			state: { tediId: "tedi-1", orgId: "org-1", slug: "fixture" },
			ctx: { storage: memoryStorage() },
			sessionRepo: { findTurnByIdempotencyKey: () => null },
			async ensureIdentity() {},
			async schedule() {
				return { id: "watchdog" };
			},
			async runWorkflow(_n: string, p: Record<string, unknown>) {
				dispatched.push(p);
			},
			async getPlatformClient() {
				return { recordRuntimeEvent: async () => {} };
			},
			async runDurableChatTurn(p: Record<string, unknown>) {
				durable.push(p);
				return {
					ok: true,
					run_id: "run",
					session_key: "main",
					assistant: null,
				};
			},
			computerWorkspace: () => ({ workspace: {} }),
			...nativeToolMarkers(),
		});
	const r = await a.onRequest(
		injectRequest({
			async: asyncMode,
			executionRestriction: restriction,
			learning_mode: "normal",
		}),
	);
	assert.equal(r.status, asyncMode ? 202 : 200);
	assert.deepEqual(
		(asyncMode ? dispatched : durable)[0]?.executionRestriction,
		restriction,
	);
	if (asyncMode) {
		assert.equal(dispatched[0]?.learningMode, "disabled");
	}
}

// Reading guidance must not train its recency or later influence state.
async function directiveRead(disabled: boolean) {
	let touches = 0;
	const priorInjected = [{ sentinel: "normal turn influence pending" }];
	const agent = tediDo({
		lastInjectedDirectives: priorInjected,
		compiledDirectives: [
			{
				strength: "always",
				directive: "Verify workflow evidence before reporting results",
				category: "quality",
				evidenceCount: 10,
				successRate: 1,
				compiledAt: "2026-01-01T00:00:00.000Z",
				rationaleIds: ["r"],
				provenanceHash: "hash",
				lastMatchedAt: null,
			},
		],
		async ensureDirectivesLoaded() {},
		getDirectiveStore: () => ({
			updateLastMatched: async () => {
				touches++;
			},
		}),
		async recordDirectiveUsage() {},
	});
	const text = await agent.directivesPromptAddendum(
		"Verify workflow evidence before reporting results",
		null,
		disabled,
	);
	return {
		text,
		touches,
		lastMatched: agent.compiledDirectives[0].lastMatchedAt,
		injected: agent.lastInjectedDirectives,
		priorInjected,
	};
}
const directiveLimited = await directiveRead(true),
	directiveNormal = await directiveRead(false);
assert.ok(directiveLimited.text.includes("Verify workflow evidence"));
assert.equal(directiveLimited.text, directiveNormal.text);
assert.equal(directiveLimited.touches, 0);
assert.equal(directiveLimited.lastMatched, null);
assert.equal(directiveLimited.injected, directiveLimited.priorInjected);
assert.equal(directiveNormal.touches, 1);

// Settled redelivery cannot remove a restriction before returning the old reply.
{
	const agent = tediDo({
		state: { tediId: "tedi-1", orgId: "org-1" },
		ctx: {
			storage: memoryStorage({
				"runtime-admission-workflow:tedi-1:mcp:request": {
					params: { executionRestriction: restriction },
				},
			}),
		},
		async ensureIdentity() {},
		sessionRepo: {
			findTurnByIdempotencyKey: () => {
				assert.fail(
					"Changed restriction must be rejected before settled fast-path",
				);
			},
		},
	});
	const result = await agent.onRequest(injectRequest({ async: true }));
	assert.equal(result.status, 500);
	assert.match(await result.text(), /restriction changed/);
	await assert.rejects(
		() =>
			agent.runDurableChatTurn({
				sessionKey: "main",
				text: "q",
				clientRequestId: "request",
			}),
		/restriction changed/,
	);
}

// Restricted recall still contributes facts without recording access.
async function recall(
	disabled: boolean,
	userText = "Find scoped remembered workflow evidence",
	homeWorkOrder = false,
) {
	const calls: {
		query: string;
		recordAccess: boolean | undefined;
		rerank: boolean | undefined;
	}[] = [];
	const agent = tediDo({
		brainDigest: null,
		async ensureBrainDigestLoaded() {},
		messagesForSession: () => [],
		async getPlatformClient() {
			return {
				memorySearch: async (
					query: string,
					_limit: number,
					options?: { recordAccess?: boolean; rerank?: boolean },
				) => {
					calls.push({
						query,
						recordAccess: options?.recordAccess,
						rerank: options?.rerank,
					});
					return {
						results: [
							{ fact: { content: "Scoped remembered fact", metadata: {} } },
						],
					};
				},
				getTurnMemory: async () => ({
					checkedAt: "2026-01-01",
					preferences: [],
					tasks: [],
					unresolvedReferences: [],
					truncated: false,
				}),
			};
		},
	});
	return {
		text: await agent.brainDigestAddendum(
			userText,
			undefined,
			"main",
			disabled,
			homeWorkOrder,
		),
		calls,
	};
}
const recallLimited = await recall(true),
	recallNormal = await recall(false);
assert.equal(recallLimited.text, recallNormal.text);
assert.ok(recallLimited.text.includes("Scoped remembered fact"));
assert.deepEqual(recallLimited.calls, [
	{
		query: "Find scoped remembered workflow evidence",
		recordAccess: false,
		rerank: false,
	},
]);
assert.notEqual(recallNormal.calls[0]?.recordAccess, false);

const delegatedRecall = await recall(
	true,
	`[HOME DELEGATION WORK ORDER test-run]
Objective: answer the memory check
Source request:
Which clients have unpaid invoices?
[END HOME DELEGATION WORK ORDER]`,
	true,
);
assert.deepEqual(delegatedRecall.calls, [
	{
		query: "Which clients have unpaid invoices?",
		recordAccess: false,
		rerank: undefined,
	},
]);

// Integrated cache states must preserve the ordinary guidance/retrieval selection.
for (const state of [
	"negative-warm-attempt",
	"retrieval-disabled",
	"warm-guidance",
	"cold-stale-corpus",
	"cold-guidance-unavailable",
] as const) {
	async function readContext(disabled: boolean) {
		const skill = {
			id: "new",
			title: "Verify workflow evidence",
			slug: "new-evidence",
			tediId: "tedi-1",
			lifecycleState: "active",
		};
		const catalog = [
			skill,
			{ ...skill, id: "alternative", slug: "other-evidence" },
		];
		const cached =
			state === "warm-guidance" ? "Available cached guidance" : null;
		const negativeCache =
			state === "negative-warm-attempt" || state === "retrieval-disabled";
		const priorCorpus =
			state === "cold-stale-corpus"
				? buildRetrievalCorpus([{ ...skill, id: "old", slug: "old-evidence" }])
				: cached
					? buildRetrievalCorpus(catalog)
					: null;
		const background: Promise<unknown>[] = [];
		const rankRequests: string[][] = [];
		let reads = 0,
			writes = 0,
			corpusLoads = 0;
		const gate = new SkillGuidanceTurnGate({
			build: async () => "",
			background: () => assert.fail("unexpected background build"),
			now: () => 100,
		});
		if (negativeCache) await gate.textForTurn("");
		const agent = tediDo({
			ctx: { waitUntil: (task: Promise<unknown>) => background.push(task) },
			env: {
				TEDI_SKILL_RETRIEVAL_TOP_K: state === "retrieval-disabled" ? "0" : "1",
				TEDI_SKILL_RETRIEVAL_MIN_OVERLAP: "1",
			},
			state: { tediId: "tedi-1" },
			skillGuidanceText: cached,
			skillGuidanceGate: negativeCache ? gate : null,
			retrievalCorpus: priorCorpus,
			retrievalCorpusWarmAttempted:
				state !== "cold-guidance-unavailable" && state !== "retrieval-disabled",
			ensureSkillGuidanceLoaded() {},
			ensureRetrievalCorpusLoaded() {
				corpusLoads++;
			},
			async resolveTurnTelemetry() {
				return {
					runId: "same-run",
					platform: {
						rankSkills: async ({ skillIds }: { skillIds: string[] }) => {
							rankRequests.push([...skillIds].sort());
							return {
								skillIds: ["new"],
								executionAttempts: [],
								usagePersistence: "persisted",
							};
						},
					},
				};
			},
			async recordSkillRetrieval() {},
			async directivesPromptAddendum() {
				return "";
			},
			async brainDigestAddendum() {
				return "";
			},
			async getPlatformClient() {
				return {
					listSkillsForTedi: async () => {
						reads++;
						if (state === "cold-guidance-unavailable" && reads === 1)
							throw Error("temporary unavailable catalog");
						return { entries: catalog };
					},
				};
			},
			cacheRetrievalCorpus(
				entries: Parameters<typeof buildRetrievalCorpus>[0],
			) {
				writes++;
				agent.retrievalCorpus = buildRetrievalCorpus(entries);
			},
			getSkillGuidanceStore: () => ({
				load: () => (cached ? { text: cached } : null),
				save() {
					writes++;
				},
				touch() {
					writes++;
				},
			}),
		});
		const text = await agent.cognitiveAddenda(
			"main",
			"Verify workflow evidence",
			null,
			disabled,
		);
		await Promise.all(background);
		return {
			text,
			reads,
			writes,
			corpusLoads,
			rankRequests,
			keptCorpus: agent.retrievalCorpus === priorCorpus,
		};
	}
	const restricted = await readContext(true),
		normal = await readContext(false);
	assert.equal(restricted.text, normal.text, state);
	assert.equal(restricted.writes, 0);
	assert.ok(restricted.keptCorpus, state);
	if (state === "negative-warm-attempt" || state === "retrieval-disabled") {
		assert.equal(restricted.reads, 0);
		assert.equal(restricted.text, "");
		if (state === "retrieval-disabled") assert.equal(restricted.corpusLoads, 0);
	} else {
		assert.deepEqual(restricted.rankRequests, [["alternative", "new"]], state);
		assert.match(restricted.text, /### .* — skill new-evidence\b/, state);
		if (state === "warm-guidance") assert.equal(restricted.reads, 0);
		if (state === "cold-stale-corpus")
			assert.ok(!restricted.text.includes("old-evidence"));
	}
}
