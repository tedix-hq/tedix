/**
 * Providers admission and credits for speech-to-text and text-to-speech.
 *
 * Each speech attempt runs on one route the organization's Providers admit:
 *
 * - its own Azure OpenAI or Workers AI key (Settings > Providers), tried in
 *   Providers order. The key pays: no credits move, the call counts against
 *   the key's monthly spend limit, and an answered call writes a tenant-paid
 *   ledger row (gateway id `provider-voice`) that shows in the key's usage.
 * - Tedix's own account, billed to Tedix credits: Azure, then Workers AI.
 *   Tedix routes are offered only while Tedix credits are on, and after an
 *   own key only when the organization allows fallback to Tedix included.
 *
 * Data residency is checked on the final route before anything is sent. No
 * EU provider catalog entry covers audio, so an organization that requires
 * EU processing gets no speech route. A route that cannot be admitted, or
 * that fails when called, moves the call to the next admitted route; each
 * move is written to the audit log as `provider.transition` with the
 * provider and payer before and after.
 *
 * Voice is priced by its own unit: audio seconds for transcription, input
 * characters for speech, session seconds for a live session. A live session
 * holds credits in parts and ends when the next part is refused. Its governed rate is a `provider_model_rate_versions`
 * row whose input price is USD micros per million units and whose output and
 * cache prices are zero, so the shared reserve and settle path prices units
 * exactly as it prices tokens. A Tedix route with no governed rate is not
 * admitted (`pricing_unavailable`); voice settles from the rate, never from
 * AI Gateway's reported cost. An own-key call is priced from the governed
 * rate of the same vendor model on any deployment, so its spend does not
 * depend on Tedix having a deployment of the model; a key with a monthly
 * spend limit is not admitted for a model that has no such rate.
 */

import type { VoiceBilling, VoiceUsageMeasurement } from "@tedix/voice/billing";
import { admitVoiceRoute } from "./voice-routes";
import type {
	VoiceBillingEnv,
	VoiceBillingSubject,
} from "./voice-credit-pricing";
import { finishVoiceUsage } from "./voice-usage";

/** Providers admission for speech calls the API runs itself. */
export function createVoiceBilling(
	input: VoiceBillingSubject & { env: VoiceBillingEnv; nowMs?: () => number },
): VoiceBilling {
	const clock = input.nowMs ?? Date.now;
	return {
		async admit(request) {
			const admitted = await admitVoiceRoute(
				input.env,
				input,
				request,
				clock(),
			);
			if (!admitted) return null;
			const finish = (
				outcome: { usage: VoiceUsageMeasurement } | { reason: string },
			) =>
				finishVoiceUsage(
					input.env,
					{
						organizationId: input.organizationId,
						tediId: input.tediId ?? undefined,
						receipt: admitted.receipt,
						...outcome,
					},
					clock(),
				);
			return {
				...admitted.route,
				hold: {
					settle: (usage) => finish({ usage }),
					release: (reason) => finish({ reason }),
				},
			};
		},
	};
}
