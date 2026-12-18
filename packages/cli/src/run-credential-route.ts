import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	gatewayCodingRoute,
	ownKeyCodingRoute,
} from "@tedix/api-contract/utils/runner-providers";
import type { agentTraits } from "./agent-traits";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { LocalExecutor } from "./lane-routing";
import { machineToolsIdentity } from "./machine-tools-identity";
import type { runProviderRouteHost } from "./runner-run-hosts";

/** Resolve the provider that will issue temporary credentials for this Attempt. */
export async function resolveCredentialRoute(
	runner: Pick<
		ReturnType<typeof runProviderRouteHost>,
		"call" | "log" | "organizationPolicy" | "ownerEnv"
	>,
	item: DispatchItem,
	executor: LocalExecutor,
	model: string | undefined,
	ownKeys: ReturnType<typeof agentTraits>["ownKeys"],
) {
	const providers = effectiveProviders(runner.organizationPolicy?.policy);
	const gatewayRoute = gatewayCodingRoute(providers, model);
	const directKeyRoute = ownKeyCodingRoute(providers, model);
	// A Bedrock key's Anthropic models go through Tedix's relay as Anthropic
	// Messages, so the key's spend limit applies to every call.
	const keyRoute =
		directKeyRoute &&
		!("problem" in directKeyRoute) &&
		directKeyRoute.vendor === "aws-bedrock" &&
		directKeyRoute.model.startsWith("anthropic.") &&
		ownKeys?.providers.anthropic
			? {
					providerId: directKeyRoute.providerId,
					provider: directKeyRoute.provider,
					model: directKeyRoute.model,
					vendor: "anthropic" as const,
					transport: "relay" as const,
				}
			: (directKeyRoute ??
				(gatewayRoute && !("problem" in gatewayRoute)
					? { ...gatewayRoute, vendor: "gateway" as const }
					: gatewayRoute));
	const keyHarnessProvider =
		keyRoute && !("problem" in keyRoute) && ownKeys?.providers[keyRoute.vendor];
	if (keyRoute && !keyHarnessProvider) {
		const reason =
			"problem" in keyRoute
				? `${model}: ${keyRoute.problem}`
				: `${executor} cannot run on ${keyRoute.provider.name}; use OpenCode`;
		// A pinned route has no fallback. Explain the hold once per revision.
		if (laneDispatchModelRequirement(item.metadata?.laneDispatch))
			await runner
				.call([
					"work",
					"comment",
					item.id,
					"--idempotency-key",
					`pinned-route-hold:${item.version}`,
					"--body",
					`This Work is pinned to ${executor} on ${model}, which cannot run on ${machineToolsIdentity(runner.ownerEnv).machineName}: ${reason}. It waits here and is tried again later; change the pin or fix the route to run it.`,
				])
				.catch((error) =>
					runner.log("pinned-route-hold-note-failed", item.id, String(error)),
				);
		throw new Error(reason);
	}
	const ownKey = keyRoute
		? {
				...keyRoute,
				harnessModel: ownKeys!.bareModel
					? keyRoute.model
					: `${keyHarnessProvider}/${keyRoute.model}`,
			}
		: undefined;
	return { ownKey, keyHarnessProvider };
}
