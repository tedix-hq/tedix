import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { readBoundedRequestBody } from "@tedix/mcp-shared/transport-body";
import type { HostnameInfo } from "./hostname";
import { requestBodyTooLargeResponse } from "./json-rpc-envelope";
import type { ResolvedApp } from "./resolution-types";
import {
	apiWorkspaceLookup,
	resolveWorkspaceRouteAccess,
} from "./workspace-route-access";

export function appHostnameNotFoundResponse(hostnameInfo: HostnameInfo) {
	return new Response(
		JSON.stringify({
			error: "App not found",
			message:
				hostnameInfo.type === "subdomain"
					? `No app found for subdomain: ${hostnameInfo.appSlug}`
					: `No app found for domain: ${hostnameInfo.customDomain}`,
		}),
		{
			status: 404,
			headers: { "Content-Type": "application/json" },
		},
	);
}

export function isWorkspaceMcpPath(pathname: string): boolean {
	return (
		pathname === "/mcp/workspaces" || pathname.startsWith("/mcp/workspaces/")
	);
}

function parseWorkspaceId(pathname: string): string | null {
	const match = pathname.match(/^\/mcp\/workspaces\/([^/]+)$/);
	if (!match) return null;
	try {
		return decodeURIComponent(match[1] ?? "");
	} catch {
		return null;
	}
}

export async function proxyWorkspaceMcpRequest({
	request,
	pathname,
	hostname,
	app,
	env,
}: {
	request: Request;
	pathname: string;
	hostname: string;
	app: ResolvedApp["app"];
	env: CloudflareEnv;
}): Promise<Response> {
	const workspaceId = parseWorkspaceId(pathname);
	if (workspaceId === null)
		return Response.json(
			{ error: "workspace_route_not_found" },
			{ status: 404 },
		);

	const workspaceRuntime = (env as { WORKSPACE_RUNTIME?: Fetcher })
		.WORKSPACE_RUNTIME;
	if (request.method !== "POST") {
		return new Response("Method not allowed", { status: 405 });
	}
	if (!app.organizationId || !workspaceRuntime)
		return Response.json(
			{ error: "workspace_runtime_unavailable" },
			{ status: 503 },
		);

	const authType = request.headers.get("x-tedix-auth-type");
	const tediId = request.headers.get("x-tedix-auth-tedi-id");
	const userId = request.headers.get("x-tedix-auth-user-id");
	const authScopes = request.headers.get("x-tedix-auth-scopes") ?? "";
	const access = await resolveWorkspaceRouteAccess(
		apiWorkspaceLookup(env, workspaceId),
		{
			organizationId: app.organizationId,
			workspaceId,
			authType,
			tediId,
			userId,
			bearerToken:
				request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ??
				null,
			scopes: authScopes.split(/\s+/).filter(Boolean),
		},
	);
	if (access === "unauthenticated")
		return Response.json(
			{ error: "invalid_token" },
			{
				status: 401,
				headers: {
					"WWW-Authenticate": buildWwwAuthenticate(hostname, "invalid_token"),
				},
			},
		);
	if (access !== "allow")
		return Response.json(
			access === "deny"
				? { error: "workspace_not_found" }
				: { error: "workspace_access_unavailable" },
			{ status: access === "deny" ? 404 : 503 },
		);

	const isTedi = authType === "tedi";
	const isPerson = ["oauth", "user"].includes(authType ?? "");
	const headers = new Headers({
		"content-type": "application/json",
		"X-Workspace-Org": app.organizationId,
		"X-Workspace-Id": workspaceId,
		"X-Workspace-Actor-Id":
			(isTedi ? tediId : isPerson ? userId : null) ?? `app:${app.id}`,
		"X-Workspace-Actor-Kind": isTedi
			? "tedi"
			: isPerson && userId
				? "user"
				: "external_agent",
		"X-Workspace-Scopes": authScopes,
	});
	const body = await readBoundedRequestBody(request);
	if (body.tooLarge) return requestBodyTooLargeResponse();
	return workspaceRuntime.fetch(
		new Request("https://workspace.internal/mcp", {
			method: "POST",
			headers,
			body: body.text,
			signal: request.signal,
		}),
	);
}
