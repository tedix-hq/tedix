import { releaseVoiceHold, settleVoiceHold } from "@tedix/voice/billing";
import { WORKERS_AI_STREAMING_STT_MODEL } from "@tedix/voice/provider-models";
import { createInstrumentedVoiceTranscriber } from "@tedix/voice/runtime";
import { type Transcriber, WorkersAIFluxSTT, WorkersAITTS } from "agents/voice";
import { unrestrictedModelAi } from "./unrouted-model-egress";
import { admitLiveVoice, billStreamingTranscription } from "./voice-billing";
import type { VoiceCallContext } from "./voice-call-session";
import { recordVoiceProviderUsage } from "./voice-provider-usage-client";

/** Minimal Workers AI surface used by the live voice providers. */
type AiRunner = {
	aiGatewayLogId?: string;
	run(
		model: string,
		input: Record<string, unknown>,
		options?: Record<string, unknown>,
	): Promise<unknown>;
};

type WaitUntil = (work: Promise<unknown>) => void;

function rawVoiceAi(
	env: Cloudflare.Env,
	organizationId: () => string,
): AiRunner {
	const ai = (env as { AI?: AiRunner }).AI;
	if (!ai) throw new Error("[VoiceCallDO] AI binding unavailable");
	return unrestrictedModelAi(env, ai, organizationId);
}

export function createVoiceCallTranscriber(
	env: Cloudflare.Env,
	actor: VoiceCallContext | undefined,
	waitUntil: WaitUntil,
	telemetry: Pick<
		Parameters<typeof createInstrumentedVoiceTranscriber>[0],
		"fields" | "log"
	>,
): Transcriber | null {
	// Flux opens a Workers AI WebSocket, so it uses the raw binding.
	const ai = billStreamingTranscription(
		rawVoiceAi(env, () => actor?.organizationId ?? ""),
		env,
		actor,
		waitUntil,
	);
	return createInstrumentedVoiceTranscriber({
		base: new WorkersAIFluxSTT(ai, { eotTimeoutMs: 3000 }),
		...telemetry,
	});
}

export function createVoiceCallTts(
	env: Cloudflare.Env,
	getActiveCall: () => VoiceCallContext | null,
	waitUntil: WaitUntil,
): WorkersAITTS {
	const gatewayId = (env as { AI_GATEWAY_LLM_ID?: string }).AI_GATEWAY_LLM_ID;
	return new WorkersAITTS({
		run: async (model, input, options) => {
			const text = typeof input.text === "string" ? input.text : "";
			const call = getActiveCall();
			if (!call) throw new Error("Missing attribution for live speech");
			const ai = rawVoiceAi(env, () => call.organizationId);
			const quantity = Math.max(1, text.length);
			const hold = await admitLiveVoice(env, call, {
				model,
				usageKind: "voice_tts",
				unit: "characters",
				estimatedQuantity: quantity,
			});
			const priorGatewayLogId = ai.aiGatewayLogId?.trim() || null;
			const gateway = (
				options as { gateway?: Record<string, unknown> } | undefined
			)?.gateway;
			let result: unknown;
			try {
				result = await ai.run(
					model,
					input,
					gatewayId
						? {
								...options,
								gateway: {
									...gateway,
									id: gatewayId,
									metadata: {
										channel: "voice-tts",
										orgId: call.organizationId,
										tediId: call.tediId,
										usage: JSON.stringify({
											k: "voice_tts",
											u: "characters",
											q: quantity,
										}),
									},
								},
							}
						: options,
				);
			} catch (error) {
				await releaseVoiceHold(hold, "provider_failed", "voice-tts");
				throw error;
			}
			if (result instanceof Response && !result.ok) {
				await releaseVoiceHold(hold, "provider_failed", "voice-tts");
				return result;
			}
			if (hold) {
				await settleVoiceHold(hold, { quantity, measured: true }, "voice-tts");
				return result;
			}
			call.ttsCount += 1;
			waitUntil(
				recordVoiceProviderUsage(env, {
					organizationId: call.organizationId,
					tediId: call.tediId,
					providerUsageId: `workers-ai:voice-tts:${call.callId}:${call.ttsCount}`,
					gatewayLogId:
						ai.aiGatewayLogId?.trim() &&
						ai.aiGatewayLogId.trim() !== priorGatewayLogId
							? ai.aiGatewayLogId.trim()
							: null,
					provider: "workers-ai",
					model,
					usageKind: "voice_tts",
					unit: "characters",
					quantity,
					occurredAt: new Date().toISOString(),
					metadata: {
						callId: call.callId,
						channel: "voice-tts",
						sequence: call.ttsCount,
					},
				}),
			);
			return result;
		},
	});
}

export async function recordVoiceCallSttUsage(
	env: Cloudflare.Env,
	call: VoiceCallContext,
	endedAt: number,
): Promise<void> {
	if (
		env.TEDIX_BILLING_SETTLEMENT_MODE === "managed" ||
		!call.providerStartedAt ||
		call.sttRecorded
	)
		return;
	call.sttRecorded = true;
	await recordVoiceProviderUsage(env, {
		organizationId: call.organizationId,
		tediId: call.tediId,
		providerUsageId: `workers-ai:voice-stt:${call.callId}`,
		provider: "workers-ai",
		model: WORKERS_AI_STREAMING_STT_MODEL,
		usageKind: "voice_stt",
		unit: "seconds",
		quantity: Math.max(1, Math.ceil((endedAt - call.providerStartedAt) / 1000)),
		occurredAt: new Date(endedAt).toISOString(),
		metadata: { callId: call.callId, channel: "voice-stt" },
	});
}
