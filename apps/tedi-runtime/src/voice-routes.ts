import { VoiceBillingRefusal } from "@tedix/voice/billing";
import {
	WORKERS_AI_STREAMING_STT_MODEL,
	WORKERS_AI_TTS_MODEL,
} from "@tedix/voice/provider-models";
import { encodeBase64Audio, transcribeAudioAttachment } from "@tedix/voice/stt";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { pickEchoableSubprotocol } from "@tedix/worker-kit/request-auth";
import type { ResolvedTedi } from "./isolate-health";
import { ACTING_USER_HEADER } from "./mcp-authorization";
import { runtimeVoiceBilling } from "./voice-billing";
import { probeVoiceProviders } from "./voice-probes";
import { authenticateAcpUpgrade } from "./worker-auth";

const DEFAULT_VOICE_SESSION_KEY = "agent:main:main";
const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;

export async function handleVoiceProviderHealth(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<Response> {
	if (request.method !== "GET") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	const auth = await authenticateAcpUpgrade(request, env, tedi);
	if (!auth.ok) return auth.response;
	return probeVoiceProviders(env, {
		stt: WORKERS_AI_STREAMING_STT_MODEL,
		tts: WORKERS_AI_TTS_MODEL,
	});
}

// Calls use the same conversation key as the canonical chat session by default.
export function handleVoiceCall(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<Response> {
	const voiceUrl = new URL(request.url);
	const conversationKey =
		voiceUrl.searchParams.get("conversation") ?? DEFAULT_VOICE_SESSION_KEY;
	voiceUrl.searchParams.set("agent", tedi.isolateAgentId);
	voiceUrl.searchParams.set("conversation", conversationKey);
	return forwardVoiceSocket(request, env, tedi, voiceUrl, {
		binding: "VOICE_CALL",
		// The object keeps call history, so its name must stay with this tedi.
		name: `${tedi.isolateAgentId}:${conversationKey}`,
		service: "tedi-runtime-voice",
	});
}

// Dictation sessions are per tedi. VoiceInputDO enforces one active session.
export function handleVoiceInput(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<Response> {
	return forwardVoiceSocket(request, env, tedi, new URL(request.url), {
		binding: "VOICE_INPUT",
		name: `${tedi.isolateAgentId}:input`,
		service: "tedi-runtime-voice-input",
	});
}

async function forwardVoiceSocket(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	voiceUrl: URL,
	route: {
		binding: "VOICE_CALL" | "VOICE_INPUT";
		name: string;
		service: string;
	},
): Promise<Response> {
	if (!(env as { AI?: unknown }).AI) {
		return new Response(
			JSON.stringify({
				error: "Not Implemented",
				message: "Voice (Workers AI) binding is not configured",
			}),
			{ status: 501, headers: { "Content-Type": "application/json" } },
		);
	}
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return Response.json({
			status: "ok",
			service: route.service,
			transport: "websocket",
			slug: tedi.slug,
		});
	}
	const auth = await authenticateAcpUpgrade(request, env, tedi);
	if (!auth.ok) return auth.response;

	voiceUrl.searchParams.set("slug", tedi.slug);
	voiceUrl.searchParams.set("tedi", tedi.id);
	if (tedi.orgId) voiceUrl.searchParams.set("organization", tedi.orgId);

	const headersForVoice = new Headers(request.headers);
	headersForVoice.set("X-Tedi-Id", tedi.id);
	if (tedi.orgId) headersForVoice.set("X-Tedi-Org-Id", tedi.orgId);
	headersForVoice.set("X-Tedi-Slug", tedi.slug);
	headersForVoice.set("X-Tedi-Auth-Subject", auth.subject);
	headersForVoice.delete(ACTING_USER_HEADER);
	if (auth.actingUserId)
		headersForVoice.set(ACTING_USER_HEADER, auth.actingUserId);
	if (auth.tediId) headersForVoice.set("X-Tedi-Auth-TediId", auth.tediId);
	if (auth.orgId) headersForVoice.set("X-Tedi-Auth-OrgId", auth.orgId);

	const voiceRequest = new Request(voiceUrl.toString(), {
		method: request.method,
		headers: headersForVoice,
		body: request.body,
	});

	const stub = durableObjectStubByName<
		DurableObjectId,
		{ fetch(req: Request): Promise<Response> }
	>(env[route.binding], env, route.name);
	const doResponse = await stub.fetch(voiceRequest);

	// Echo the auth-bearing subprotocol on the 101, exactly like /acp — a
	// browser `new WebSocket(url, ["bearer-<token>"])` closes the socket
	// unless the server echoes one offered protocol verbatim.
	const acceptedProtocol = pickEchoableSubprotocol(
		request.headers.get("Sec-WebSocket-Protocol"),
	);
	if (
		acceptedProtocol &&
		doResponse.status === 101 &&
		doResponse.webSocket &&
		!doResponse.headers.get("Sec-WebSocket-Protocol")
	) {
		const echoedHeaders = new Headers(doResponse.headers);
		echoedHeaders.set("Sec-WebSocket-Protocol", acceptedProtocol);
		return new Response(doResponse.body, {
			status: doResponse.status,
			statusText: doResponse.statusText,
			headers: echoedHeaders,
			webSocket: doResponse.webSocket,
		});
	}
	return doResponse;
}

function transcriptionTooLarge(corsHeaders: Headers): Response {
	return Response.json(
		{ error: "Audio recording is too large" },
		{ status: 413, headers: corsHeaders },
	);
}

export async function handleVoiceTranscription(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<Response> {
	const origin = request.headers.get("Origin") ?? "";
	const corsHeaders = new Headers({
		"Access-Control-Allow-Headers": "Authorization, Content-Type",
		"Access-Control-Allow-Methods": "POST, OPTIONS",
		// Echoed raw, then enforced below against auth.allowedOrigin (403):
		// a per-tedi single origin, not the worker-kit allowlist.
		"Access-Control-Allow-Origin": origin,
		Vary: "Origin",
	});
	if (request.method === "OPTIONS")
		return new Response(null, { status: 204, headers: corsHeaders });
	if (request.method !== "POST")
		return new Response("Method Not Allowed", {
			status: 405,
			headers: corsHeaders,
		});
	const auth = await authenticateAcpUpgrade(request, env, tedi);
	if (!auth.ok) return auth.response;
	if (auth.allowedOrigin && origin !== auth.allowedOrigin)
		return new Response("Forbidden", { status: 403, headers: corsHeaders });
	if (Number(request.headers.get("Content-Length")) > MAX_TRANSCRIPTION_BYTES)
		return transcriptionTooLarge(corsHeaders);
	let file: File | string | null = null;
	let language: string | undefined;
	try {
		const form = await request.formData();
		file = form.get("file");
		const requestedLanguage = form.get("language");
		if (typeof requestedLanguage === "string") language = requestedLanguage;
	} catch {
		// handled by the validation below
	}
	if (!(file instanceof File) || file.size === 0)
		return Response.json(
			{ error: "Audio file is required" },
			{ status: 400, headers: corsHeaders },
		);
	if (file.size > MAX_TRANSCRIPTION_BYTES)
		return transcriptionTooLarge(corsHeaders);
	try {
		const result = await transcribeAudioAttachment(
			env as unknown as Parameters<typeof transcribeAudioAttachment>[0],
			{
				type: "audio",
				content: encodeBase64Audio(new Uint8Array(await file.arrayBuffer())),
				fileName: file.name || "dictation.webm",
				mimeType: file.type || "audio/webm",
			},
			{
				billing: runtimeVoiceBilling(env, {
					organizationId: tedi.orgId ?? "",
					tediId: tedi.id,
					userId: auth.actingUserId,
				}),
				gatewayMetadata: {
					channel: "composer-dictation",
					tediId: tedi.id,
					organizationId: tedi.orgId ?? undefined,
				},
				language,
			},
		);
		return Response.json(result, { headers: corsHeaders });
	} catch (error) {
		if (error instanceof VoiceBillingRefusal)
			return Response.json(
				{ error: error.message, code: error.code },
				{ status: 403, headers: corsHeaders },
			);
		console.error("[tedi.voice.transcription] failed", {
			tediId: tedi.id,
			exception: exceptionTopology(error),
		});
		return Response.json(
			{
				error:
					error instanceof Error &&
					/^(EU_PROVIDER_|RESIDENCY_POLICY_)/.test(error.message)
						? error.message
						: "Transcription failed",
			},
			{ status: 502, headers: corsHeaders },
		);
	}
}
