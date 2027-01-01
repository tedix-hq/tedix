import { type BrokerEnv, brokerHealth, jsonResponse } from "./broker-response";
import { ROUTE_TYPE_HEADER } from "./egress-headers";
import { routeTypeFrom } from "./egress-policy";
import { handleProxyRoute } from "./proxy-route";

/** @internal */
export async function handleRequest(
	request: Request,
	env: BrokerEnv,
): Promise<Response> {
	const url = new URL(request.url);
	// authz: public — liveness + deployed-sha probe; serves no tenant data.
	if (url.pathname === "/health") {
		return Response.json(brokerHealth(env.GIT_SHA));
	}

	const routeType = routeTypeFrom(request);
	if (!routeType)
		return jsonResponse(
			400,
			request.headers.has(ROUTE_TYPE_HEADER)
				? "unsupported_route_type"
				: "missing_route_type",
			request,
		);
	return handleProxyRoute(request, env);
}

export { PublisherEntrypoint } from "./publisher";

export default {
	fetch(request: Request, env: BrokerEnv): Promise<Response> {
		return handleRequest(request, env);
	},
};
