import {
	gatewayCodingRoute,
	ownKeyCodingRoute,
	parseAwsKeySecret,
} from "@tedix/api-contract/utils/runner-providers";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import {
	KEY_SECRETS_UNAVAILABLE_MESSAGE,
	keySecretValue,
	readKeySecret,
	unreadableKeyMessage,
} from "../../../services/provider-key-admission";
import { awsSessionCredentials } from "../../../services/provider-key-session";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { resolveAttemptIdentity } from "./attempt-start";
import { assertWorkItemAccess } from "./access-guards";
import { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";

const runnerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only the executor holding the Attempt may get its credential; the handler checks organization scope, the Attempt fence and the Attempt's recorded route",
		},
		"mcp:work.write",
	),
);

/**
 * Temporary credentials for the own key or gateway an admitted Attempt was
 * routed to. The Attempt must still be live and held by the caller, and its
 * recorded route must name that key or gateway. Its monthly spend limit applies
 * to every call: relayed calls are checked one by one, so a key with a limit
 * never gets direct AWS credentials, whose calls Tedix cannot see until
 * CloudWatch or the Attempt's settlement reports them.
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
			const [
				{ bedrockRelayModel, codingRouteResidencyProblem },
				{ relaySpendLimitProblem },
				{ mintAttemptGatewayKey },
			] = await Promise.all([
				import("../../../services/attempt-gateway-model-route"),
				import("../../../services/attempt-gateway-spend"),
				import("../../../services/attempt-gateway-key"),
			]);
			const relayed =
				route.vendor !== "aws-bedrock" || input.transport === "relay";
			if (
				route.vendor === "aws-bedrock" &&
				relayed &&
				!bedrockRelayModel(route.model)
			)
				throw createError(
					ErrorCodes.CONFLICT,
					`Tedix's relay runs only Anthropic models on ${route.provider.name}; ${route.model} needs direct AWS credentials`,
				);
			if (!relayed && route.provider.monthlySpendLimitUsd !== undefined)
				throw createError(
					ErrorCodes.CONFLICT,
					bedrockRelayModel(route.model)
						? `${route.provider.name} has a monthly spend limit, which Tedix applies to each call through its relay. Update the Tedix CLI on this runner to run ${route.model} on it.`
						: `${route.provider.name} has a monthly spend limit, which Tedix applies to each call only through its relay, and the relay runs only Anthropic models on Bedrock. Choose an Anthropic model, or an organization owner can remove the limit on Settings > Providers.`,
				);
			// Direct credentials reach the provider without Tedix seeing the
			// calls, so the route must be verified for every kind of input. The
			// relay checks each call's own input again.
			const residency = await codingRouteResidencyProblem(
				context.db,
				workItem.orgId,
				route,
				relayed ? ["text"] : ["text", "image"],
			);
			if (residency) throw createError(ErrorCodes.FORBIDDEN, residency);
			if (relayed) {
				const limited = await relaySpendLimitProblem(
					context.db,
					workItem.orgId,
					route,
					new Date(),
					providers,
				);
				if (limited) throw createError(ErrorCodes.CONFLICT, limited);
				const minted = await mintAttemptGatewayKey(context.env, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: attempt.id,
					provider: route.providerId,
					model: route.model,
				}).catch((error: unknown) => {
					console.error({
						component: "api.attempt-provider-credential",
						event: "attempt_relay_key_mint_failed",
						exception: safeExceptionTopology(error),
					});
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						"Tedix could not issue a relay key for this Attempt; retry shortly",
					);
				});
				return {
					provider: route.providerId,
					vendor:
						route.vendor === "aws-bedrock"
							? ("anthropic" as const)
							: route.vendor,
					model: route.model,
					...minted,
				};
			}
			const keySecret = await readKeySecret(
				{
					db: context.db,
					masterKey: context.env.SECRETS_MASTER_KEY,
					organizationId: workItem.orgId,
				},
				route.provider.apiKey!,
			);
			if (keySecret.kind === "no_master_key")
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					KEY_SECRETS_UNAVAILABLE_MESSAGE,
				);
			const value = keySecretValue(keySecret);
			const key = value ? parseAwsKeySecret(value) : null;
			if (!key)
				throw createError(
					ErrorCodes.CONFLICT,
					unreadableKeyMessage(route.provider.name),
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
