import { routeAppHostname } from "./app-hostname-routing";
import { routeBaseDomain } from "./base-domain-routing";
import type { HostnameRouteInput } from "./hostname-route-input";
import { honoApp } from "./public-routes";

export async function routeByHostname(
	input: HostnameRouteInput,
): Promise<Response> {
	const { auth, hostname, isDev, env, ctx } = input;
	const { hostnameInfo } = auth;
	if (isDev) {
		console.log(
			`[MCP Router] Hostname: ${hostname}, Type: ${hostnameInfo.type}, AppSlug: ${hostnameInfo.appSlug ?? "none"}`,
		);
	}

	if (hostnameInfo.type === "subdomain" || hostnameInfo.type === "custom") {
		return routeAppHostname(input);
	}
	if (hostnameInfo.type === "base_domain") {
		return routeBaseDomain(input);
	}
	return honoApp.fetch(auth.request, env, ctx);
}
