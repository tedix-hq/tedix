import { describe, expect, it, vi } from "vite-plus/test";
import {
	EmbeddedRoot,
	type EmbeddedCapabilityAdapter,
} from "./embedded-capability";
import { EMBEDDED_STREAM_CURSOR_REJECTED } from "./embedded-contract";

function fixture() {
	const authority = {
		sessionKey: "conversation-1",
		subject: "demo-user",
		tenant: "acme",
		origin: "https://www.acme.example",
		expiresAt: Date.now() + 60_000,
	};
	const unexpected = async () => {
		throw new Error("Unexpected adapter call");
	};
	const adapter = {
		authorize: vi.fn<EmbeddedCapabilityAdapter["authorize"]>(
			async () => authority,
		),
		stream: vi.fn<EmbeddedCapabilityAdapter["stream"]>(
			async () => new Response(""),
		),
		cancel: vi.fn<EmbeddedCapabilityAdapter["cancel"]>(async () => {}),
		pin: vi.fn<EmbeddedCapabilityAdapter["pin"]>(async () => {}),
		metrics: vi.fn<EmbeddedCapabilityAdapter["metrics"]>(async () => {}),
		readTranscript: unexpected,
		listApprovals: unexpected,
		requestApproval: unexpected,
		resolveApproval: unexpected,
		callPortableTool: unexpected,
		rankPortableTools: unexpected,
		listConversationCapabilities: unexpected,
		attachConversationCapability: unexpected,
		detachConversationCapability: unexpected,
		listConversationArtifactPins: unexpected,
		attachConversationArtifactPin: unexpected,
		detachConversationArtifactPin: unexpected,
		runId: (turnKey: string) => `tedi:chat:${turnKey}`,
	} satisfies EmbeddedCapabilityAdapter;
	return { adapter, authority };
}

const turn = { text: "test", clientRequestId: "request_1234" };

describe("embedded capability boundary", () => {
	it("rejects malformed milestone batches before forwarding them", async () => {
		const { adapter } = fixture();
		using root = new EmbeddedRoot(adapter);
		const session = await root.authenticate("valid");
		const event = {
			eventId: "11111111-1111-4111-8111-111111111111",
			milestone: "failed",
			durationMs: 1,
			phase: "submit",
			errorCode: "timeout",
		} as const;
		const batch = {
			conversationId: "conversation-1",
			clientRequestId: turn.clientRequestId,
			events: [event],
		};
		for (const field of ["eventId", "phase", "errorCode"] as const) {
			await expect(
				session.metrics({
					...batch,
					events: [{ ...event, [field]: [event[field]] }],
				}),
			).rejects.toThrow();
		}
		const extraKey = { ...batch, unexpected: true };
		await expect(session.metrics(extraKey)).rejects.toThrow();
		expect(adapter.metrics).not.toHaveBeenCalled();

		await session.metrics(batch);
		expect(adapter.metrics).toHaveBeenCalledTimes(1);
	});

	it("does not mint a session or retry authorization after authentication fails", async () => {
		const { adapter } = fixture();
		using root = new EmbeddedRoot(adapter);
		adapter.authorize.mockRejectedValueOnce(new Error("Forbidden"));

		await expect(root.authenticate("invalid")).rejects.toThrow();
		await expect(root.authenticate("valid")).rejects.toThrow();
		expect(adapter.authorize.mock.calls).toEqual([["invalid"]]);
	});

	it("does not dispatch writes after credentials are revoked", async () => {
		const { adapter } = fixture();
		using root = new EmbeddedRoot(adapter);
		const session = await root.authenticate("valid");
		await session.pin("Approved summary");
		expect(adapter.pin).toHaveBeenCalledTimes(1);

		adapter.authorize.mockRejectedValue(new Error("Forbidden"));
		await expect(session.pin("Must not save")).rejects.toThrow();
		expect(adapter.pin).toHaveBeenCalledTimes(1);
	});

	it("cancels the streamed turn using a tenant-scoped key", async () => {
		const { adapter, authority } = fixture();
		using root = new EmbeddedRoot(adapter);
		const session = await root.authenticate("valid");
		await session.stream(turn, async () => {});
		const turnKey = adapter.stream.mock.calls[0]![1].turnKey;

		await session.cancel(turn.clientRequestId);
		expect(adapter.cancel).toHaveBeenCalledWith(
			"valid",
			turnKey,
			expect.any(AbortSignal),
		);

		adapter.authorize.mockResolvedValue({
			...authority,
			tenant: "other-tenant",
		});
		using otherRoot = new EmbeddedRoot(adapter);
		const otherSession = await otherRoot.authenticate("valid");
		await otherSession.stream(turn, async () => {});
		expect(adapter.stream.mock.calls[1]![1].turnKey).not.toBe(turnKey);
	});

	it("rejects a foreign resume cursor before opening the stream", async () => {
		const { adapter } = fixture();
		using root = new EmbeddedRoot(adapter);
		const session = await root.authenticate("valid");

		await expect(
			session.stream(
				{ ...turn, resume: true, lastEventId: "foreign:chat:run:1" },
				async () => {},
			),
		).rejects.toThrow(EMBEDDED_STREAM_CURSOR_REJECTED);
		expect(adapter.stream).not.toHaveBeenCalled();
	});
});
