import {
	gatewayCodingRoute,
	ownKeyCodingRoute,
	parseAwsKeySecret,
} from "@tedix/api-contract/utils/runner-providers";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { awsSessionCredentials } from "../../../services/provider-key-session";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { resolveAttemptIdentity } from "./work-item-attempts";
import {
	assertWorkItemAccess,
	authOs,
	rethrowWorkItemWriteError,
} from "./policy-helpers";

const runnerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only the executor holding the Attempt may get its credential; the handler checks organization scope, the Attempt fence and the Attempt's recorded route",
		},
		"mcp:work.write",
	),
);

const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * Temporary credentials for the own key or gateway an admitted Attempt was
 * routed to. The Attempt must still be live and held by the caller, and its
 * recorded route must name that key or gateway. Its monthly spend limit applies.
 */
export const issueAttemptProviderCredentialProcedure =
	runnerOs.issueAttemptProviderCredential.handler(
		async ({ input, context }) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			const { executor, external } = await resolveAttemptIdentity(
				context,
				workItem.orgId,
			);
			const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
			}).catch(rethrowWorkItemWriteError);
			const routing = attempt.metadata?.routing as
				| { modelProvider?: unknown; model?: unknown }
				| undefined;
			if (
				routing?.modelProvider !== input.provider ||
				typeof routing.model !== "string"
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					`This Attempt was not routed to ${input.provider}`,
				);
			const providers = await getOrganizationProviders(
				context.db,
				workItem.orgId,
			);
			// The owner decides once per key or gateway, not per Attempt.
			const chosen = Object.hasOwn(providers, input.provider)
				? providers[input.provider]
				: undefined;
			if (chosen && chosen.useForCodingWork !== true)
				throw createError(
					ErrorCodes.FORBIDDEN,
					`${chosen.name} is not turned on for coding Work. An organization owner can turn on "Use for coding Work" for it on Settings > Providers.`,
				);
			const ref = `${input.provider}/${routing.model}`;
			const gateway = gatewayCodingRoute(providers, ref);
			const route =
				gateway && !("problem" in gateway)
					? { ...gateway, vendor: "gateway" as const }
					: (gateway ?? ownKeyCodingRoute(providers, ref));
			if (!route || "problem" in route)
				throw createError(
					ErrorCodes.CONFLICT,
					route?.problem ?? `${input.provider} cannot run this Attempt`,
				);
			const {
				codingRouteResidencyProblem,
				relaySpendLimitProblem,
				mintAttemptGatewayKey,
			} = await import("../../../services/attempt-gateway-relay");
			// Direct credentials reach the provider without Tedix seeing the
			// calls, so the route must be verified for every kind of input. The
			// relay checks each call's own input again.
			const residency = await codingRouteResidencyProblem(
				context.db,
				workItem.orgId,
				route,
				route.vendor === "aws-bedrock" ? ["text", "image"] : ["text"],
			);
			if (residency) throw createError(ErrorCodes.FORBIDDEN, residency);
			if (route.vendor !== "aws-bedrock") {
				const limited = await relaySpendLimitProblem(
					context.db,
					workItem.orgId,
					route,
				);
				if (limited) throw createError(ErrorCodes.CONFLICT, limited);
				const minted = await mintAttemptGatewayKey(context.env, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: attempt.id,
					provider: route.providerId,
					model: route.model,
				}).catch((error: unknown) => {
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						String(error instanceof Error ? error.message : error),
					);
				});
				return {
					provider: route.providerId,
					vendor: route.vendor,
					model: route.model,
					...minted,
				};
			}
			const limit = route.provider.monthlySpendLimitUsd;
			if (limit !== undefined) {
				const since = providerKeySpendMonthStart();
				const spent = await sumProviderKeySpend(context.db, {
					organizationId: workItem.orgId,
					...providerKeySpendAttribution(
						providers,
						route.providerId,
						route.provider.apiKey!,
					),
					since,
				});
				if (spent.costUsd >= limit)
					throw createError(
						ErrorCodes.CONFLICT,
						`${route.provider.name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
					);
			}
			const secretRef = route.provider.apiKey!.secretRef;
			const secret = await getOrgSecret(context.db, workItem.orgId, secretRef);
			const masterKey = context.env.SECRETS_MASTER_KEY;
			const value =
				secret && masterKey
					? (
							await decryptSecret(
								masterKey,
								workItem.orgId,
								secret.encryptedValue,
							)
						).trim()
					: "";
			const key = value ? parseAwsKeySecret(value) : null;
			if (!key)
				throw createError(
					ErrorCodes.CONFLICT,
					`The ${route.provider.name} key is missing or unreadable. Replace it on Settings > Providers.`,
				);
			const session = await awsSessionCredentials(key, route.region).catch(
				(error: unknown) => {
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						String(error instanceof Error ? error.message : error)
							.replaceAll(key.secretAccessKey, "[key]")
							.slice(0, 300),
					);
				},
			);
			return {
				provider: route.providerId,
				vendor: "aws-bedrock" as const,
				region: route.region,
				accountId: route.accountId,
				...session,
			};
		},
	);
