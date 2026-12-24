import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createEmbeddedClient } from "./embedded-client";
import type { EmbeddedSessionStub } from "./embedded-contract";
import { createResumeWatermarkStore } from "./resume-watermark";
import type { RuntimeFrame } from "./runtime-frames";

function stub(stream: EmbeddedSessionStub["stream"]): EmbeddedSessionStub {
	const methods: Pick<EmbeddedSessionStub, "stream" | "readCompletedTurn"> = {
		stream,
		readCompletedTurn: async () => null,
	};
	return methods as EmbeddedSessionStub;
}

const credentials = async () => ({
	streamUrl: "https://runtime.example",
	token: "signed",
});

describe("embedded client replay", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("resumes after a recoverable frame without delivering it or repeating the last delta", async () => {
		const input = { clientRequestId: "request_recoverable", text: "hello" };
		const delta: RuntimeFrame = {
			id: "run:1",
			event: { kind: "delta", text: "A" },
		};
		const resumed = vi.fn<EmbeddedSessionStub["stream"]>(async (_, deliver) => {
			await deliver(delta);
			await deliver({ id: "run:2", event: { kind: "done", text: "A" } });
		});
		const connect = vi
			.fn(async () => stub(resumed))
			.mockResolvedValueOnce(
				stub(async (_, deliver) => {
					await deliver(delta);
					await deliver({
						id: null,
						event: { kind: "error", recoverable: true },
					});
				}),
			);
		const client = createEmbeddedClient(credentials, connect);
		const delivered: Array<string | null> = [];
		try {
			const turn = client.stream(input, ({ id }) => {
				delivered.push(id);
			});
			await Promise.all([turn, vi.runAllTimersAsync()]);
			expect(resumed.mock.calls[0]?.[0]).toMatchObject({
				clientRequestId: input.clientRequestId,
				resume: true,
				lastEventId: "run:1",
			});
			expect(delivered).toEqual(["run:1", "run:2"]);
		} finally {
			client.dispose();
		}
	});

	it("resumes a parked cursor only in the conversation that received it", async () => {
		const watermarks = createResumeWatermarkStore<string>();
		const input = { clientRequestId: "shared-id", text: "hello" };
		const streamA = vi
			.fn<EmbeddedSessionStub["stream"]>()
			.mockResolvedValue(undefined)
			.mockImplementationOnce(async (_, deliver) => {
				await deliver({ id: "a:1", event: { kind: "delta", text: "A" } });
			});
		const streamB = vi.fn<EmbeddedSessionStub["stream"]>(async (_, deliver) => {
			await deliver({ id: "b:1", event: { kind: "done" } });
		});
		const clientA = createEmbeddedClient(
			credentials,
			async () => stub(streamA),
			{},
			{
				resumeWatermarks: watermarks,
				resumeScope: "conversation-a",
			},
		);
		const clientB = createEmbeddedClient(
			credentials,
			async () => stub(streamB),
			{},
			{
				resumeWatermarks: watermarks,
				resumeScope: "conversation-b",
			},
		);
		const deliver = () => {};
		try {
			await Promise.all([
				expect(clientA.stream(input, deliver)).rejects.toThrow(),
				vi.runAllTimersAsync(),
			]);

			await clientB.stream(input, deliver);
			expect(streamB.mock.calls[0]?.[0]).toMatchObject({
				resume: false,
				lastEventId: undefined,
			});

			streamA.mockImplementationOnce(async (_, deliver) => {
				await deliver({ id: "a:2", event: { kind: "done" } });
			});
			await clientA.stream(input, deliver);
			expect(streamA.mock.calls.at(-1)?.[0]).toMatchObject({
				resume: true,
				lastEventId: "a:1",
			});
		} finally {
			clientA.dispose();
			clientB.dispose();
		}
	});
});
