import { TimeoutError, withTimeout } from "./with-timeout";

const VOICE_PROBE_TIMEOUT_MS = 10_000;

type AiRunner = {
	run(
		model: string,
		input: Record<string, unknown>,
		options?: Record<string, unknown>,
	): Promise<unknown>;
};

function rawAi(env: Cloudflare.Env): AiRunner | null {
	return (env as { AI?: AiRunner }).AI ?? null;
}

async function runVoiceProbe(
	probe: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
	const startedAt = Date.now();
	try {
		const result = await withTimeout(
			probe(),
			VOICE_PROBE_TIMEOUT_MS,
			"Voice provider probe",
		);
		return { ...result, ms: Date.now() - startedAt };
	} catch (error) {
		return {
			ok: false,
			error:
				error instanceof TimeoutError
					? "timeout"
					: error instanceof Error
						? error.message
						: String(error),
			ms: Date.now() - startedAt,
		};
	}
}

async function probeVoiceSttWebSocket(
	env: Cloudflare.Env,
	model: string,
): Promise<Record<string, unknown>> {
	const ai = rawAi(env);
	if (!ai) return { model, ok: false, error: "AI binding unavailable" };
	const result = await runVoiceProbe(async () => {
		const resp = (await ai.run(
			model,
			{
				encoding: "linear16",
				sample_rate: "16000",
			},
			{ websocket: true },
		)) as { webSocket?: WebSocket };
		const ws = resp.webSocket;
		if (!ws) return { ok: false, hasWebSocket: false };
		ws.accept();
		ws.close(1000, "provider health probe");
		return { ok: true, hasWebSocket: true };
	});
	return { model, ...result };
}

async function probeVoiceTts(
	env: Cloudflare.Env,
	model: string,
	gateway: boolean,
): Promise<Record<string, unknown>> {
	const gatewayId = gateway ? env.AI_GATEWAY_LLM_ID : null;
	if (gateway && !gatewayId) {
		return {
			model,
			ok: false,
			gateway,
			error: "AI_GATEWAY_LLM_ID not configured",
		};
	}
	const ai = rawAi(env);
	if (!ai) return { model, ok: false, error: "AI binding unavailable" };
	const result = await runVoiceProbe(async () => {
		const options: Record<string, unknown> = { returnRawResponse: true };
		if (gatewayId) options.gateway = { id: gatewayId };
		const response = (await ai.run(
			model,
			{ text: "Tedix voice provider health.", speaker: "asteria" },
			options,
		)) as Response;
		const body = await response.arrayBuffer();
		return {
			ok: response.ok,
			status: response.status,
			contentType: response.headers.get("content-type"),
			bytes: body.byteLength,
			gatewayId,
		};
	});
	return { model, gateway, ...result };
}

export async function probeVoiceProviders(
	env: Cloudflare.Env,
	models: { stt: string; tts: string },
): Promise<Response> {
	const [flux, ttsRaw, ttsGateway] = await Promise.all([
		probeVoiceSttWebSocket(env, models.stt),
		probeVoiceTts(env, models.tts, false),
		probeVoiceTts(env, models.tts, true),
	]);
	const sttOk = Boolean(flux.ok);
	const ttsOk = Boolean(ttsRaw.ok && ttsGateway.ok);
	const environment =
		(env as { ENVIRONMENT?: string }).ENVIRONMENT ?? "unknown";
	const localWorkersAiWebSocketLimitation =
		environment === "development" && !sttOk && ttsOk;
	return Response.json({
		status: sttOk && ttsOk ? "ok" : "degraded",
		provider: "workers-ai",
		environment,
		diagnosis: localWorkersAiWebSocketLimitation
			? "local Workers AI binding returned no streaming STT WebSocket; validate live calls on a deployed Worker runtime"
			: !sttOk
				? "streaming STT provider did not return a WebSocket"
				: ttsOk
					? "streaming STT and TTS providers are reachable"
					: "a TTS provider probe failed",
		stt: { flux },
		tts: { raw: ttsRaw, gateway: ttsGateway },
	});
}
