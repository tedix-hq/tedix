/**
 * voice-billing — the admission seam for paid voice calls.
 *
 * Speech-to-text and text-to-speech are priced by their own unit, not tokens:
 * audio seconds for transcription, input characters for speech, session
 * seconds for a live session. Before each provider attempt the caller's
 * {@link VoiceBilling} admits one route from the
 * organization's Providers: the organization's own Azure OpenAI or Workers AI
 * key, or Tedix's own account billed to Tedix credits. Admission checks data
 * residency on that final route, the key's monthly spend limit or the credit
 * caps, and says who pays. After the attempt the route's hold settles the
 * measured units or is released. A route that fails moves to the next one only
 * when admission admits that move, and admission records it.
 *
 * This package only describes the call and runs the admitted route. The API
 * owns Providers, pricing and the credit pool
 * (`apps/api/src/services/voice-billing.ts`).
 */

import { aiGatewayCustomCost } from "@tedix/workers-ai/gateway-transport";

/**
 * `cf-aig-custom-cost` for Azure voice requests. Tedix prices voice per audio
 * second or character, which AI Gateway's per-token custom cost cannot
 * express. Zero token rates keep the Gateway from attaching a public token
 * price to an audio request; the credit charge comes from the governed
 * per-unit rate at settlement.
 */
export const VOICE_GATEWAY_CUSTOM_COST = aiGatewayCustomCost({
	inputMicrousdPerMillion: 0,
	outputMicrousdPerMillion: 0,
	cacheReadMicrousdPerMillion: 0,
	cacheWriteMicrousdPerMillion: 0,
});

/** `voice_live` is a live voice and screen session, metered in session seconds. */
export type VoiceUsageKind = "voice_stt" | "voice_tts" | "voice_live";
export type VoiceUsageUnit = "seconds" | "characters";
export type VoiceProvider = "azure-openai" | "workers-ai";
export type VoicePayer = "tedix" | "tenant";

/** One vendor and model the speech helper can run, first choice first. */
export interface VoiceRouteCandidate {
	provider: VoiceProvider;
	/** Azure deployment, or the Workers AI model id. */
	model: string;
	/**
	 * Governed-rate scope of Tedix's own route for this model in this Worker,
	 * built like `providerDeploymentScope` in
	 * `@tedix/api-contract/schemas/provider-execution`. Null when this Worker
	 * has no Tedix route for it, so only an organization's own key can run it.
	 */
	deploymentScope: string | null;
}

export interface VoiceRouteRequest {
	/** One id per speech call; every provider move of the call is recorded under it. */
	callId: string;
	usageKind: VoiceUsageKind;
	unit: VoiceUsageUnit;
	/** Upper bound of the units one attempt can consume. */
	estimatedQuantity: number;
	candidates: VoiceRouteCandidate[];
	/** False when the caller can run only Tedix's own routes (live-call streaming). */
	ownKeys?: boolean;
	/** The admitted route that failed, to ask for the next one. */
	after?: { providerId: string; reason: string };
}

/** The route admission chose for one attempt. */
export interface VoiceRoute {
	/** Settings > Providers id that pays, or `tedix/<provider>` for Tedix's account. */
	providerId: string;
	provider: VoiceProvider;
	model: string;
	payer: VoicePayer;
	/**
	 * Own-key routes only: the Azure resource or Cloudflare account and its
	 * key. Service-only transport material; never log or record it.
	 */
	tenant?: { resource: string; apiKey: string };
}

export interface VoiceUsageMeasurement {
	quantity: number;
	/** False when the provider reported no duration and the estimate is charged. */
	measured: boolean;
}

export interface VoiceBillingHold {
	settle(usage: VoiceUsageMeasurement): Promise<void>;
	release(reason: string): Promise<void>;
}

export interface AdmittedVoiceRoute extends VoiceRoute {
	hold?: VoiceBillingHold;
}

export interface VoiceBilling {
	/**
	 * Admit the first route, or with `after` the next one. Throws
	 * {@link VoiceBillingRefusal} when no first route is admitted; returns null
	 * when no move after a failed route is admitted.
	 */
	admit(request: VoiceRouteRequest): Promise<AdmittedVoiceRoute | null>;
}

/** What the API needs to settle or release a runtime attempt. */
export interface RuntimeVoiceReceipt {
	callId: string;
	/** The credit hold of a Tedix-paid attempt; null when none was taken. */
	reservationId: string | null;
	providerId: string;
	provider: VoiceProvider;
	model: string;
	payer: VoicePayer;
	/** The Tedix rate scope of a Tedix-paid attempt; null on an own key. */
	deploymentScope: string | null;
	/**
	 * The Azure resource or Cloudflare account of the own key that was
	 * admitted, so settlement records the payer even if the key has since
	 * been removed; null on Tedix's routes.
	 */
	providerResource: string | null;
}

export interface RuntimeVoiceAdmission {
	organizationId: string;
	tediId: string;
	userId?: string;
	request: VoiceRouteRequest;
}

export type RuntimeVoiceAdmissionResult =
	| { route: VoiceRoute; receipt: RuntimeVoiceReceipt }
	| { route: null }
	| { refusal: Pick<VoiceBillingRefusal, "code" | "message"> };

export type RuntimeVoiceCompletion = {
	organizationId: string;
	tediId?: string;
	receipt: RuntimeVoiceReceipt;
} & ({ usage: VoiceUsageMeasurement } | { reason: string });

/** Admission refused the call: no route may run it, so nothing is sent. */
export class VoiceBillingRefusal extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "VoiceBillingRefusal";
	}
}

/** Gateway env needed to name a voice attempt's rate scope. */
export interface VoiceRateScopeEnv {
	AI_GATEWAY_ACCOUNT_ID?: string;
	AI_GATEWAY_LLM_ID?: string;
}

export function azureVoiceDeploymentScope(
	env: VoiceRateScopeEnv,
	resource: string,
	deployment: string,
): string {
	return JSON.stringify([
		"azure-openai",
		env.AI_GATEWAY_ACCOUNT_ID?.trim() ?? null,
		env.AI_GATEWAY_LLM_ID?.trim() ?? null,
		`https://${resource.trim().toLowerCase()}.openai.azure.com`,
		deployment,
	]);
}

export function workersAiVoiceDeploymentScope(env: VoiceRateScopeEnv): string {
	return JSON.stringify([
		"workers-ai",
		env.AI_GATEWAY_ACCOUNT_ID?.trim() ?? null,
	]);
}

/**
 * Lowest bitrate assumed when bounding a recording's length from its size.
 * Browser voice recordings (Opus in WebM/Ogg, AAC in MP4) run well above this,
 * so the bound is safe for the hold; settlement charges the measured length.
 */
const MIN_AUDIO_BITS_PER_SECOND = 12_000;

/** Upper bound of a recording's length in whole seconds, from its byte size. */
export function estimateAudioSeconds(byteLength: number): number {
	return Math.max(1, Math.ceil((byteLength * 8) / MIN_AUDIO_BITS_PER_SECOND));
}

/**
 * Settle a successful attempt, logging instead of failing the caller: the
 * user already has the transcript or audio, and an unsettled hold expires.
 */
export async function settleVoiceHold(
	hold: VoiceBillingHold | undefined,
	usage: VoiceUsageMeasurement,
	channel: string,
): Promise<void> {
	if (!hold) return;
	try {
		await hold.settle(usage);
	} catch (error) {
		console.error(
			`[${channel}] voice credit settlement failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Release a failed attempt's hold; a failed release only delays the expiry. */
export async function releaseVoiceHold(
	hold: VoiceBillingHold | undefined,
	reason: string,
	channel: string,
): Promise<void> {
	if (!hold) return;
	try {
		await hold.release(reason);
	} catch (error) {
		console.error(
			`[${channel}] voice credit release failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** More moves than any organization's Providers list can admit for one call. */
const MAX_VOICE_ROUTES = 16;

/**
 * Run one speech call on admitted routes. Each attempt runs on the route
 * admission gives; a failed attempt releases its hold and asks admission for
 * the next route, which it may refuse. Without `billing` (a deployment with
 * no Providers admission) Tedix's own routes run in order, unbilled.
 */
export async function runAdmittedVoiceCall<T>(
	billing: VoiceBilling | undefined,
	request: Omit<VoiceRouteRequest, "callId" | "after">,
	channel: string,
	call: (
		route: VoiceRoute,
	) => Promise<{ value: T; usage: VoiceUsageMeasurement }>,
): Promise<{ value: T; route: VoiceRoute }> {
	const callId = crypto.randomUUID();
	const local: AdmittedVoiceRoute[] = request.candidates
		.filter((candidate) => candidate.deploymentScope !== null)
		.map((candidate) => ({
			providerId: `tedix/${candidate.provider}`,
			provider: candidate.provider,
			model: candidate.model,
			payer: "tedix",
		}));
	let after: VoiceRouteRequest["after"];
	let failure: unknown = new Error(`[${channel}] no speech route is available`);
	for (let attempt = 0; attempt < MAX_VOICE_ROUTES; attempt++) {
		const route = billing
			? await billing.admit({ ...request, callId, after })
			: (local[attempt] ?? null);
		if (!route) break;
		const { hold, ...admitted } = route;
		let outcome: { value: T; usage: VoiceUsageMeasurement };
		try {
			outcome = await call(admitted);
		} catch (error) {
			await releaseVoiceHold(hold, "provider_failed", channel);
			console.warn(
				`[${channel}] ${route.providerId} ${route.provider}/${route.model} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			failure = error;
			after = { providerId: route.providerId, reason: "provider_failed" };
			continue;
		}
		await settleVoiceHold(hold, outcome.usage, channel);
		return { value: outcome.value, route: admitted };
	}
	throw failure;
}
