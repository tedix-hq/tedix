/**
 * voice-tts — Worker-side text-to-speech for ASSISTANT SPOKEN REPLIES.
 *
 * Used by the API voice router and Agent-runtime speech endpoint. Callers
 * own playback and caching; this helper synthesizes one response per call.
 *
 * The organization's Providers admission picks each route (`./billing`),
 * as in stt.ts:
 *   - its own Azure OpenAI key: the same deployment name on its own resource;
 *   - its own Workers AI key: `@cf/deepgram/aura-1` on its own account;
 *   - Tedix's Azure `gpt-4o-mini-tts` through the authenticated Tedix AI
 *     Gateway (Gateway BYOK supplies Tedix's key; no direct-Azure fallback),
 *     then Workers AI Aura via the `AI` binding — the SAME TTS the live-call
 *     pipeline uses.
 * A failed attempt moves to the next route only when admission admits it.
 */

import {
	type AiGatewayTransport,
	resolveAiGatewayTransport,
} from "@tedix/workers-ai/gateway-transport";
import {
	azureVoiceDeploymentScope,
	runAdmittedVoiceCall,
	VOICE_GATEWAY_CUSTOM_COST,
	type VoiceBilling,
	type VoiceRoute,
	type VoiceRouteCandidate,
	workersAiVoiceDeploymentScope,
} from "./billing";
import { WORKERS_AI_TTS_MODEL } from "./provider-models";

/** Max characters synthesized per call — TTS providers cap input; keep spoken
 * replies short and bounded. Longer assistant text is truncated at a sentence-ish
 * boundary by the caller, or hard-capped here as a backstop. */
export const MAX_TTS_CHARS = 4000;

/** Abort the Azure TTS request after this long so a slow/unreachable endpoint
 * falls back to Workers AI Aura instead of hanging the request. */
const AZURE_TTS_TIMEOUT_MS = 20_000;

const DEFAULT_AZURE_TTS_DEPLOYMENT = "gpt-4o-mini-tts";
const DEFAULT_AZURE_TTS_VOICE = "nova";
const DEFAULT_AZURE_TTS_API_VERSION = "2025-01-01-preview";
const DEFAULT_AURA_SPEAKER = "asteria";

/** Minimal env surface the helper needs. All Azure + gateway fields optional so
 * TTS degrades to Workers AI (or fails soft) when they are absent. */
export interface VoiceTtsEnv {
	/**
	 * Workers AI binding. Serves the Workers AI TTS fallback AND, for every
	 * provider listed in `AI_GATEWAY_BINDING_PROVIDERS`, the AI Gateway transport
	 * itself — see `@tedix/workers-ai/gateway-transport`.
	 */
	AI: Ai;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_TTS_DEPLOYMENT?: string;
	AZURE_OPENAI_TTS_VOICE?: string;
	AZURE_OPENAI_TTS_API_VERSION?: string;
	AI_GATEWAY_ACCOUNT_ID?: string;
	AI_GATEWAY_LLM_ID?: string;
	CF_AI_GATEWAY_TOKEN?: string;
	/**
	 * Comma-separated allowlist of AI Gateway provider segments served by an
	 * in-account gateway, which therefore ride the Workers AI binding instead of
	 * public HTTPS. Listing `azure-openai` routes Azure TTS over the binding.
	 */
	AI_GATEWAY_BINDING_PROVIDERS?: string;
}

export type TtsProvider = "azure" | "workers-ai";

export interface SpeechResult {
	audio: Uint8Array;
	/** Best-effort container hint; the browser sniffs the real format on play. */
	mimeType: string;
	provider: TtsProvider;
}

export interface SynthesizeOptions {
	text: string;
	/** Override the speaker/voice; defaults to the platform voice per provider. */
	voice?: string;
	/** Flat primitive Gateway metadata; up to three entries reach the Gateway. */
	gatewayMetadata?: Record<string, string | number | boolean | undefined>;
	/** Providers admission for each attempt; see `./billing`. */
	billing?: VoiceBilling;
}

export class TtsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TtsError";
	}
}

/** True when authenticated AI Gateway BYOK can serve Azure TTS. */
export function azureTtsTransport(env: VoiceTtsEnv): AiGatewayTransport | null {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	if (!env.AZURE_OPENAI_RESOURCE?.trim() || !gatewayId) return null;
	return resolveAiGatewayTransport(env, gatewayId, "azure-openai");
}

export function hasAzureTts(env: VoiceTtsEnv): boolean {
	return azureTtsTransport(env) !== null;
}

/** True when AI Gateway is fully configured (both vars set). */
export function hasAiGateway(env: VoiceTtsEnv): boolean {
	return Boolean(env.AI_GATEWAY_ACCOUNT_ID && env.AI_GATEWAY_LLM_ID);
}

/** Trim + hard-cap the input so providers don't reject an over-length body. */
export function clampTtsText(text: string): string {
	const flat = text.trim();
	if (flat.length <= MAX_TTS_CHARS) return flat;
	return `${flat.slice(0, MAX_TTS_CHARS - 1).trimEnd()}…`;
}

function azureSpeechUrl(
	env: VoiceTtsEnv,
	route: VoiceRoute,
	transport: AiGatewayTransport | null,
): string {
	const apiVersion =
		env.AZURE_OPENAI_TTS_API_VERSION ?? DEFAULT_AZURE_TTS_API_VERSION;
	const query = `?api-version=${encodeURIComponent(apiVersion)}`;
	const deployment = encodeURIComponent(route.model);
	if (route.tenant)
		return `https://${route.tenant.resource}.openai.azure.com/openai/deployments/${deployment}/audio/speech${query}`;
	const resource = env.AZURE_OPENAI_RESOURCE as string;
	return `${transport!.providerRoot}/${resource}/${deployment}/audio/speech${query}`;
}

/** Characters billed for one synthesis: Unicode code points of the input. */
export function ttsCharacterCount(text: string): number {
	return Array.from(text).length;
}

type GatewayMetadata = Record<string, string | number | boolean>;

/**
 * Cloudflare allows five flat metadata entries: `channel`, the package-owned
 * `usage` envelope (read by gateway cost ingestion), and up to three caller
 * entries (orgId, tediId, ...).
 */
function gatewayMetadata(
	metadata: SynthesizeOptions["gatewayMetadata"],
	characters: number,
): GatewayMetadata {
	return Object.fromEntries([
		["channel", "voice-tts"],
		...Object.entries(metadata ?? {})
			.filter(
				(entry): entry is [string, string | number | boolean] =>
					entry[0] !== "channel" &&
					entry[0] !== "usage" &&
					entry[1] !== undefined &&
					(typeof entry[1] === "string" ||
						typeof entry[1] === "number" ||
						typeof entry[1] === "boolean"),
			)
			.slice(0, 3),
		[
			"usage",
			JSON.stringify({ k: "voice_tts", u: "characters", q: characters }),
		],
	]);
}

const WORKERS_AI_KEY_ORIGIN = "https://api.cloudflare.com";

async function synthesizeAzure(
	env: VoiceTtsEnv,
	route: VoiceRoute,
	text: string,
	voice: string | undefined,
	metadata: GatewayMetadata,
): Promise<Uint8Array> {
	const transport = route.tenant ? null : azureTtsTransport(env);
	if (!route.tenant && !transport) {
		throw new TtsError("Azure TTS requires authenticated AI Gateway BYOK");
	}
	const url = azureSpeechUrl(env, route, transport);
	const headers: Record<string, string> = route.tenant
		? // The organization's own key pays; the call goes to its resource.
			{ "api-key": route.tenant.apiKey, "Content-Type": "application/json" }
		: {
				// On the binding transport this is the pre-authenticated sentinel.
				"cf-aig-authorization": `Bearer ${transport!.authorization}`,
				"cf-aig-metadata": JSON.stringify(metadata),
				// Missing stored BYOK credentials must fail rather than change the payer.
				"cf-aig-no-wholesale": "true",
				"cf-aig-custom-cost": VOICE_GATEWAY_CUSTOM_COST,
				"Content-Type": "application/json",
			};
	const send = transport ? transport.fetch.bind(transport) : fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), AZURE_TTS_TIMEOUT_MS);
	let res: Response;
	try {
		res = await send(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: route.model,
				input: text,
				voice: voice ?? env.AZURE_OPENAI_TTS_VOICE ?? DEFAULT_AZURE_TTS_VOICE,
				response_format: "mp3",
			}),
			signal: controller.signal,
		});
	} catch (err) {
		if (controller.signal.aborted) {
			throw new TtsError(`Azure TTS timed out after ${AZURE_TTS_TIMEOUT_MS}ms`);
		}
		throw new TtsError(
			`Azure TTS request failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	} finally {
		clearTimeout(timer);
	}
	if (!res.ok) {
		const detail = await res.text().catch(() => "");
		throw new TtsError(
			`Azure TTS failed (${res.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`,
		);
	}
	const buf = await res.arrayBuffer();
	if (buf.byteLength === 0) throw new TtsError("Azure TTS returned no audio");
	return new Uint8Array(buf);
}

/** Coerce the various shapes Workers AI audio models return into bytes. */
async function coerceAudioBytes(out: unknown): Promise<Uint8Array> {
	if (out instanceof Uint8Array) return out;
	if (out instanceof ArrayBuffer) return new Uint8Array(out);
	if (out instanceof ReadableStream) {
		return new Uint8Array(await new Response(out).arrayBuffer());
	}
	if (out instanceof Response) {
		return new Uint8Array(await out.arrayBuffer());
	}
	if (out && typeof out === "object" && "audio" in out) {
		return coerceAudioBytes((out as { audio: unknown }).audio);
	}
	throw new TtsError("Workers AI TTS returned no recognizable audio");
}

async function runWorkersAiAura(
	env: VoiceTtsEnv,
	route: VoiceRoute,
	input: { text: string; speaker: string },
	metadata: GatewayMetadata,
): Promise<unknown> {
	if (route.tenant) {
		// The organization's own Cloudflare account and token run the model.
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), AZURE_TTS_TIMEOUT_MS);
		try {
			const res = await fetch(
				`${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${encodeURIComponent(route.tenant.resource)}/ai/run/${route.model}`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${route.tenant.apiKey}`,
						"content-type": "application/json",
					},
					body: JSON.stringify(input),
					signal: controller.signal,
				},
			);
			if (!res.ok) throw new TtsError(`Workers AI Aura failed (${res.status})`);
			return res;
		} catch (err) {
			if (err instanceof TtsError) throw err;
			throw new TtsError(
				`Workers AI Aura request failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			clearTimeout(timer);
		}
	}
	const options = hasAiGateway(env)
		? {
				gateway: {
					id: env.AI_GATEWAY_LLM_ID as string,
					metadata,
				},
			}
		: undefined;
	// Loosen the binding type for this call: workers-types pins the aura `speaker`
	// to a closed voice union, but `voice` is an arbitrary caller override (and a
	// future provider may accept others), so route through a generic runner.
	const ai = env.AI as unknown as {
		run(
			model: string,
			input: Record<string, unknown>,
			options?: Record<string, unknown>,
		): Promise<unknown>;
	};
	return ai.run(route.model, input, options);
}

async function synthesizeWorkersAi(
	env: VoiceTtsEnv,
	route: VoiceRoute,
	text: string,
	voice: string | undefined,
	metadata: GatewayMetadata,
): Promise<Uint8Array> {
	const out = await runWorkersAiAura(
		env,
		route,
		{ text, speaker: voice ?? DEFAULT_AURA_SPEAKER },
		metadata,
	);
	const bytes = await coerceAudioBytes(out);
	if (bytes.byteLength === 0) {
		throw new TtsError("Workers AI Aura returned no audio");
	}
	return bytes;
}

/** The vendors and models this Worker can synthesize on, first choice first. */
export function ttsRouteCandidates(env: VoiceTtsEnv): VoiceRouteCandidate[] {
	const deployment =
		env.AZURE_OPENAI_TTS_DEPLOYMENT ?? DEFAULT_AZURE_TTS_DEPLOYMENT;
	return [
		{
			provider: "azure-openai",
			model: deployment,
			deploymentScope: hasAzureTts(env)
				? azureVoiceDeploymentScope(
						env,
						env.AZURE_OPENAI_RESOURCE as string,
						deployment,
					)
				: null,
		},
		{
			provider: "workers-ai",
			model: WORKERS_AI_TTS_MODEL,
			deploymentScope: workersAiVoiceDeploymentScope(env),
		},
	];
}

/**
 * Synthesize ONE spoken rendition of `text` on the routes the organization's
 * Providers admit (see the module comment). A failed attempt moves to the
 * next route only when admission admits the move; an admission refusal
 * throws before any provider request. Throws {@link TtsError} when every
 * admitted route fails — the caller fails soft.
 */
export async function synthesizeSpeech(
	env: VoiceTtsEnv,
	opts: SynthesizeOptions,
): Promise<SpeechResult> {
	const text = clampTtsText(opts.text);
	if (!text) throw new TtsError("text is required");
	const characters = ttsCharacterCount(text);
	const metadata = gatewayMetadata(opts.gatewayMetadata, characters);
	const { value, route } = await runAdmittedVoiceCall(
		opts.billing,
		{
			usageKind: "voice_tts",
			unit: "characters",
			estimatedQuantity: characters,
			candidates: ttsRouteCandidates(env),
		},
		"voice-tts",
		async (admitted) => ({
			value:
				admitted.provider === "azure-openai"
					? await synthesizeAzure(env, admitted, text, opts.voice, metadata)
					: await synthesizeWorkersAi(
							env,
							admitted,
							text,
							opts.voice,
							metadata,
						),
			usage: { quantity: characters, measured: true },
		}),
	);
	return {
		audio: value,
		mimeType: "audio/mpeg",
		provider: route.provider === "azure-openai" ? "azure" : "workers-ai",
	};
}
