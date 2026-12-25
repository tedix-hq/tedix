import {
	handleAggregateCachePurge,
	handleDiscoveryCachePurge,
	handleScopeCacheInvalidation,
	handleSkillDiscoveryInvalidation,
	handleToolCounts,
} from "./internal-cache-count-handlers";
import {
	handleEventDelivery,
	handleFlowWatchFinished,
} from "./internal-delivery-handlers";
import {
	handleMachineProbe,
	handlePolicyMountPreparation,
	handleProfileProbe,
} from "./internal-probe-handlers";

export async function handleInternalRoutes(
	request: Request,
	url: URL,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response | undefined> {
	if (request.method !== "POST") return undefined;

	switch (url.pathname) {
		case "/_internal/tenant-tool-policy/probe-machine":
			return handleMachineProbe(request, env);
		case "/_internal/tenant-tool-policy/probe-profile":
			return handleProfileProbe(request, env, ctx);
		case "/_internal/skill-tool-consent/mount": {
			const { handleSkillToolConsentMount } =
				await import("./mcp/skill-tool-consent-mount");
			return handleSkillToolConsentMount(request, env);
		}
		case "/_internal/tenant-tool-policy/prepare":
		case "/_internal/tenant-tool-policy/prepare-profile":
		case "/_internal/tenant-tool-policy/prepare-native":
			return handlePolicyMountPreparation(request, url, env, ctx);
		case "/__internal/tool-counts":
			return handleToolCounts(request, env);
		case "/__internal/invalidate-skill-discovery-cache":
			return handleSkillDiscoveryInvalidation(request, env);
		case "/__internal/invalidate-scope-cache":
			return handleScopeCacheInvalidation(request);
		case "/__internal/purge-aggregate-cache":
			return handleAggregateCachePurge(request, env);
		case "/__internal/purge-discovery-cache":
			return handleDiscoveryCachePurge(request, env, ctx);
		case "/__internal/flow-watch/finished":
			return handleFlowWatchFinished(request, env);
		case "/__internal/events/deliver":
			return handleEventDelivery(request, env);
		default:
			return undefined;
	}
}
