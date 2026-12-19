import { describe, expect, it, vi } from "vite-plus/test";
import { createEmbeddedClient } from "./embedded-client";
import { embeddedResumeWatermarkKey } from "./embedded-resume-watermark";
import { createResumeWatermarkStore } from "./resume-watermark";
import type {
	EmbeddedSessionStub,
	EmbeddedTurnInput,
} from "./embedded-contract";

function stub(stream: EmbeddedSessionStub["stream"]): EmbeddedSessionStub {
	return {
		ping: async () => undefined,
		readTranscript: async () => ({ messages: [] }),
		readCompletedTurn: async () => null,
		stream,
		cancel: async () => ({}),
		resolvePageTool: async () => ({ accepted: true }),
		listApprovals: async () => ({}),
		requestApproval: async () => ({}),
		resolveApproval: async () => ({}),
		pin: async () => ({}),
		metrics: async () => undefined,
		callPortableTool: async () => ({}),
		rankPortableTools: async () => ({ rankedIds: null, receipt: null }),
		listConversationCapabilities: async () => ({
			attached: [],
			available: [],
			authority: "context_only",
		}),
		attachConversationCapability: async () => ({
			capability: {
				id: "11111111-1111-4111-8111-111111111111",
				capabilityId: "22222222-2222-4222-8222-222222222222",
				replayName: "research",
				name: "Research",
				slug: "research",
				whyPresent: { type: "user", actorId: "user-1", attachedAt: "now" },
				authority: "context_only",
			},
		}),
		detachConversationCapability: async (referenceId) => ({
			detached: true,
			referenceId,
		}),
		listConversationArtifactPins: async () => ({ pins: [] }),
		attachConversationArtifactPin: async () => ({
			pin: {
				id: "33333333-3333-4333-8333-333333333333",
				artifactId: "artifact-1",
				replayName: "approved_report",
				revision: { algorithm: "sha256", digest: "a".repeat(64) },
				artifact: {
					name: "Report",
					kind: "file",
					mimeType: "text/plain",
					uri: "r2://bucket/report",
				},
				state: "active",
				whyPresent: { type: "user", actorId: "user-1", attachedAt: "now" },
				authority: "context_only",
			},
		}),
		detachConversationArtifactPin: async (pinId) => ({ detached: true, pinId }),
	};
}

describe("embedded client replay", () => {
	it("commits complete frames only and resumes without resubmitting the turn", async () => {
		const inputs: EmbeddedTurnInput[] = [];
		const retries: Array<{ attempt: number; delayMs: number }> = [];
		const sessions = [
			stub(async (input, subscriber) => {
				inputs.push(input);
				await subscriber({ id: "run:1", event: { kind: "delta", text: "A" } });
				throw new Error("socket lost after a partial next frame");
			}),
			stub(async (input, subscriber) => {
				inputs.push(input);
				// A replay may include the last committed event. The client must not
				// duplicate it and must commit B before advancing its cursor.
				await subscriber({ id: "run:1", event: { kind: "delta", text: "A" } });
				await subscriber({ id: "run:2", event: { kind: "delta", text: "B" } });
				await subscriber({ id: "run:3", event: { kind: "done", text: "AB" } });
			}),
		];
		let connections = 0;
		const client = createEmbeddedClient(
			async () => ({
				streamUrl: "https://runtime.example/chat/stream",
				token: "signed",
			}),
			async () => sessions[connections++]!,
			{
				onRetry: ({ attempt, delayMs }) => retries.push({ attempt, delayMs }),
			},
		);
		let text = "";
		await client.stream(
			{ clientRequestId: "request_123", text: "hello" },
			async ({ event }) => {
				if (event.kind === "delta") text += String(event.text ?? "");
			},
		);
		expect(text).toBe("AB");
		expect(inputs).toEqual([
			{
				clientRequestId: "request_123",
				text: "hello",
				resume: false,
				lastEventId: undefined,
			},
			{
				clientRequestId: "request_123",
				text: "hello",
				resume: true,
				lastEventId: "run:1",
			},
		]);
		expect(retries).toEqual([{ attempt: 1, delayMs: 1000 }]);
		client.dispose();
	});

	it("retries a recoverable terminal frame with the same idempotency key", async () => {
		const inputs: EmbeddedTurnInput[] = [];
		const delivered: string[] = [];
		const retries: Array<{ attempt: number; delayMs: number }> = [];
		const sessions = [
			stub(async (input, subscriber) => {
				inputs.push(input);
				await subscriber({
					id: null,
					event: {
						kind: "error",
						message: "stream_unavailable",
						recoverable: true,
					},
				});
			}),
			stub(async (input, subscriber) => {
				inputs.push(input);
				await subscriber({ id: "run:1", event: { kind: "delta", text: "A" } });
				await subscriber({ id: "run:2", event: { kind: "done", text: "A" } });
			}),
		];
		let connections = 0;
		const client = createEmbeddedClient(
			async () => ({ streamUrl: "https://runtime.example", token: "t" }),
			async () => sessions[connections++]!,
			{
				onRetry: ({ attempt, delayMs }) => retries.push({ attempt, delayMs }),
			},
		);
		await client.stream(
			{ clientRequestId: "request_recoverable", text: "q" },
			({ event }) => {
				delivered.push(String(event.kind));
			},
		);
		expect(delivered).toEqual(["delta", "done"]);
		expect(
			inputs.map(({ clientRequestId, resume }) => ({
				clientRequestId,
				resume,
			})),
		).toEqual([
			{ clientRequestId: "request_recoverable", resume: false },
			{ clientRequestId: "request_recoverable", resume: true },
		]);
		expect(retries).toEqual([{ attempt: 1, delayMs: 1000 }]);
		client.dispose();
	});
});

const credentials = async () => ({
	streamUrl: "https://runtime.example",
	token: "signed",
});

/**
 * Drive one `stream()` invocation to its rejection.
 *
 * The retry loop only leaves through `done` or an exhausted budget, and the
 * budget costs 1+2+4+8s of backoff, so the clock is faked rather than waited.
 */
async function exhaust(turn: Promise<void>, message: string | RegExp) {
	const rejected = expect(turn).rejects.toThrow(message);
	await vi.advanceTimersByTimeAsync(30_000);
	await rejected;
}

describe("embedded resume watermark across stream() invocations", () => {
	it("keys watermarks per conversation so one scope cannot seed another", async () => {
		vi.useFakeTimers();
		// The dangerous shape: ONE store shared by two tenants' clients, whose
		// turns happen to carry the same client request id.
		const watermarks = createResumeWatermarkStore<string>();
		const inputs: { a: EmbeddedTurnInput[]; b: EmbeddedTurnInput[] } = {
			a: [],
			b: [],
		};
		const build = (scope: "a" | "b", live: () => boolean) =>
			createEmbeddedClient(
				credentials,
				async () =>
					stub(async (input, deliver) => {
						inputs[scope].push(input);
						if (live()) {
							if (!input.lastEventId)
								await deliver({
									id: `${scope}:1`,
									event: { kind: "delta", text: "A" },
								});
							return;
						}
						await deliver({
							id: `${scope}:9`,
							event: { kind: "done", text: "A" },
						});
					}),
				{},
				{ resumeWatermarks: watermarks, resumeScope: `tenant-${scope}` },
			);
		let liveA = true;
		const clientA = build("a", () => liveA);
		const clientB = build("b", () => false);
		try {
			await exhaust(
				clientA.stream(
					{ clientRequestId: "shared-id", text: "hi" },
					async () => {},
				),
				"Subscription ended before completion",
			);
			expect(
				watermarks.peek(embeddedResumeWatermarkKey("tenant-a", "shared-id")),
			).toBe("a:1");
			// The other tenant's client, same request id: it must open COLD.
			await clientB.stream(
				{ clientRequestId: "shared-id", text: "hi" },
				async () => {},
			);
			expect(inputs.b).toEqual([
				{
					clientRequestId: "shared-id",
					text: "hi",
					resume: false,
					lastEventId: undefined,
				},
			]);
			// And A's watermark is still its own.
			liveA = false;
			await clientA.stream(
				{ clientRequestId: "shared-id", text: "hi" },
				async () => {},
			);
			expect(inputs.a.at(-1)).toMatchObject({
				resume: true,
				lastEventId: "a:1",
			});
		} finally {
			clientA.dispose();
			clientB.dispose();
			vi.useRealTimers();
		}
	});
});
