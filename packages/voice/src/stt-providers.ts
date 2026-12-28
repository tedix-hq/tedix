import {
	type AiGatewayTransport,
	resolveAiGatewayTransport,
} from "@tedix/workers-ai/gateway-transport";
import { VOICE_GATEWAY_CUSTOM_COST, type VoiceRoute } from "./billing";
import { type AudioAttachment, SttError } from "./stt-media";

/** Minimal env surface the helper needs. All Azure + gateway fields optional so
 * STT degrades to Workers AI (or fails soft) when they are absent. */
export interface VoiceSttEnv {
	/**
	 * Workers AI binding. Serves the `@cf/openai/whisper` fallback AND, for every
	 * provider listed in `AI_GATEWAY_BINDING_PROVIDERS`, the AI Gateway transport
	 * itself — see `@tedix/workers-ai/gateway-transport`.
	 */
	AI: Ai;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_STT_DEPLOYMENT?: string;
	AZURE_OPENAI_STT_API_VERSION?: string;
	AI_GATEWAY_ACCOUNT_ID?: string;
	AI_GATEWAY_LLM_ID?: string;
	/** Authenticated-gateway token -- cf-aig-authorization: Bearer <token>. */
	CF_AI_GATEWAY_TOKEN?: string;
	/**
	 * Comma-separated allowlist of AI Gateway provider segments served by an
	 * in-account gateway, which therefore ride the Workers AI binding instead of
	 * public HTTPS. Listing `azure-openai` routes Azure STT over the binding.
	 */
	AI_GATEWAY_BINDING_PROVIDERS?: string;
}

export type VoiceGatewayMetadata = Record<
	string,
	string | number | boolean | undefined
>;

/**
 * Gateway usage envelope read by gateway cost ingestion. One transcription is
 * one unit here; credits are charged from measured seconds at settlement.
 */
const STT_USAGE_ENVELOPE = JSON.stringify({ k: "voice_stt", u: "units", q: 1 });

/**
 * Cloudflare allows five flat metadata entries: `channel`, the package-owned
 * `usage` envelope, and up to three caller entries (orgId, tediId, ...).
 */
function gatewayMetadata(
	channel: "voice-stt",
	metadata?: VoiceGatewayMetadata,
): Record<string, string | number | boolean> {
	return Object.fromEntries([
		["channel", channel],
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
		["usage", STT_USAGE_ENVELOPE],
	]);
}

/** Audio seconds a provider reported, rounded up, or null when absent. */
function reportedSeconds(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.ceil(value)
		: null;
}

interface ProviderTranscript {
	text: string;
	seconds: number | null;
}

const DEFAULT_AZURE_STT_API_VERSION = "2025-01-01-preview";

/** Bound HTTP requests so a slow endpoint doesn't hang the chat turn. */
const STT_HTTP_TIMEOUT_MS = 20_000;

const WORKERS_AI_KEY_ORIGIN = "https://api.cloudflare.com";

/** Resolve the authenticated AI Gateway transport for Azure STT, if available. */
export function azureSttTransport(env: VoiceSttEnv): AiGatewayTransport | null {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	if (!env.AZURE_OPENAI_RESOURCE?.trim() || !gatewayId) return null;
	return resolveAiGatewayTransport(env, gatewayId, "azure-openai");
}

export function hasAzureStt(env: VoiceSttEnv): boolean {
	return azureSttTransport(env) !== null;
}

/** True when the shared LLM Gateway is available for Workers AI telemetry. */
export function hasAiGateway(env: VoiceSttEnv): boolean {
	return Boolean(env.AI_GATEWAY_ACCOUNT_ID && env.AI_GATEWAY_LLM_ID);
}

/**
 * Build the Azure transcription URL: Tedix's resource through the
 * authenticated AI Gateway, or the organization's own resource directly.
 */
function azureTranscriptionUrl(
	env: VoiceSttEnv,
	route: VoiceRoute,
	transport: AiGatewayTransport | null,
): string {
	const apiVersion =
		env.AZURE_OPENAI_STT_API_VERSION ?? DEFAULT_AZURE_STT_API_VERSION;
	const query = `?api-version=${encodeURIComponent(apiVersion)}`;
	const deployment = encodeURIComponent(route.model);
	if (route.tenant)
		return `https://${route.tenant.resource}.openai.azure.com/openai/deployments/${deployment}/audio/transcriptions${query}`;
	const resource = env.AZURE_OPENAI_RESOURCE as string;
	return `${transport!.providerRoot}/${resource}/${deployment}/audio/transcriptions${query}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const out = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(out).set(bytes);
	return out;
}

export async function transcribeAzure(
	env: VoiceSttEnv,
	route: VoiceRoute,
	bytes: Uint8Array,
	attachment: AudioAttachment,
	metadata?: VoiceGatewayMetadata,
	language?: string,
	names: readonly string[] = [],
): Promise<ProviderTranscript> {
	const transport = route.tenant ? null : azureSttTransport(env);
	if (!route.tenant && !transport) {
		throw new SttError("Azure STT requires authenticated AI Gateway BYOK");
	}
	const url = azureTranscriptionUrl(env, route, transport);
	const form = new FormData();
	const fileName = attachment.fileName || "audio.wav";
	form.append(
		"file",
		new Blob([toArrayBuffer(bytes)], {
			type: attachment.mimeType || "audio/wav",
		}),
		fileName,
	);
	const languageHint = /^[a-z]{2,3}$/i.test(language ?? "") ? language : null;
	if (languageHint) form.append("language", languageHint);
	form.append("model", route.model);
	for (const name of names) form.append("keywords[]", name);
	const headers: Record<string, string> = route.tenant
		? // The organization's own key pays; the call goes to its resource.
			{ "api-key": route.tenant.apiKey }
		: {
				// On the binding transport this is the pre-authenticated sentinel.
				"cf-aig-authorization": `Bearer ${transport!.authorization}`,
				"cf-aig-metadata": JSON.stringify(
					gatewayMetadata("voice-stt", metadata),
				),
				// Missing stored BYOK credentials must fail rather than change the payer.
				"cf-aig-no-wholesale": "true",
				"cf-aig-custom-cost": VOICE_GATEWAY_CUSTOM_COST,
			};
	const send = transport ? transport.fetch.bind(transport) : fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), STT_HTTP_TIMEOUT_MS);
	let res: Response;
	try {
		res = await send(url, {
			method: "POST",
			headers,
			body: form,
			signal: controller.signal,
		});
	} catch (err) {
		if (controller.signal.aborted) {
			throw new SttError(`Azure STT timed out after ${STT_HTTP_TIMEOUT_MS}ms`);
		}
		throw new SttError(
			`Azure STT request failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	} finally {
		clearTimeout(timer);
	}
	if (!res.ok) {
		const detail = await res.text().catch(() => "");
		if (names.length && (res.status === 400 || res.status === 422)) {
			// A refused list must not cost the person their dictation.
			console.warn("[voice-stt] retrying without the list of names", {
				status: res.status,
			});
			return transcribeAzure(env, route, bytes, attachment, metadata, language);
		}
		throw new SttError(
			`Azure STT failed (${res.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`,
		);
	}
	const json = (await res.json()) as {
		text?: unknown;
		duration?: unknown;
		usage?: { type?: unknown; seconds?: unknown };
	};
	if (typeof json.text !== "string") {
		throw new SttError("Azure STT returned no transcript text");
	}
	return {
		text: json.text,
		seconds:
			(json.usage?.type === "duration"
				? reportedSeconds(json.usage.seconds)
				: null) ?? reportedSeconds(json.duration),
	};
}

/** Whisper's output on the binding, or `result` of its REST response. */
async function runWorkersAiWhisper(
	env: VoiceSttEnv,
	route: VoiceRoute,
	bytes: Uint8Array,
	metadata?: VoiceGatewayMetadata,
): Promise<{ text?: unknown; words?: Array<{ end?: unknown }> }> {
	if (route.tenant) {
		// The organization's own Cloudflare account and token run the model.
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), STT_HTTP_TIMEOUT_MS);
		let res: Response;
		try {
			res = await fetch(
				`${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${encodeURIComponent(route.tenant.resource)}/ai/run/${route.model}`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${route.tenant.apiKey}`,
						"content-type": "application/octet-stream",
					},
					body: toArrayBuffer(bytes),
					signal: controller.signal,
				},
			);
		} catch (err) {
			throw new SttError(
				`Workers AI whisper request failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			clearTimeout(timer);
		}
		if (!res.ok)
			throw new SttError(`Workers AI whisper failed (${res.status})`);
		const json = (await res.json().catch(() => null)) as {
			result?: { text?: unknown; words?: Array<{ end?: unknown }> };
		} | null;
		return json?.result ?? {};
	}
	// `@cf/openai/whisper` wants an int array of the raw audio bytes.
	const audio: number[] = Array.from(bytes);
	// AI Gateway for Workers AI rides the binding's `gateway` option.
	const options = hasAiGateway(env)
		? {
				gateway: {
					id: env.AI_GATEWAY_LLM_ID as string,
					metadata: gatewayMetadata("voice-stt", metadata),
				},
			}
		: undefined;
	const ai = env.AI as unknown as {
		run(
			model: string,
			input: Record<string, unknown>,
			options?: Record<string, unknown>,
		): Promise<unknown>;
	};
	return (await ai.run(route.model, { audio }, options)) as {
		text?: unknown;
		words?: Array<{ end?: unknown }>;
	};
}

export async function transcribeWorkersAi(
	env: VoiceSttEnv,
	route: VoiceRoute,
	bytes: Uint8Array,
	metadata?: VoiceGatewayMetadata,
): Promise<ProviderTranscript> {
	const out = await runWorkersAiWhisper(env, route, bytes, metadata);
	if (typeof out.text !== "string") {
		throw new SttError("Workers AI whisper returned no transcript text");
	}
	// Whisper reports word timings, not the clip length: the last word's end
	// is the closest measured length it returns.
	const lastWordEnd = Array.isArray(out.words)
		? Math.max(
				0,
				...out.words.map((word) =>
					typeof word?.end === "number" && Number.isFinite(word.end)
						? word.end
						: 0,
				),
			)
		: 0;
	return { text: out.text, seconds: reportedSeconds(lastWordEnd) };
}
