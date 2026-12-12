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

async function probeVoiceSttWebSocket(
	env: Cloudflare.Env,
	model: string,
): Promise<Record<string, unknown>> {
	const ai = rawAi(env);
	if (!ai) return { model, ok: false, error: "AI binding unavailable" };
	const startedAt = Date.now();
	try {
		const resp = (await ai.run(
			model,
			{
				encoding: "linear16",
				sample_rate: "16000",
			},
			{ websocket: true },
		)) as { webSocket?: WebSocket };
		const ws = resp.webSocket;
		if (!ws) {
			return {
				model,
				ok: false,
				hasWebSocket: false,
				ms: Date.now() - startedAt,
			};
		}
		ws.accept();
		ws.close(1000, "provider health probe");
		return {
			model,
			ok: true,
			hasWebSocket: true,
			ms: Date.now() - startedAt,
		};
	} catch (err) {
		return {
			model,
			ok: false,
			error: err instanceof Error ? err.message : String(err),
			ms: Date.now() - startedAt,
		};
	}
}

async function probeVoiceTts(
	env: Cloudflare.Env,
	model: string,
	gateway: boolean,
): Promise<Record<string, unknown>> {
	const ai = rawAi(env);
	if (!ai) {
		return {
			model,
			ok: false,
			error: "AI binding unavailable",
		};
	}
	const startedAt = Date.now();
	try {
		const gatewayId = (env as { AI_GATEWAY_LLM_ID?: string }).AI_GATEWAY_LLM_ID;
		const options: Record<string, unknown> = { returnRawResponse: true };
		if (gateway && gatewayId) options.gateway = { id: gatewayId };
		const response = (await ai.run(
			model,
			{ text: "Tedix voice provider health.", speaker: "asteria" },
			options,
		)) as Response;
		const body = await response.arrayBuffer();
		return {
			model,
			ok: response.ok,
			status: response.status,
			contentType: response.headers.get("content-type"),
			bytes: body.byteLength,
			gateway,
			gatewayId: gateway ? (gatewayId ?? null) : null,
			ms: Date.now() - startedAt,
		};
	} catch (err) {
		return {
			model,
			ok: false,
			gateway,
			error: err instanceof Error ? err.message : String(err),
			ms: Date.now() - startedAt,
		};
	}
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
			: sttOk
				? "streaming STT and TTS providers are reachable"
				: "streaming STT provider did not return a WebSocket",
		stt: { flux },
		tts: { raw: ttsRaw, gateway: ttsGateway },
	});
}
