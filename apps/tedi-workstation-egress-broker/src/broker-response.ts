import {
	ROUTE_ID_HEADER,
	ROUTE_REF_HEADER,
	ROUTE_TYPE_HEADER,
} from "./egress-headers";
import type { GitHubAppEnv } from "./github-app";

export const BROKER_SERVICE = "tedi-workstation-egress-broker";

export type BrokerEnv = GitHubAppEnv & {
	API_SERVICE?: { fetch(request: Request): Promise<Response> };
	TEDI_SERVICE?: { fetch(request: Request): Promise<Response> };
	GIT_SHA?: string;
};

export function brokerHealth(gitSha: string | undefined) {
	return {
		deployedSha: gitSha ?? "unknown",
		service: BROKER_SERVICE,
		status: "ok",
	};
}

function routeEvidence(request: Request): Record<string, string | null> {
	return {
		routeId: request.headers.get(ROUTE_ID_HEADER),
		routeRef: request.headers.get(ROUTE_REF_HEADER),
		routeType: request.headers.get(ROUTE_TYPE_HEADER),
	};
}

export function jsonResponse(
	status: number,
	code: string,
	request: Request,
	extra: Record<string, unknown> = {},
): Response {
	return Response.json(
		{
			ok: false,
			code,
			service: BROKER_SERVICE,
			...routeEvidence(request),
			...extra,
		},
		{ status },
	);
}
