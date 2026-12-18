import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import {
	RuntimeAdmissionDO,
	readStoredRuntimeAdmission,
} from "../../src/runtime-admission-do";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vite-plus/test";
import { admittedTediDo, tediDo } from "../tedi-do";
import { TediSessionRepo } from "@tedix/tedi-session/session-repo";
import type { PiStorageFixture, PiStorageSnapshot } from "./storage-fixture";
import type { PiFacetMediaFixture } from "./media-fixture";
import { PiTurnAccounting } from "../../src/pi-turn-accounting";
import { BillingAdmissionError } from "../../src/billing-reservation-client";
import { ObserverProviderResponseError } from "../../src/llm";
import { readPrivateInferenceOrigin } from "../../src/runtime-inference-origin";
const bindings = env as unknown as {
	PI_STORAGE: DurableObjectNamespace<PiStorageFixture>;
	PI_FACET_MEDIA: DurableObjectNamespace<PiFacetMediaFixture>;
};
const fixture = (name: string) => getAgentByName(bindings.PI_STORAGE, name);
const inspect = async (
	agent: Awaited<ReturnType<typeof fixture>>,
	runId: string,
): Promise<PiStorageSnapshot> => JSON.parse(await agent.inspectFixture(runId));

it("reports SDK server failures separately from WebSocket errors", () => {
	const parent = tediDo({});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		parent.onError(new Error("Compaction already dispatched"));
		parent.onError(
			{ id: "socket" },
			Object.assign(new Error("Network connection lost."), { retryable: true }),
		);
		expect(warn.mock.calls.map(([event]) => event)).toEqual([
			expect.objectContaining({ event: "tedi.runtime.agent_error" }),
			expect.objectContaining({
				event: "tedi.runtime.websocket_error",
				retryable: true,
			}),
		]);
	} finally {
		warn.mockRestore();
	}
});

describe("native Pi provider and durable storage", () => {
	it("moves the original display to the input entry and clears display state with history", async () => {
		const agent = await getAgentByName(
			bindings.PI_FACET_MEDIA,
			crypto.randomUUID(),
		);
		const operationId = "display:segment:0";
		const originalUiMessage = {
			id: "original-display",
			role: "user" as const,
			parts: [{ type: "text" as const, text: "Original user display" }],
		};
		await agent.runConfiguredConversationTurn({
			configuration: {
				system: "Fixture",
				modelRef: null,
				aigMetadata: { tediId: "image-tedi", orgId: "image-org" },
				sessionKey: "images",
				runId: "display",
				maxSteps: null,
				toolDescriptors: [],
			},
			text: "Model input",
			durableSubmissionId: operationId,
			originalUiMessage,
		});

		await runInDurableObject(agent, async (actual, { storage }) => {
			expect(storage.kv.get(`pi-ui-operation:${operationId}`)).toBeUndefined();
			const entries = await storage.list({ prefix: "pi-ui-entry:" });
			expect([...entries.values()]).toEqual([originalUiMessage]);
			expect(actual["uiDisplays"].size).toBe(1);
			// An input interrupted before retention leaves its operation display behind.
			await actual.registerOriginalUiMessage("pending", originalUiMessage);

			await actual.clearHistory();

			expect((await storage.list({ prefix: "pi-ui-operation:" })).size).toBe(0);
			expect((await storage.list({ prefix: "pi-ui-entry:" })).size).toBe(0);
			expect(actual["uiDisplays"].size).toBe(0);
		});
	});

	it("preserves messages and facet state when a durable fresh turn includes inline images", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.turn("existing");

		await runInDurableObject(agent, async (actual) => {
			const session = await actual.nativePiSession();
			const messages = await session.messages();
			const state = structuredClone(actual.state);
			expect(messages.length).toBeGreaterThan(0);

			await expect(
				actual.runConfiguredConversationTurn({
					...actual["configuredTurn"]("rejected"),
					freshHistory: true,
					images: [
						{
							kind: "base64",
							data: "AA==",
							mediaType: "image/png",
							fileName: "inline.png",
						},
					],
				}),
			).rejects.toThrow("Durable image turns require private imageRefs");

			expect(await session.messages()).toEqual(messages);
			expect(actual.state).toEqual(state);
		});
	});

	it("keeps overlapping reservations and late receipts distinct across eviction", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		const original = await runInDurableObject(agent, async (_instance, ctx) => {
			let release!: () => void;
			let entered!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const reserving = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let reservations = 0;
			const accounting = new PiTurnAccounting(ctx.storage, {
				assertActive: async () => {},
				reserveStep: async () => {
					if (++reservations === 1) {
						entered();
						await held;
					}
				},
				recordStep: async () => {},
			});
			const first = accounting.prepareProviderAttempt(
				"receipt-replay",
				{ messages: ["wake"] },
				{},
			);
			await reserving;
			const next = accounting.prepareProviderAttempt(
				"receipt-replay",
				{ messages: ["wake"] },
				{},
			);
			release();
			const { providerAttempt: original } = await first;
			const late = accounting.recordProviderUsage(
				{ inputTokens: 60, outputTokens: 40, totalTokens: 100 },
				["effect"],
				original,
			);
			const { providerAttempt: second } = await next;
			await late;
			await accounting.recordProviderUsage(
				{ inputTokens: 120, outputTokens: 80, totalTokens: 200 },
				["second-effect"],
				second,
			);
			expect(original.attemptId).not.toBe(second.attemptId);
			expect(reservations).toBe(2);
			const checkpoint = await accounting.inspect(original.runId);
			expect(checkpoint.attempts).toHaveLength(2);
			expect(checkpoint.attempts.every((attempt) => attempt.acknowledged)).toBe(
				true,
			);
			return original;
		});
		await abortAllDurableObjects();
		await runInDurableObject(await fixture(name), async (_instance, ctx) => {
			let acknowledgements = 0;
			const accounting = new PiTurnAccounting(ctx.storage, {
				assertActive: async () => {},
				reserveStep: async () => {},
				recordStep: async () => {
					acknowledgements++;
				},
			});
			await accounting.begin(original.runId);
			await accounting.recordProviderUsage(
				{ inputTokens: 60, outputTokens: 40, totalTokens: 100 },
				["effect"],
				original,
			);
			await accounting.assertComplete();
			expect(acknowledgements).toBe(0);
			expect((await accounting.usage()).totalTokens).toBe(300);
		});
	});
	it("seals an interrupted inference reservation when an owned answer survives a reset", async () => {
		const name = crypto.randomUUID();
		const runId = "interrupted-receipt";
		const agent = await fixture(name);
		const original = await agent.turn(runId);
		const before = await inspect(agent, runId);
		const attemptId = await runInDurableObject(agent, async (actual, ctx) => {
			// Recreate the recovery boundary between native Pi's durable answer
			// and committing the facet result, with an earlier unsettled call.
			const { configuration, text } = actual["configuredTurn"](runId);
			const accounting = actual["accounting"];
			const { providerAttempt } = await accounting.prepareProviderAttempt(
				runId,
				{ messages: [text], estimatedTokens: 25 },
				{},
			);
			await expect(
				accounting.assertComplete({ recoverInterrupted: true }),
			).rejects.toThrow("Inference ended without a durable usage receipt");
			const checkpoint = await accounting.inspect(runId);
			// A reset can also leave a prepared row before the reservation RPC.
			await ctx.storage.put(`pi-accounting:${runId}`, {
				...checkpoint,
				attempts: [
					...checkpoint.attempts,
					{
						id: "interrupted-before-reservation",
						estimatedTokens: 50,
						phase: "prepared",
						usage: null,
						acknowledged: false,
						effectsStarted: false,
					},
				],
			});
			await ctx.storage.delete(`facet-submission-result:${runId}`);
			await ctx.storage.put("pi-facet-pending-submission", {
				configuration,
				submissionId: runId,
				priorTurnCount: original.priorTurnCount,
				turnInput: { text },
			});
			return providerAttempt.attemptId;
		});
		await abortAllDurableObjects();
		const reopened = await fixture(name);
		const recovered = await reopened.turn(runId);
		expect(recovered.result.assistantText).toBe(original.result.assistantText);
		expect(recovered.result.usage).toBeUndefined();
		const after = await inspect(reopened, runId);
		expect(after.requests).toEqual(before.requests);
		expect(after.effects).toBe(before.effects);
		expect(after.budget.usedTokens).toBe(before.budget.usedTokens + 25);
		expect(after.checkpoint.attempts).toHaveLength(
			before.checkpoint.attempts.length + 1,
		);
		expect(
			after.checkpoint.attempts.find(({ id }) => id === attemptId),
		).toMatchObject({
			phase: "unknown",
			usage: null,
			acknowledged: true,
			effectsSealed: true,
			interruptedReceiptSealed: true,
		});
	});
	it("steers one owned run between tool rounds and replays the receipt after eviction", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		await agent.beginHeldTurn("steering-run");
		const input = {
			action: "enqueue" as const,
			runId: "steering-run",
			sessionKey: "fixture",
			id: "steer-1",
			content: "Use the updated evidence.",
		};
		try {
			expect(await agent.controlRunSteering(input)).toEqual([
				{ id: "steer-1", content: input.content, status: "queued" },
			]);
			expect(await agent.controlRunSteering(input)).toHaveLength(1);
			expect(await agent.storedSteeringKeys()).toEqual([
				"run-steering:steering-run",
			]);
			expect(
				await agent.rejectedSteering({
					...input,
					runId: "another-run",
					id: "foreign",
				}),
			).toMatch(/different run/);
		} finally {
			await agent.releaseTool();
		}
		await agent.finishHeldTurn();
		const snapshot = await inspect(agent, "steering-run");
		expect(snapshot.requests).toHaveLength(2);
		expect(JSON.stringify(snapshot.requests[1])).toContain(input.content);
		expect(snapshot.effects).toBe(1);
		expect(
			await agent.controlRunSteering({
				action: "withdraw",
				runId: input.runId,
				sessionKey: "fixture",
			}),
		).toEqual([]);
		expect(await agent.storedSteeringKeys()).toEqual([]);
		await abortAllDurableObjects();
		const reopened = await fixture(name);
		expect(await reopened.storedSteeringKeys()).toEqual([]);
		expect(
			await reopened.controlRunSteering({
				action: "inspect",
				runId: input.runId,
				sessionKey: "fixture",
			}),
		).toEqual([]);
		expect((await inspect(reopened, input.runId)).requests).toHaveLength(2);
	});
	it("delivers a follow-up as written only when a signed-in person sent it on a delegated run", async () => {
		const content = "Use the updated evidence.";
		const steered = async (delegated: boolean, sentByPerson?: boolean) => {
			const agent = await fixture(crypto.randomUUID());
			await agent.beginHeldTurn("steering-run", delegated);
			try {
				await agent.controlRunSteering({
					action: "enqueue",
					runId: "steering-run",
					sessionKey: "fixture",
					id: "steer-1",
					content,
					...(sentByPerson === undefined ? {} : { sentByPerson }),
				});
			} finally {
				await agent.releaseTool();
			}
			await agent.finishHeldTurn();
			return JSON.stringify((await inspect(agent, "steering-run")).requests[1]);
		};
		const fence = "<<<external_operator_steering>>>";
		const person = await steered(true, true);
		expect(person).toContain(content);
		expect(person).not.toContain(fence);
		// A tedi, an API key or a job steering the same run stays outside text.
		expect(await steered(true, false)).toContain(fence);
		// A caller that does not say who sent it is not a person.
		expect(await steered(true)).toContain(fence);
		// A person's follow-up on a run that outside text started stays fenced.
		expect(await steered(false, true)).toContain(fence);
	});
	it("withdraws queued steering without aborting or returning already consumed input", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.beginHeldTurn("withdraw-run");
		const command = { runId: "withdraw-run", sessionKey: "fixture" };
		try {
			await Promise.all(
				["first", "second"].map((id) =>
					agent.controlRunSteering({
						...command,
						action: "enqueue",
						id,
						content: `Draft ${id}`,
					}),
				),
			);
			const withdrawn = await agent.controlRunSteering({
				...command,
				action: "withdraw",
			});
			expect(withdrawn.map((message) => message.content)).toEqual([
				"Draft first",
				"Draft second",
			]);
			expect(
				await agent.controlRunSteering({ ...command, action: "withdraw" }),
			).toEqual([]);
		} finally {
			await agent.releaseTool();
		}
		expect((await agent.finishHeldTurn()).result.assistantText).toBe(
			"completed",
		);
		const snapshot = await inspect(agent, command.runId);
		expect(snapshot.requests).toHaveLength(2);
		expect(JSON.stringify(snapshot.requests)).not.toContain("Draft first");
		expect(JSON.stringify(snapshot.requests)).not.toContain("Draft second");
	});
	it("replays each settled answer shape after eviction without repeating inference or effects", async () => {
		// Plain owned answer, later followed by another submission.
		const plainName = crypto.randomUUID();
		const plain = await fixture(plainName);
		const answer = await plain.turn("first");
		expect(answer.result.assistantText).toBe("completed");
		const plainBefore = await inspect(plain, "first");
		expect(plainBefore.requests).toHaveLength(2);
		expect(plainBefore.effects).toBe(1);
		expect(plainBefore.checkpoint.attempts).toHaveLength(2);
		expect(
			plainBefore.checkpoint.attempts.every(
				(attempt) => attempt.phase === "completed" && attempt.acknowledged,
			),
		).toBe(true);
		expect(plainBefore.budget.usedTokens).toBe(150);

		// Workers AI reuses tool call IDs across durable tool rounds.
		const repeatedName = crypto.randomUUID();
		const repeatedAgent = await fixture(repeatedName);
		const repeated =
			await repeatedAgent.turnWithRepeatedToolIds("repeated-ids");
		expect(repeated.result.assistantText).toBe("completed");
		const repeatedSnapshot = await inspect(repeatedAgent, "repeated-ids");
		expect(repeatedSnapshot.requests).toHaveLength(3);
		expect(repeatedSnapshot.effects).toBe(2);
		const calls = repeatedSnapshot.checkpoint.attempts.flatMap(
			(attempt) => attempt.generatedToolCallIds ?? [],
		);
		expect(calls).toHaveLength(2);
		expect(new Set(calls).size).toBe(2);
		expect(repeatedSnapshot.checkpoint.fault).toBeNull();
		expect(repeatedSnapshot.budget.usedTokens).toBe(250);

		// Trusted MCP receipts end the answer through both tool entry points.
		const mcp = [];
		for (const tool of ["tedix_mcp_code", "tedix_mcp_call_tool"]) {
			const name = crypto.randomUUID();
			const settled = await (await fixture(name)).turn("receipt-proof", tool);
			expect(settled.result.assistantText).toContain(
				"https://os.example.test/work/items/scratch#comment-note",
			);
			expect(settled.result.assistantText).toMatch(/actor: tedi:orion\.$/);
			mcp.push({ name, tool, settled });
		}

		// Private images materialize through native Pi.
		const imagesName = crypto.randomUUID();
		const media = await getAgentByName(bindings.PI_FACET_MEDIA, imagesName);
		await media.seedImages("images", 2, 5 * 1024 * 1024);
		const images = await media.finishImages("images");
		expect(images.result.assistantText).toBe("images received");
		const rows = await media.inspectImageRows();
		expect(rows.input?.images).toEqual([
			{ bytes: 5 * 1024 * 1024, last: 1 },
			{ bytes: 5 * 1024 * 1024, last: 2 },
		]);
		expect(rows.calls).toBe(1);

		await abortAllDurableObjects();

		const restarted = await fixture(plainName);
		expect(await restarted.turn("first")).toEqual(answer);
		expect((await inspect(restarted, "first")).requests).toHaveLength(2);
		await restarted.turn("second");
		expect(await restarted.turn("first")).toEqual(answer);
		const later = await inspect(restarted, "first");
		expect(later.submission).toEqual(plainBefore.submission);
		expect(later.effects).toBe(1);
		expect(later.requests).toHaveLength(3);
		expect(later.budget.usedTokens).toBe(200);

		const reopened = await fixture(repeatedName);
		expect(await reopened.turn("repeated-ids")).toEqual(repeated);
		expect((await inspect(reopened, "repeated-ids")).effects).toBe(2);

		for (const { name, tool, settled } of mcp) {
			const agent = await fixture(name);
			expect(await agent.turn("receipt-proof", tool)).toEqual(settled);
			expect((await inspect(agent, "receipt-proof")).effects).toBe(1);
		}

		const restartedMedia = await getAgentByName(
			bindings.PI_FACET_MEDIA,
			imagesName,
		);
		expect(await restartedMedia.finishImages("images")).toEqual(images);
		expect((await restartedMedia.inspectImageRows()).calls).toBe(1);
	}, 30_000);
	it("seals a failed submission, runs later turns after it and after a Pi storage failure without re-inferring", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		await agent.rejectProvider();
		const failure = await agent.rejectedTurn("rejected");
		expect(failure).toMatch(
			/^Model turn failed: .*fixture deployment rejected/,
		);
		// A Workflow re-drive reuses the submission id; it must re-read the sealed
		// failure (so the Workflow seals it) rather than look like a fresh transient.
		expect(await agent.rejectedTurn("rejected")).toBe(failure);
		const sealed = await inspect(agent, "rejected");
		expect(sealed.requests).toHaveLength(1);
		expect(sealed.effects).toBe(0);

		await agent.acceptProvider();
		await abortAllDurableObjects();
		// The failed submission stays pending in facet storage. A later run must
		// not recover it and fail with its stale reason on every turn.
		const later = await fixture(name);
		expect((await later.turn("later")).result.assistantText).toBe("completed");
		expect(await later.rejectedTurn("rejected")).toBe(failure);
		expect((await inspect(later, "later")).requests).toHaveLength(2);

		// Failed Pi storage reopens for the next admitted turn.
		expect(await later.failPiStorageRead()).toMatch(/pi_conversations/);
		const recovered = await later.turn("after-storage-failure");
		const beforeReplay = await inspect(later, "after-storage-failure");
		expect(await later.turn("after-storage-failure")).toEqual(recovered);
		expect(await inspect(later, "after-storage-failure")).toEqual(beforeReplay);
		expect(beforeReplay.requests).toHaveLength(3);
		expect(beforeReplay.checkpoint.attempts).toHaveLength(1);
	});
	it("preserves encrypted Responses reasoning, exact tool results and explicit prompt-cache blocks through actual Pi assembly", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.turn("responses");
		const { requests } = await inspect(agent, "responses");
		const replay = requests[1]!;
		expect(replay).toMatchObject({
			model: "gpt-5.6-terra",
			reasoning: { effort: "high" },
			max_output_tokens: 16_000,
			store: false,
		});
		expect(replay).not.toHaveProperty("stream_options");
		expect(replay.input).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "reasoning",
					encrypted_content: "opaque-fixture-reasoning",
				}),
				expect.objectContaining({
					type: "function_call",
					call_id: "receipt-1",
					name: "receipt",
				}),
				expect.objectContaining({
					type: "function_call_output",
					call_id: "receipt-1",
					output: [{ type: "input_text", text: JSON.stringify("recorded") }],
				}),
			]),
		);
		for (const request of requests) {
			expect(request.prompt_cache_key).toBe(requests[0]!.prompt_cache_key);
			expect(request.prompt_cache_key).toBeTruthy();
			expect(request.prompt_cache_options).toEqual({
				mode: "explicit",
				ttl: "30m",
			});
			expect(JSON.stringify(request.input)).toContain(
				'"prompt_cache_breakpoint":{"mode":"explicit"}',
			);
		}
	});
	it("fails closed on a durable cancellation before provider admission", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.cancelRun("cancelled");
		expect(await agent.rejectedTurn("cancelled")).toMatch(
			/canceled or stopped/,
		);
		const state = await inspect(agent, "cancelled");
		expect(state.requests).toHaveLength(0);
		expect(state.checkpoint.attempts).toHaveLength(0);
		expect(state.effects).toBe(0);
	});
	it("runs a later turn after the pending submission's run was canceled", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		await agent.beginHeldTurn("canceled-earlier");
		await abortAllDurableObjects();
		const later = await fixture(name);
		await later.cancelRun("canceled-earlier");
		expect((await later.turn("later")).result.assistantText).toBe("completed");
		expect((await later.turn("after-later")).result.assistantText).toBe(
			"completed",
		);
	});
	it("fences a pending run ownership mismatch without inference or durable mutation", async () => {
		const agent = await fixture(crypto.randomUUID());
		const receipt = await agent.turn("settled-receipt");
		await agent.seedPendingRunMismatch("pending-owner", "foreign-owner");
		const before = await agent.pendingMismatchSnapshot("settled-receipt");

		expect(await agent.rejectedPendingRecovery("new-workflow")).toBe(
			"Pending Pi submission lost its original run configuration",
		);
		expect(await agent.pendingMismatchSnapshot("settled-receipt")).toBe(before);

		await agent.restorePendingRunOwner();
		expect((await agent.turn("pending-owner")).result.assistantText).toBe(
			"completed",
		);
		expect(await agent.turn("settled-receipt")).toEqual(receipt);
		expect((await agent.turn("later-valid-turn")).result.assistantText).toBe(
			"completed",
		);
	});
});

it("runs governed provider settings and native SDK authorization regressions in the Worker runtime", async () => {
	await import("../../src/model-generation.test");
});

describe("permanent storage admission adapter", () => {
	it("uses actual SyncKV/SQL evidence, preserves accepted identity through eviction and fences both CAS winners", async () => {
		const name = crypto.randomUUID();
		let agent = await fixture(name);
		let acceptedHash = "";
		await runInDurableObject(agent, async (_agent, state) => {
			const row = state.storage.sql
				.exec<{ state: string }>(
					"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
				)
				.toArray()[0];
			const stored = JSON.parse(row?.state ?? "{}") as Record<string, unknown>;
			state.storage.sql.exec(
				"INSERT OR REPLACE INTO cf_agents_state(id,state) VALUES('cf_state_row_id',?)",
				JSON.stringify({
					...stored,
					tediId: "storage-fixture",
					orgId: "fixture-org",
				}),
			);
			const owner = {
					tediId: "storage-fixture",
					orgId: "fixture-org",
					objectId: state.id.toString(),
				},
				adapter = new RuntimeAdmissionDO(state.storage, owner);
			await state.storage.put(
				"facet-dispatch-call:" + JSON.stringify(["unsafe", "call"]),
				{
					runId: "unsafe",
					toolCallId: "call",
					tool: "send",
					inputHash: "a".repeat(64),
					status: "dispatched",
				},
			);
			expect(
				state.storage.kv.get(
					"facet-dispatch-call:" + JSON.stringify(["unsafe", "call"]),
				),
			).toMatchObject({ status: "dispatched" });
			await expect(adapter.prepareEvidence("initialize")).rejects.toThrow(
				/external effect/,
			);
			expect(adapter.read()).toBeNull();
			expect(
				readStoredRuntimeAdmission(state.storage, state.id.toString()),
			).toBeNull();
			await state.storage.delete(
				"facet-dispatch-call:" + JSON.stringify(["unsafe", "call"]),
			);
			await state.storage.put("wfimages:passive", {
				hasImages: true,
				workflowInstanceId: "archived",
			});
			await state.storage.put("workflow-image-cleanup:unsafe", {
				runId: "unsafe",
				intent: "terminal",
			});
			await expect(adapter.prepareEvidence("initialize")).rejects.toThrow(
				"Runtime admission storage: invalid stored evidence",
			);
			expect(adapter.read()).toBeNull();
			expect(state.storage.kv.get("workflow-image-cleanup:unsafe")).toEqual({
				runId: "unsafe",
				intent: "terminal",
			});
			expect(state.storage.kv.get("wfimages:passive")).toEqual({
				hasImages: true,
				workflowInstanceId: "archived",
			});
			await state.storage.delete("workflow-image-cleanup:unsafe");
			await state.storage.put("computer-acquisition:pending", {
				callId: "pending",
				ownerRunId: "unsafe",
			});
			await expect(adapter.prepareEvidence("initialize")).rejects.toThrow(
				/computer acquisition/,
			);
			await state.storage.delete("computer-acquisition:pending");
			const evidence = await adapter.prepareEvidence("initialize");
			await state.storage.put("pi-facet-pending-submission", {
				submissionId: "unknown",
			});
			expect(() =>
				adapter.gate.initialize({
					operationId: "stale",
					state: "active",
					evidence,
				}),
			).toThrow(/pending/);
			await state.storage.delete("pi-facet-pending-submission");
			adapter.gate.initialize({
				operationId: "init",
				state: "active",
				evidence: await adapter.prepareEvidence("initialize"),
			});
			const result = await adapter.beginAcceptedTurn({
				runId: "owned",
				sessionKey: "session",
				principalId: "service:fixture",
				input: { text: "original", attachments: [] },
				expectedGeneration: 1,
			});
			acceptedHash = result.accepted.inputHash;
			await expect(
				adapter.beginAcceptedTurn({
					runId: "owned",
					sessionKey: "different",
					principalId: "service:fixture",
					input: { text: "original", attachments: [] },
					expectedGeneration: 1,
				}),
			).rejects.toThrow(/identity changed/);
			expect(() =>
				adapter.gate.hold({
					operationId: "hold",
					expectedGeneration: 1,
					evidence,
				}),
			).toThrow(/unresolved/);
			adapter.gate.quarantine({
				operationId: "quarantine",
				expectedGeneration: 1,
				reason: "receipt pending",
			});
		});
		await abortAllDurableObjects();
		agent = bindings.PI_STORAGE.get(bindings.PI_STORAGE.idFromName(name));
		await runInDurableObject(agent, async (_agent, state) => {
			const owner = {
					tediId: "storage-fixture",
					orgId: "fixture-org",
					objectId: state.id.toString(),
				},
				adapter = new RuntimeAdmissionDO(state.storage, owner);
			expect(adapter.read()?.state).toBe("quarantined");
			expect(
				readStoredRuntimeAdmission(state.storage, state.id.toString())?.state,
			).toBe("quarantined");
			expect(() =>
				readStoredRuntimeAdmission(state.storage, "different-object"),
			).toThrow(/physical/);
			expect(
				(
					await adapter.assertOriginalClaim({
						runId: "owned",
						sessionKey: "session",
						inputHash: acceptedHash,
						input: { attachments: [], text: "original" },
					})
				).generation,
			).toBe(1);
			await expect(
				adapter.assertOriginalClaim({
					runId: "owned",
					input: { text: "modified after recovery", attachments: [] },
				}),
			).rejects.toThrow(/identity changed/);
			await expect(
				adapter.assertAcceptedTurn({ runId: "owned" }),
			).rejects.toThrow(/denied/);
			await expect(
				adapter.assertOriginalClaim({ runId: "missing" }),
			).rejects.toThrow(/missing/);
			await expect(
				adapter.recordTerminalReceipt("missing", {
					sourceId: "answer",
					receipt: { settled: true },
				}),
			).rejects.toThrow(/missing/);
			state.storage.sql.exec(
				"UPDATE runtime_admission_identities SET record=json_set(record,'$.sessionKey','changed') WHERE run_id='owned'",
			);
			await expect(
				adapter.assertOriginalClaim({ runId: "owned" }),
			).rejects.toThrow(/hash mismatch/);
			const claim = adapter.gate.claim("owned")!;
			await expect(
				adapter.prepareEvidence("complete", {
					turnId: "owned",
					requestHash: claim.requestHash,
					generation: claim.generation,
					submissionId: "owned",
				}),
			).rejects.toThrow(/hash mismatch/);
			state.storage.sql.exec(
				"UPDATE runtime_admission SET record='invalid' WHERE id=1",
			);
			expect(() =>
				readStoredRuntimeAdmission(state.storage, state.id.toString()),
			).toThrow(/invalid/);
			state.storage.sql.exec("DELETE FROM runtime_admission WHERE id=1");
			expect(() =>
				readStoredRuntimeAdmission(state.storage, state.id.toString()),
			).toThrow(/missing persisted admission/);
		});
	});
	it("binds an actual native owned terminal answer and accounting to the original claim without blocking unrelated work", async () => {
		const agent = await fixture(crypto.randomUUID());
		await runInDurableObject(agent, async (actual, state) => {
			const row = state.storage.sql
				.exec<{ state: string }>(
					"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
				)
				.toArray()[0];
			state.storage.sql.exec(
				"INSERT OR REPLACE INTO cf_agents_state(id,state) VALUES('cf_state_row_id',?)",
				JSON.stringify({
					...JSON.parse(row?.state ?? "{}"),
					tediId: "storage-fixture",
					orgId: "fixture-org",
				}),
			);
			const adapter = new RuntimeAdmissionDO(state.storage, {
				tediId: "storage-fixture",
				orgId: "fixture-org",
				objectId: state.id.toString(),
			});
			adapter.gate.initialize({
				operationId: "init",
				state: "active",
				evidence: await adapter.prepareEvidence("initialize"),
			});
			const accepted = await adapter.beginAcceptedTurn({
				runId: "settle",
				sessionKey: "fixture",
				principalId: "service:fixture",
				input: { durableSubmissionId: "settle", text: "settle" },
				expectedGeneration: 1,
			});
			await adapter.assertAcceptedTurn({
				runId: "settle",
				sessionKey: "fixture",
			});
			const answer = await actual.turn("settle");
			expect(answer.result.assistantText).toBe("completed");
			const native = JSON.parse(
				await actual.inspectFixture("settle"),
			) as PiStorageSnapshot;
			expect(native.requests).toHaveLength(2);
			expect(
				native.checkpoint.attempts.every(
					(a) => a.phase === "completed" && a.acknowledged,
				),
			).toBe(true);
			const directNativeProof = await adapter.prepareEvidence("complete", {
				turnId: "settle",
				requestHash: accepted.claim.requestHash,
				generation: 1,
				submissionId: "settle",
			});
			expect(directNativeProof).toMatch(/^[a-f0-9]{64}$/);
			adapter.gate.quarantine({
				operationId: "quarantine",
				expectedGeneration: 1,
				reason: "operator exclusion",
			});
			await adapter.recordTerminalReceipt("settle", {
				sourceId: "settle",
				receipt: {
					nativeSubmission: native.submission,
					usage: native.checkpoint,
				},
			});
			state.storage.sql.exec(
				"CREATE TABLE unrelated_tasks (id INTEGER,status TEXT,record TEXT)",
			);
			state.storage.sql.exec(
				"INSERT INTO unrelated_tasks VALUES (1,'running',?)",
				JSON.stringify({ state: { status: "running" } }),
			);
			const original = {
				turnId: "settle",
				requestHash: accepted.claim.requestHash,
				generation: 1,
				submissionId: "settle",
			};
			// Custody reads this run's own calls and deliveries, not the whole store.
			const call = (runId: string) =>
				"facet-dispatch-call:" + JSON.stringify([runId, "call"]);
			const dispatched = (runId: string) => ({
				runId,
				toolCallId: "call",
				tool: "send",
				inputHash: "a".repeat(64),
				status: "dispatched",
			});
			await state.storage.put(call("settle"), dispatched("settle"));
			await expect(
				adapter.prepareEvidence("complete", original),
			).rejects.toThrow(/external effect unsettled/);
			await state.storage.delete(call("settle"));
			await state.storage.put("ledger-outbox:settle:0", {
				event: { runId: "settle" },
			});
			await expect(
				adapter.prepareEvidence("complete", original),
			).rejects.toThrow(/ledger delivery unsettled/);
			await state.storage.delete("ledger-outbox:settle:0");
			await state.storage.put(call("settle-later"), dispatched("settle-later"));
			const evidence = await adapter.prepareEvidence("complete", original);
			expect(adapter.gate.completeTurn({ ...original, evidence }).status).toBe(
				"completed",
			);
			expect(adapter.read()?.state).toBe("quarantined");
			await expect(
				adapter.assertAcceptedTurn({ runId: "settle" }),
			).rejects.toThrow(/denied/);
			const currentState = state.storage.sql
				.exec<{ state: string }>(
					"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
				)
				.toArray()[0];
			state.storage.sql.exec(
				"INSERT OR REPLACE INTO cf_agents_state(id,state) VALUES('cf_state_row_id',?)",
				JSON.stringify({
					...JSON.parse(currentState?.state ?? "{}"),
					tediId: "storage-fixture",
					orgId: "fixture-org",
				}),
			);
			await expect(adapter.prepareEvidence("release")).rejects.toThrow(
				/nonterminal/,
			);
		});
	});
});

it("checks child operation completion against its real parent-run accounting checkpoint", async () => {
	const agent = await fixture(crypto.randomUUID());
	await runInDurableObject(agent, async (actual, state) => {
		await actual.turn("accounting-base");
		if (
			typeof actual.state.system !== "string" ||
			!actual.state.aigMetadata ||
			typeof actual.state.sessionKey !== "string"
		)
			throw new Error("Fixture configured owner state missing");
		const configuration = {
			...actual.state,
			system: actual.state.system,
			modelRef: actual.state.modelRef,
			aigMetadata: actual.state.aigMetadata,
			sessionKey: actual.state.sessionKey,
			runId: "accounting-base",
		};
		state.storage.sql.exec(
			"UPDATE cf_agents_state SET state=? WHERE id='cf_state_row_id'",
			JSON.stringify({
				...actual.state,
				tediId: "storage-fixture",
				orgId: "fixture-org",
			}),
		);
		const adapter = new RuntimeAdmissionDO(state.storage, {
			tediId: "storage-fixture",
			orgId: "fixture-org",
			objectId: state.id.toString(),
		});
		adapter.gate.initialize({
			operationId: "init",
			state: "active",
			evidence: await adapter.prepareEvidence("initialize"),
		});
		const accepted = await adapter.beginAcceptedTurn({
			runId: "accounting-base:segment:1",
			sessionKey: "fixture",
			principalId: "fixture",
			input: {
				parentRunId: "accounting-base",
				durableSubmissionId: "accounting-base:segment:1",
				text: "next segment",
			},
			expectedGeneration: 1,
		});
		await actual.runConfiguredConversationTurn({
			configuration,
			text: "next segment",
			durableSubmissionId: "accounting-base:segment:1",
		});
		const original = {
			turnId: "accounting-base:segment:1",
			requestHash: accepted.claim.requestHash,
			generation: 1,
			submissionId: "accounting-base:segment:1",
		};
		const checkpoint = await state.storage.get<
			import("../../src/pi-turn-accounting").PiAccountingCheckpoint
		>("pi-accounting:accounting-base");
		expect(checkpoint?.attempts.at(-1)?.acknowledged).toBe(true);
		await state.storage.put("pi-accounting:accounting-base", {
			...checkpoint,
			attempts: checkpoint!.attempts.map((attempt, index) =>
				index === checkpoint!.attempts.length - 1
					? { ...attempt, acknowledged: false }
					: attempt,
			),
		});
		await expect(adapter.prepareEvidence("complete", original)).rejects.toThrow(
			/unsettled|accounting/,
		);
		await state.storage.put("pi-accounting:accounting-base", {
			...checkpoint,
			attempts: [
				...checkpoint!.attempts,
				{
					id: "interrupted-provider",
					estimatedTokens: 25,
					phase: "unknown",
					usage: null,
					acknowledged: true,
					effectsStarted: false,
					effectsSealed: true,
					interruptedReceiptSealed: true,
				},
			],
		});
		const evidence = await adapter.prepareEvidence("complete", original);
		expect(adapter.gate.completeTurn({ ...original, evidence }).status).toBe(
			"completed",
		);
	});
});

it("uses durable original compaction admission for skipped, modified and uncertain queued passes", async () => {
	const ns = (env as unknown as { PI_TEST: DurableObjectNamespace }).PI_TEST;
	const stub = ns.get(ns.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_actual, state) => {
		const owner = { tediId: "compaction-tedi", orgId: "compaction-org" };
		state.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS cf_agents_state (id TEXT PRIMARY KEY,state TEXT)",
		);
		state.storage.sql.exec(
			"INSERT OR REPLACE INTO cf_agents_state VALUES ('cf_state_row_id',?)",
			JSON.stringify(owner),
		);
		const adapter = new RuntimeAdmissionDO(state.storage, {
			...owner,
			objectId: state.id.toString(),
		});
		adapter.gate.initialize({
			operationId: "compaction-init",
			state: "active",
			evidence: await adapter.prepareEvidence("initialize"),
		});
		const parent = admittedTediDo(state, owner);
		parent.ensureIdentity = async () => undefined;
		parent.modelOverrideForSurface = () => null;
		parent.sessionRepo = new TediSessionRepo({
			readDurable: async () => ({ entries: [], compaction: null }),
			storage: state.storage,
		});
		let queued: { sessionKey: string; operationId: string } | undefined;
		parent.queue = async (_callback: string, payload: typeof queued) => {
			queued = payload;
		};
		let modelCalls = 0;
		parent.summarizeAdmittedCompaction = async (
			..._args: [
				unknown,
				unknown,
				string,
				unknown,
				string,
				{ onDispatchReady(): void },
			]
		) => {
			modelCalls++;
			_args[5].onDispatchReady();
			throw new Error("provider receipt unknown");
		};
		await expect(
			parent.onCompactSession({ sessionKey: "empty" }),
		).rejects.toThrow(/accepted operation/);
		await parent.enqueueCompaction("empty");
		expect(queued).toBeDefined();
		const skipped = queued!;
		expect(adapter.gate.claim(skipped.operationId)?.status).toBe("running");
		await parent.onCompactSession(skipped);
		expect(modelCalls).toBe(0);
		expect(adapter.gate.claim(skipped.operationId)?.status).toBe("completed");
		for (let n = 0; n < 4; n++)
			parent.sessionRepo.appendTurn({
				sessionKey: "blank-history",
				role: n % 2 ? "assistant" : "user",
				content: "   ",
				ts: n + 1,
			});
		const blank = await parent.prepareCompaction("blank-history", {
			keepRecentTokens: 0,
		});
		await parent.onCompactSession({
			sessionKey: "blank-history",
			operationId: blank,
		});
		expect(modelCalls).toBe(0);
		expect(adapter.gate.claim(blank)?.status).toBe("completed");
		parent.sessionRepo.appendTurn({
			sessionKey: "history",
			role: "user",
			content: "old source ".repeat(100),
			ts: 1,
		});
		parent.sessionRepo.appendTurn({
			sessionKey: "history",
			role: "assistant",
			content: "recent source",
			ts: 2,
		});
		parent.sessionRepo.appendTurn({
			sessionKey: "history",
			role: "user",
			content: "new source",
			ts: 3,
		});
		parent.sessionRepo.appendTurn({
			sessionKey: "history",
			role: "assistant",
			content: "new answer",
			ts: 4,
		});
		expect(parent.sessionRepo.getBranch("history")).toHaveLength(4);
		const dispatchOnce = parent.summarizeAdmittedCompaction;
		parent.summarizeAdmittedCompaction = async () => {
			modelCalls++;
			throw new Error("Observer configuration changed before dispatch");
		};
		const undispatched = await parent.prepareCompaction("history", {
			keepRecentTokens: 0,
		});
		await parent.onCompactSession({
			sessionKey: "history",
			operationId: undispatched,
		});
		expect(adapter.gate.claim(undispatched)?.status).toBe("completed");
		// Billing refuses after the dispatch guard passed but before any send.
		parent.summarizeAdmittedCompaction = async (
			..._args: [
				unknown,
				unknown,
				string,
				unknown,
				string,
				{ onDispatchReady(): void; onFailure(error: unknown): void },
			]
		) => {
			modelCalls++;
			_args[5].onDispatchReady();
			const refused = new BillingAdmissionError(
				"monthly_spend_limit_reached",
				"Inference blocked by billing policy: monthly_spend_limit_reached",
			);
			_args[5].onFailure(refused);
			throw refused;
		};
		for (let n = 0; n < 4; n++)
			parent.sessionRepo.appendTurn({
				sessionKey: "billing",
				role: n % 2 ? "assistant" : "user",
				content: `billing source ${n}`,
				ts: n + 1,
			});
		const refused = await parent.prepareCompaction("billing", {
			keepRecentTokens: 0,
		});
		const billingWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await parent.onCompactSession({
			sessionKey: "billing",
			operationId: refused,
		});
		await parent.onCompactSession({
			sessionKey: "billing",
			operationId: refused,
		});
		expect(billingWarn.mock.calls.map(([line]) => line.event)).toEqual([
			"tedi.runtime.compaction_failed",
		]);
		billingWarn.mockRestore();
		expect(adapter.gate.claim(refused)?.status).toBe("completed");
		expect(
			state.storage.kv.get<{ stage: string; result: unknown }>(
				`runtime-compaction:${refused}`,
			),
		).toMatchObject({ stage: "completed", result: { compacted: false } });
		parent.summarizeAdmittedCompaction = dispatchOnce;
		modelCalls = 0;
		parent.sessionRepo.appendTurn({
			sessionKey: "history",
			role: "user",
			content: "next source",
			ts: 5,
		});
		const uncertain = await parent.prepareCompaction("history", {
			keepRecentTokens: 0,
		});
		await expect(
			parent.onCompactSession({
				sessionKey: "different",
				operationId: uncertain,
			}),
		).rejects.toThrow(/original/);
		expect(modelCalls).toBe(0);
		await expect(
			parent.onCompactSession({
				sessionKey: "history",
				operationId: uncertain,
			}),
		).rejects.toThrow(/verified commit/);
		expect(modelCalls).toBe(1);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const warned = () => warn.mock.calls.map(([line]) => line.event);
		// The branch is unchanged, so a retry cannot settle it: report, do not throw.
		await parent.onCompactSession({
			sessionKey: "history",
			operationId: uncertain,
		});
		expect(warned()).toEqual([
			"tedi.runtime.compaction_reconciliation_required",
		]);
		expect(modelCalls).toBe(1);
		expect(adapter.gate.claim(uncertain)?.status).toBe("running");
		// Once the branch moves on, the interrupted pass can never commit.
		parent.sessionRepo.appendTurn({
			sessionKey: "history",
			role: "assistant",
			content: "next answer",
			ts: 6,
		});
		await parent.onCompactSession({
			sessionKey: "history",
			operationId: uncertain,
		});
		expect(modelCalls).toBe(1);
		expect(adapter.gate.claim(uncertain)?.status).toBe("completed");
		expect(
			state.storage.kv.get<{ stage: string; result: unknown }>(
				`runtime-compaction:${uncertain}`,
			),
		).toMatchObject({ stage: "completed", result: null });
		// A branch rewritten before the callback runs can never extend the source.
		for (let n = 0; n < 4; n++)
			parent.sessionRepo.appendTurn({
				sessionKey: "rewritten",
				role: n % 2 ? "assistant" : "user",
				content: `rewritten source ${n}`,
				ts: n + 1,
			});
		const rewritten = await parent.prepareCompaction("rewritten", {
			keepRecentTokens: 0,
		});
		parent.sessionRepo.appendTurn({
			sessionKey: "rewritten",
			role: "user",
			content: "older entry rewrites the branch",
			ts: 0,
		});
		warn.mockClear();
		await parent.onCompactSession({
			sessionKey: "rewritten",
			operationId: rewritten,
		});
		expect(modelCalls).toBe(1);
		expect(warned()).toEqual([]);
		expect(adapter.gate.claim(rewritten)?.status).toBe("completed");
		expect(
			state.storage.kv.get<{ stage: string; result: unknown }>(
				`runtime-compaction:${rewritten}`,
			),
		).toMatchObject({ stage: "completed", result: null });
		warn.mockClear();
		const knownOutcomes = [
			"empty-reply",
			"provider-error",
			"moved-on",
			"moved-during-receipt",
		];
		for (const known of knownOutcomes)
			for (let n = 0; n < 4; n++)
				parent.sessionRepo.appendTurn({
					sessionKey: known,
					role: n % 2 ? "assistant" : "user",
					content: `${known} source ${n}`,
					ts: n + 1,
				});
		let knownCalls = 0;
		for (const known of knownOutcomes) {
			const operation = await parent.prepareCompaction(known, {
				keepRecentTokens: 0,
			});
			const payload = { sessionKey: known, operationId: operation };
			parent.summarizeAdmittedCompaction = async (
				..._args: [
					unknown,
					unknown,
					string,
					unknown,
					string,
					{
						onDispatchReady(): void;
						onReturned(): void;
						onFailure(error: unknown): void;
					},
				]
			) => {
				knownCalls++;
				_args[5].onDispatchReady();
				if (known === "provider-error") {
					const failure = new ObserverProviderResponseError(
						"Azure OpenAI observer fixture: 503 Service Unavailable",
						503,
					);
					_args[5].onFailure(failure);
					throw failure;
				}
				_args[5].onReturned();
				if (known === "empty-reply") return null;
				// An entry older than the summarized span changes that history.
				parent.sessionRepo.appendTurn({
					sessionKey: known,
					role: "user",
					content: "arrived while the provider answered",
					ts: known === "moved-on" ? 0 : 10,
				});
				return "summary of an older branch";
			};
			const hashReceipt = parent.runtimeReceiptHash.bind(parent);
			const hash = vi.spyOn(parent, "runtimeReceiptHash");
			hash.mockImplementation(async (value) => {
				if (
					known === "moved-during-receipt" &&
					value === "summary of an older branch"
				) {
					// Deliver a second callback before the first can store its receipt.
					await parent.onCompactSession(payload);
					expect(adapter.gate.claim(operation)?.status).toBe("completed");
				}
				return hashReceipt(value);
			});
			try {
				await parent.onCompactSession(payload);
				// A settled pass stays quiet on a queue retry.
				await parent.onCompactSession(payload);
			} finally {
				hash.mockRestore();
			}
			expect(adapter.gate.claim(operation)?.status).toBe("completed");
			expect(
				parent.sessionRepo
					.getBranch(known)
					.some((entry: { type: string }) => entry.type === "compaction"),
			).toBe(false);
		}
		expect(knownCalls).toBe(4);
		// An empty reply or error status is a failure; a moved branch is expected.
		expect(warned()).toEqual([
			"tedi.runtime.compaction_failed",
			"tedi.runtime.compaction_failed",
		]);
		warn.mockRestore();
		for (let n = 0; n < 4; n++)
			parent.sessionRepo.appendTurn({
				sessionKey: "race",
				role: n % 2 ? "assistant" : "user",
				content: `race source ${n}`,
				ts: n + 1,
			});
		const raced = await parent.prepareCompaction("race", {
			keepRecentTokens: 0,
		});
		parent.summarizeAdmittedCompaction = async () => {
			modelCalls++;
			adapter.gate.quarantine({
				operationId: "compaction-quarantine",
				expectedGeneration: 1,
				reason: "model returned after epoch quarantine",
			});
			return "actual scripted summary";
		};
		await expect(
			parent.onCompactSession({ sessionKey: "race", operationId: raced }),
		).rejects.toThrow(/verified commit/);
		const racedJournal = state.storage.kv.get<{
			stage: string;
			modelReceipt?: { summaryHash: string };
		}>(`runtime-compaction:${raced}`)!;
		expect(racedJournal.stage).toBe("running");
		expect(racedJournal.modelReceipt?.summaryHash).toHaveLength(64);
		expect(
			parent.sessionRepo
				.getBranch("race")
				.some((entry: { type: string }) => entry.type === "compaction"),
		).toBe(false);

		await parent.onCompactSession(skipped);
		expect(adapter.read()?.state).toBe("quarantined");
		expect(modelCalls).toBe(2);
	});
});

it.each([false, true])("settles cut (ledger fails: %s)", async (fails) => {
	const ns = (env as unknown as { PI_TEST: DurableObjectNamespace }).PI_TEST;
	const stub = ns.get(ns.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_actual, state) => {
		const owner = {
			tediId: "positive-compaction-tedi",
			orgId: "positive-compaction-org",
		};
		state.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS cf_agents_state (id TEXT PRIMARY KEY,state TEXT)",
		);
		state.storage.sql.exec(
			"INSERT OR REPLACE INTO cf_agents_state VALUES ('cf_state_row_id',?)",
			JSON.stringify(owner),
		);
		const adapter = new RuntimeAdmissionDO(state.storage, {
			...owner,
			objectId: state.id.toString(),
		});
		adapter.gate.initialize({
			operationId: "positive-init",
			state: "active",
			evidence: await adapter.prepareEvidence("initialize"),
		});
		const parent = admittedTediDo(state, owner);
		parent.ensureIdentity = async () => undefined;
		parent.modelOverrideForSurface = () => null;
		parent.sessionRepo = new TediSessionRepo({
			readDurable: async () => ({ entries: [], compaction: null }),
			storage: state.storage,
		});
		for (let n = 0; n < 4; n++)
			parent.sessionRepo.appendTurn({
				sessionKey: "known",
				role: n % 2 ? "assistant" : "user",
				content: `known source ${n}`,
				ts: n + 1,
			});
		let modelCalls = 0;
		let ledgerAttempts = 0;
		const summary = "Known scripted summary preserves the first complete turn.";
		Object.defineProperty(parent, "name", { value: "known-tedi" });
		Object.defineProperty(parent, "selfPath", { value: [] });
		parent.runtimeConfigCache = { generation: 1 };
		parent.observerDeploymentForTurn = () => undefined;
		parent.summarizeAdmittedCompaction = async (
			entries: unknown[],
			_previousSummary: unknown,
			_sessionKey: string,
			_options: unknown,
			acceptedOperationId: string,
		) => {
			modelCalls++;
			// Paid inference refuses a provider call without this origin.
			expect(acceptedOperationId).toBe(operationId);
			const guard = parent.observerBeforeDispatch(acceptedOperationId);
			guard();
			expect(readPrivateInferenceOrigin(guard)).not.toBeNull();
			expect(entries).toHaveLength(2);
			// A busy session gains a turn while the provider answers; the
			// summary still covers complete older history, so it commits.
			parent.sessionRepo.appendTurn({
				sessionKey: "known",
				role: "user",
				content: "arrived while the provider answered",
				ts: 10,
			});
			return summary;
		};
		parent.getPlatformClient = async () => ({
			recordRuntimeEvent: async (event: {
				id: string;
				kind: string;
				payload: unknown;
			}) => {
				expect(event.kind).toBe("context.compacted");
				expect(adapter.gate.claim(operationId)?.status).toBe("running");
				expect(
					state.storage.sql
						.exec(
							"SELECT id FROM session_entries WHERE session_key='known' AND type='compaction'",
						)
						.toArray(),
				).toHaveLength(1);
				expect(
					state.storage.kv.get<{ stage: string }>(
						`runtime-compaction:${operationId}`,
					)?.stage,
				).toBe("running");
				ledgerAttempts++;
				if (fails) throw new Error("Compaction ledger write failed");
				const previous =
					(await state.storage.get<unknown[]>("positive-ledger-receipts")) ??
					[];
				await state.storage.put("positive-ledger-receipts", [
					...previous,
					event,
				]);
			},
		});
		const operationId = await parent.prepareCompaction("known", {
			keepRecentTokens: 0,
		});
		await parent.onCompactSession({ sessionKey: "known", operationId });
		const journal = state.storage.kv.get<{
			stage: string;
			result: { compacted: boolean; summary: string };
			modelReceipt: { summaryHash: string };
		}>(`runtime-compaction:${operationId}`)!;
		expect(journal.stage).toBe("completed");
		expect(journal.result).toMatchObject({ compacted: true, summary });
		expect(journal.modelReceipt.summaryHash).toBe(
			await parent.runtimeReceiptHash(summary),
		);
		const rows = state.storage.sql
			.exec<{ type: string; content: string }>(
				"SELECT type,content FROM session_entries WHERE session_key='known'",
			)
			.toArray();
		expect(rows.filter((row) => row.type === "message")).toHaveLength(5);
		expect(rows.filter((row) => row.type === "compaction")).toEqual([
			{ type: "compaction", content: summary },
		]);
		expect(adapter.gate.claim(operationId)?.status).toBe("completed");
		const terminal = JSON.parse(
			state.storage.sql
				.exec<{ record: string }>(
					"SELECT record FROM runtime_admission_receipts WHERE run_id=?",
					operationId,
				)
				.toArray()[0]!.record,
		);
		expect(terminal.sourceId).toBe(operationId);
		expect(terminal.accepted.owner).toEqual({
			...owner,
			objectId: state.id.toString(),
		});
		expect(terminal.receipt.result).toMatchObject({
			compacted: true,
			summary,
		});
		expect(
			(await state.storage.get<unknown[]>("positive-ledger-receipts")) ?? [],
		).toHaveLength(fails ? 0 : 1);
		await parent.onCompactSession({ sessionKey: "known", operationId });
		adapter.gate.quarantine({
			operationId: "positive-held-reconciliation",
			expectedGeneration: 1,
			reason: "verify original completed receipt while inactive",
		});
		await parent.onCompactSession({ sessionKey: "known", operationId });
		expect(modelCalls).toBe(1);
		expect(ledgerAttempts).toBe(1);
		expect(
			(await state.storage.get<unknown[]>("positive-ledger-receipts")) ?? [],
		).toHaveLength(fails ? 0 : 1);
		expect(
			state.storage.sql
				.exec(
					"SELECT id FROM session_entries WHERE session_key='known' AND type='compaction'",
				)
				.toArray(),
		).toHaveLength(1);
		expect(adapter.read()?.state).toBe("quarantined");
	});
});

it("restricts the actual normal conversation provider and survives eviction without enabling tools", async () => {
	const normal = await fixture(crypto.randomUUID());
	await normal.turn("normal-control");
	const control = await inspect(normal, "normal-control");
	expect(control.effects).toBe(1);
	const name = crypto.randomUUID(),
		limited = await fixture(name);
	const first = await limited.restrictedTurn("restricted");
	const snapshot = await inspect(limited, "restricted");
	expect(snapshot.effects).toBe(0);
	expect(snapshot.requests).toHaveLength(1);
	expect(snapshot.facetToolCount).toBe(0);
	expect(snapshot.compactionEnabled).toBe(false);
	expect(snapshot.restrictionReceipts).toHaveLength(1);
	expect(snapshot.restrictionReceipts[0]).toMatchObject({
		runId: "restricted",
		tools: "none",
		learning: "disabled",
		providerToolCount: 0,
		facetToolCount: 0,
		toolChoice: "none",
	});
	const call = snapshot.requests[0]!,
		ordinary = control.requests[0]!;
	expect(call.tools ?? []).toEqual([]);
	expect(snapshot.sdkOptions[0]?.tools).toEqual([]);
	expect(snapshot.sdkOptions[0]?.toolChoice).toEqual({ type: "none" });
	expect(call.tool_choice).toBeUndefined();
	for (const key of ["model", "instructions", "max_output_tokens", "reasoning"])
		expect(call[key]).toEqual(ordinary[key]);
	await abortAllDurableObjects();
	const reopened = await fixture(name);
	expect(await reopened.restrictedTurn("restricted")).toEqual(first);
	const retained = await inspect(reopened, "restricted");
	expect(retained.effects).toBe(0);
	expect(retained.requests).toHaveLength(1);
	expect(retained.facetToolCount).toBe(0);
	const malicious = await fixture(crypto.randomUUID());
	await malicious.restrictedTurn("malicious", true).catch(() => undefined);
	const denied = await inspect(malicious, "malicious");
	expect(denied.effects).toBe(0);
	expect(denied.requests.length).toBeGreaterThan(0);
	for (const options of denied.sdkOptions) {
		expect(options.tools).toEqual([]);
		expect(options.toolChoice).toEqual({ type: "none" });
	}
	for (const request of denied.requests) {
		expect(request.tools ?? []).toEqual([]);
		expect(request.tool_choice).toBeUndefined();
	}
});
