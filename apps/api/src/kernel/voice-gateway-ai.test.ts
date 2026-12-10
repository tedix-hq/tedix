import { describe, expect, it, vi } from "vite-plus/test";
import { type AiRunner, createVoiceGatewayAi } from "./voice-gateway-ai";

interface RecordedCall {
	model: string;
	input: Record<string, unknown>;
	options: Record<string, unknown> | undefined;
}

function recordingAi(): { ai: AiRunner; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	return {
		ai: {
			run: (model, input, options) => {
				calls.push({ model, input, options });
				return Promise.resolve({ ok: true });
			},
		},
		calls,
	};
}

function gatewayOf(call: RecordedCall): Record<string, unknown> {
	return call.options?.gateway as Record<string, unknown>;
}

function metadataOf(call: RecordedCall): Record<string, unknown> {
	return gatewayOf(call).metadata as Record<string, unknown>;
}

describe("createVoiceGatewayAi — voice-stt (Flux)", () => {
	it("stamps channel/source voice-stt and a voice_stt session usage envelope", async () => {
		const { ai, calls } = recordingAi();
		const runner = createVoiceGatewayAi({
			ai: () => ai,
			gatewayId: () => "test-llm-gateway",
			channel: "voice-stt",
			attribution: () => null,
		});
		await runner.run("@cf/deepgram/flux", {}, { websocket: true });
		const metadata = metadataOf(calls[0]);
		expect(metadata.channel).toBe("voice-stt");
		expect(metadata.source).toBe("voice-stt");
		expect(JSON.parse(metadata.usage as string)).toEqual({
			k: "voice_stt",
			u: "units",
			q: 1,
		});
	});

	it("includes organization and session attribution from the call context", async () => {
		const { ai, calls } = recordingAi();
		const runner = createVoiceGatewayAi({
			ai: () => ai,
			gatewayId: () => "test-llm-gateway",
			channel: "voice-stt",
			attribution: () => ({
				organizationId: "org-123",
				sessionId: "kvoice-abc:conn:1",
			}),
		});
		await runner.run("@cf/deepgram/flux", {}, { websocket: true });
		const metadata = metadataOf(calls[0]);
		expect(metadata.orgId).toBe("org-123");
		expect(metadata.sessionId).toBe("kvoice-abc:conn:1");
	});
});

describe("createVoiceGatewayAi — voice-tts", () => {
	it("keeps TTS attributed as voice-tts with a character usage envelope", async () => {
		const { ai, calls } = recordingAi();
		const runner = createVoiceGatewayAi({
			ai: () => ai,
			gatewayId: () => "test-llm-gateway",
			channel: "voice-tts",
			attribution: () => ({ organizationId: "org-123" }),
		});
		await runner.run("@cf/some-tts", { text: "hello there" });
		const metadata = metadataOf(calls[0]);
		expect(metadata.channel).toBe("voice-tts");
		expect(metadata.source).toBe("voice-tts");
		expect(JSON.parse(metadata.usage as string)).toEqual({
			k: "voice_tts",
			u: "characters",
			q: 11,
		});
	});
});

describe("createVoiceGatewayAi — gateway enforcement", () => {
	it("enforces the configured gateway id over a caller-supplied one", async () => {
		const { ai, calls } = recordingAi();
		const runner = createVoiceGatewayAi({
			ai: () => ai,
			gatewayId: () => "test-llm-gateway",
			channel: "voice-stt",
			attribution: () => null,
		});
		await runner.run(
			"@cf/deepgram/flux",
			{},
			{ websocket: true, gateway: { id: "some-other-gateway" } },
		);
		expect(gatewayOf(calls[0]).id).toBe("test-llm-gateway");
	});

	it("keeps a successful provider result when the observer fails and logs no speech", async () => {
		const { ai } = recordingAi();
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const runner = createVoiceGatewayAi({
			ai: () => ai,
			gatewayId: () => "test-llm-gateway",
			channel: "voice-stt",
			attribution: () => null,
			afterRun: () => {
				throw new Error("spoken content sk_live_secret", {
					cause: new TypeError("provider DSR=secret"),
				});
			},
		});
		await expect(
			runner.run("@cf/deepgram/flux", { text: "private" }),
		).resolves.toEqual({ ok: true });
		expect(log).toHaveBeenCalledWith({
			component: "kernel-voice",
			event: "voice.gateway_observer_failed",
			channel: "voice-stt",
			exception: { type: "Error", cause: { type: "TypeError" } },
		});
		expect(JSON.stringify(log.mock.calls)).not.toMatch(
			/spoken content|sk_live_secret|DSR=secret|stack/,
		);
		log.mockRestore();
	});
});

describe("createVoiceGatewayAi — fail-closed Gateway configuration", () => {
	it.each(["voice-stt", "voice-tts"] as const)(
		"throws for %s when the Gateway id is absent and never calls raw AI",
		async (channel) => {
			const { ai, calls } = recordingAi();
			const runner = createVoiceGatewayAi({
				ai: () => ai,
				gatewayId: () => undefined,
				channel,
				attribution: () => null,
			});
			await expect(async () =>
				runner.run("@cf/deepgram/flux", {}, { websocket: true }),
			).rejects.toThrow(/AI_GATEWAY_LLM_ID is not configured/);
			expect(calls).toHaveLength(0);
		},
	);
});
