import { syncPersonalityFiles } from "./identity-provisioning";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function refreshRuntimeConfig(
	host: Pick<
		RuntimeRequestHost,
		"env" | "runtimeConfigCache" | "setState" | "state"
	>,
	request: Request,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	const syncPersonality = url.searchParams.get("syncPersonality") === "true";
	if (syncPersonality) {
		if (!hints.tediId || !hints.orgId || !hints.slug)
			return new Response("Missing tedi identity", { status: 400 });
		await syncPersonalityFiles(host.env, {
			tediId: hints.tediId,
			organizationId: hints.orgId,
			slug: hints.slug,
		});
	}
	host.runtimeConfigCache.invalidate();
	host.setState({
		...host.state,
		governanceLoadedAt: 0,
		...(syncPersonality ? { identityLoaded: false } : {}),
	});
	return Response.json({
		ok: true,
		...(syncPersonality ? { personalitySynced: true } : {}),
	});
}

export async function syncRuntimeCrons(
	host: Pick<
		RuntimeRequestHost,
		"cronReconcileDone" | "ensureIdentity" | "reconcilePolicyPackCrons"
	>,
	request: Request,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	// `ensureIdentity()` normally launches a fire-and-forget reconcile on a
	// fresh DO instance. Suppress that implicit pass here so it cannot race
	// the awaited operator pass against the same schedule ids.
	const reconcileWasDone = host.cronReconcileDone;
	host.cronReconcileDone = true;
	try {
		await host.ensureIdentity(hints);
	} catch (error) {
		host.cronReconcileDone = reconcileWasDone;
		throw error;
	}
	const cronBootstrap = await host.reconcilePolicyPackCrons({
		forceUpdate: url.searchParams.get("forceUpdate") === "true",
	});
	if (!cronBootstrap.ok) host.cronReconcileDone = false;
	return Response.json({ success: cronBootstrap.ok, cronBootstrap });
}
