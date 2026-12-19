import type { RecordVoiceProviderUsageInput } from "@tedix/api-contract/schemas/billing-provider-costs";
import { WORKERS_AI_STREAMING_STT_MODEL } from "@tedix/voice/provider-models";
import { logKernelVoiceFailure } from "./kernel-voice-log";
import type { KernelVoiceContext } from "./kernel-voice-session";
import {
	type AiRunner,
	createVoiceGatewayAi,
	type VoiceChannel,
} from "./voice-gateway-ai";

export function createKernelVoiceAi(
	env: Cloudflare.Env,
	channel: VoiceChannel,
	activeContext: () => KernelVoiceContext | null,
	waitUntil: (promise: Promise<void>) => void,
): AiRunner {
	return createVoiceGatewayAi({
		beforeRun: async (organizationId) => {
			const [
				{ coreQueryDb, withCoreStore },
				{ requireUnrestrictedModelEgress },
			] = await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("../services/unrouted-model-egress"),
			]);
			await withCoreStore(env, () =>
				requireUnrestrictedModelEgress(
					coreQueryDb(env),
					organizationId,
					"Live voice",
				),
			);
		},
		ai: () => {
			const ai = (env as { AI?: AiRunner }).AI;
			if (!ai) throw new Error("[KernelVoiceDO] AI binding unavailable");
			return ai;
		},
		gatewayId: () => (env as { AI_GATEWAY_LLM_ID?: string }).AI_GATEWAY_LLM_ID,
		channel,
		attribution: () => {
			const active = activeContext();
			return active
				? { organizationId: active.organizationId, sessionId: active.callId }
				: null;
		},
		afterRun: ({ model, input, result, gatewayLogId }) => {
			const active = activeContext();
			if (!active) return;
			if (channel === "voice-stt") {
				active.sttGatewayLogId = gatewayLogId;
				return;
			}
			if (result instanceof Response && !result.ok) return;
			const text = typeof input.text === "string" ? input.text : "";
			active.ttsCount += 1;
			waitUntil(
				recordVoiceUsage(env, {
					organizationId: active.organizationId,
					providerUsageId: `workers-ai:voice-tts:${active.callId}:${active.ttsCount}`,
					gatewayLogId,
					provider: "workers-ai",
					model,
					usageKind: "voice_tts",
					unit: "characters",
					quantity: Math.max(1, text.length),
					occurredAt: new Date().toISOString(),
					metadata: {
						callId: active.callId,
						channel,
						sequence: active.ttsCount,
					},
				}),
			);
		},
	});
}

async function recordVoiceUsage(
	env: Cloudflare.Env,
	input: RecordVoiceProviderUsageInput,
): Promise<void> {
	try {
		// Keep the billing/query graph off the cold voice isolate until a
		// successful provider call actually needs to be recorded.
		const [{ coreDb, withCoreStore }, { recordVoiceProviderUsage }] =
			await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("../lib/voice-provider-usage"),
			]);
		await withCoreStore(env, () =>
			recordVoiceProviderUsage(coreDb(env), input),
		);
	} catch (error) {
		logKernelVoiceFailure("voice.usage_write_failed", error, {
			usageKind: input.usageKind,
		});
	}
}

export async function recordKernelVoiceSttUsage(
	env: Cloudflare.Env,
	ctx: KernelVoiceContext,
	endedAt: number,
): Promise<void> {
	if (!ctx.providerStartedAt || ctx.sttRecorded) return;
	ctx.sttRecorded = true;
	await recordVoiceUsage(env, {
		organizationId: ctx.organizationId,
		providerUsageId: `workers-ai:voice-stt:${ctx.callId}`,
		gatewayLogId: ctx.sttGatewayLogId,
		provider: "workers-ai",
		model: WORKERS_AI_STREAMING_STT_MODEL,
		usageKind: "voice_stt",
		unit: "seconds",
		quantity: Math.max(1, Math.ceil((endedAt - ctx.providerStartedAt) / 1000)),
		occurredAt: new Date(endedAt).toISOString(),
		metadata: { callId: ctx.callId, channel: "voice-stt" },
	});
}
