import { callRpc } from "@tedix/api-client/internal";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { type EmbeddedClaims, embeddedApi } from "./embedded-api";
import type { ResolvedTedi } from "./isolate-health";

/**
 * Per-isolate cache of the model roster an embedded session may route at.
 *
 * The roster is a projection of entitlement and tier policy, which move on
 * operator action rather than per turn, so a short TTL keeps the added read off
 * the turn path without letting a revoked model stay selectable for long. It is
 * a cache of an ALLOW-LIST: a stale entry can only keep a model selectable a
 * few seconds past its revocation, never admit one that was never allowed.
 */
const embeddedModelRosterCache = new Map<
	string,
	{ expiresAt: number; models: Map<string, { reasoning: boolean }> }
>();
const EMBEDDED_MODEL_ROSTER_TTL_MS = 60_000;

/**
 * Resolve a browser-supplied model choice against the roster for this tedi.
 * Drop disallowed model refs and keep reasoning effort only for a model that
 * supports it. If the roster is unavailable, let the turn use its default.
 */
export async function resolveEmbeddedModelChoice(
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	claims: EmbeddedClaims,
	requested: { modelRef?: string; reasoningEffort?: string },
): Promise<{ modelRef?: string; reasoningEffort?: string }> {
	if (!requested.modelRef) return {};
	if (!claims.hostUserId || !tedi.orgId) return {};
	try {
		const cached = embeddedModelRosterCache.get(tedi.id);
		let roster = cached && cached.expiresAt > Date.now() ? cached.models : null;
		if (!roster) {
			const projection = await callRpc<{
				models: Array<{ ref: string; reasoning: boolean; allowed: boolean }>;
			}>(
				"modelCatalog/list",
				{ tediId: tedi.id, includeDenied: false },
				embeddedApi(env, tedi, claims, "apps:read"),
			);
			roster = new Map(
				projection.models
					.filter((model) => model.allowed)
					.map((model) => [model.ref, { reasoning: model.reasoning }]),
			);
			embeddedModelRosterCache.set(tedi.id, {
				expiresAt: Date.now() + EMBEDDED_MODEL_ROSTER_TTL_MS,
				models: roster,
			});
		}
		const entry = roster.get(requested.modelRef);
		if (!entry) return {};
		return {
			modelRef: requested.modelRef,
			...(requested.reasoningEffort && entry.reasoning
				? { reasoningEffort: requested.reasoningEffort }
				: {}),
		};
	} catch (error) {
		console.warn(
			"[embedded-model-choice] roster unavailable; using surface default",
			{ exception: exceptionTopology(error) },
		);
		return {};
	}
}
