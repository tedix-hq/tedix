/**
 * Speech route planning and admission: order the organization's own keys and
 * Tedix's routes, admit the first that passes residency, spend and credits,
 * and audit each move to the next route.
 */

import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import type {
	RuntimeVoiceReceipt,
	VoiceRoute,
	VoiceRouteRequest,
} from "@tedix/voice/billing";
import {
	type ProviderTransition,
	recordProviderTransitions,
} from "./provider-transitions";
import {
	type VoiceBillingEnv,
	type VoiceBillingSubject,
	VoiceCreditRefusal,
} from "./voice-credit-pricing";
import {
	admitOwnKeyRoute,
	admitTedixRoute,
	type PlannedRoute,
} from "./voice-route-admission";

/**
 * The routes a speech call may run on, in the order they are tried: the
 * organization's own enabled keys for a speech vendor, in Providers order
 * (keys that list the model first, keys that hide it last), then Tedix's
 * routes when Tedix may pay.
 */
export function planVoiceRoutes(
	policy: OrganizationRunnerPolicy | null | undefined,
	request: Pick<VoiceRouteRequest, "candidates" | "ownKeys">,
): PlannedRoute[] {
	const providers = effectiveProviders(policy);
	const rank = (key: RunnerProvider, model: string) =>
		key.models[model]?.hidden ? 2 : Object.hasOwn(key.models, model) ? 0 : 1;
	type OwnKeyRoute = Extract<PlannedRoute, { payer: "tenant" }>;
	const tenant: OwnKeyRoute[] =
		request.ownKeys === false
			? []
			: orderedProviders(providers, policy?.sourceOrder)
					.flatMap(([providerId, key]): OwnKeyRoute[] => {
						if (!key.enabled || key.kind !== "api_key") return [];
						const candidate = request.candidates.find(
							(entry) => entry.provider === key.apiKey?.vendor,
						);
						return candidate
							? [
									{
										payer: "tenant",
										providerId,
										provider: candidate.provider,
										model: candidate.model,
										key,
									},
								]
							: [];
					})
					// Array sort is stable, so Providers order holds within each rank.
					.sort((a, b) => rank(a.key, a.model) - rank(b.key, b.model));
	const tedixMayPay =
		!tedixCreditsOff(policy) &&
		(tenant.length === 0 || tedixFallbackAllowed(policy));
	const tedix: PlannedRoute[] = tedixMayPay
		? request.candidates.flatMap((candidate) =>
				candidate.deploymentScope === null
					? []
					: [
							{
								payer: "tedix" as const,
								providerId: `tedix/${candidate.provider}`,
								provider: candidate.provider,
								model: candidate.model,
								deploymentScope: candidate.deploymentScope,
							},
						],
			)
		: [];
	return [...tenant, ...tedix];
}

const transition = (
	from: PlannedRoute,
	to: PlannedRoute,
	reason: ProviderTransition["reason"],
): ProviderTransition => ({
	fromProvider: from.providerId,
	toProvider: to.providerId,
	fromPayer: from.payer satisfies ModelPayer,
	toPayer: to.payer satisfies ModelPayer,
	reason,
});

/**
 * Admit the first route of a speech call, or with `request.after` the next
 * route after the one that failed. Returns null when no move after a failure
 * is admitted; throws {@link VoiceCreditRefusal} when no first route is.
 */
export async function admitVoiceRoute(
	env: VoiceBillingEnv,
	subject: VoiceBillingSubject,
	request: VoiceRouteRequest,
	nowMs: number = Date.now(),
): Promise<{ route: VoiceRoute; receipt: RuntimeVoiceReceipt } | null> {
	const db = coreDb(env);
	const policy =
		(await getOrganizationRunnerPolicy(db, subject.organizationId)) ?? null;
	const routes = planVoiceRoutes(policy, request);
	const failed = request.after
		? routes.findIndex(
				(route) => route.providerId === request.after!.providerId,
			)
		: -1;
	if (request.after && failed === -1) return null;
	const transitions: Array<{ from: PlannedRoute; step: ProviderTransition }> =
		[];
	const record = () =>
		Promise.all(
			transitions.map(({ from, step }) =>
				recordProviderTransitions(db, {
					organizationId: subject.organizationId,
					// Each route moves the call on at most once.
					idempotencyKey: `voice:${request.callId}:${routes.indexOf(from)}`,
					model: from.model,
					transitions: [step],
				}),
			),
		);
	const failedRoute = routes[failed];
	const firstNext = routes[failed + 1];
	if (failedRoute && firstNext)
		transitions.push({
			from: failedRoute,
			step: transition(failedRoute, firstNext, "provider_failed"),
		});
	let refusal: RuntimeEntitlementDenialCode | null = null;
	try {
		for (let index = failed + 1; index < routes.length; index++) {
			const planned = routes[index]!;
			const admitted =
				planned.payer === "tenant"
					? await admitOwnKeyRoute(
							env,
							db,
							subject.organizationId,
							policy,
							request,
							planned,
							nowMs,
						)
					: await admitTedixRoute(env, subject, request, planned, nowMs);
			if (admitted.kind === "route")
				return {
					route: admitted.route,
					receipt: {
						callId: request.callId,
						reservationId: admitted.reservationId,
						providerId: planned.providerId,
						provider: planned.provider,
						model: planned.model,
						payer: planned.payer,
						deploymentScope:
							planned.payer === "tedix" ? planned.deploymentScope : null,
						providerResource: admitted.providerResource ?? null,
					},
				};
			refusal ??= admitted.code;
			const next = routes[index + 1];
			if (next)
				transitions.push({
					from: planned,
					step: transition(planned, next, admitted.code),
				});
		}
	} finally {
		await record();
	}
	if (request.after) return null;
	if (refusal) throw new VoiceCreditRefusal(refusal);
	throw tedixCreditsOff(policy)
		? new VoiceCreditRefusal("tedix_credits_off")
		: new VoiceCreditRefusal(
				"model_route_unavailable",
				"No speech provider is available for this organization. An organization owner can add an Azure OpenAI or Workers AI key on Settings > Providers.",
			);
}
