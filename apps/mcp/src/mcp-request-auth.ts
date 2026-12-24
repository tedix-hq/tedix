import { extractDirectToolCallArguments } from "./codemode-request-extractors";
import {
	defaultConnectOrganization,
	organizationScopedRequest,
	resolveConnectOrganization,
} from "./connect-organization";
import { resolveRequestHostname } from "./hostname";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import { enforceMcpAccess } from "./mcp-access";
import { extractMcpToolCallName } from "./mcp-request-inspection";
import type { McpRequestEnvelope } from "./mcp-request-trace";
import type { CallerIdentity } from "./mcp/caller-identity";
import { extractCallerIdentity } from "./mcp/caller-identity-headers";
import { resolveAppFromHostname } from "./resolution";
import type { ResolvedApp } from "./resolution-types";

export async function resolveMcpRequestCaller(
	request: Request,
	resolvedApp: ResolvedApp,
	env: CloudflareEnv,
	ctx: ExecutionContext,
	multiOrgSelection: MultiOrgMcpSelection | null | undefined,
	readBody: McpRequestEnvelope["readBody"],
) {
	const callerIdentity = extractCallerIdentity(request);
	const multiOrgResource =
		resolvedApp.app.slug === "connect" &&
		resolvedApp.metadata?.mcpConfig?.multiOrgConsent === true;
	// An external agent's session selects exactly its own organization.
	const externalAgentConnect =
		multiOrgResource &&
		callerIdentity?.authType === "external_agent" &&
		multiOrgSelection?.organizations.length === 1;
	if (
		multiOrgResource &&
		(!multiOrgSelection ||
			(callerIdentity?.authType !== "oauth" && !externalAgentConnect))
	) {
		return new Response(JSON.stringify({ error: "multi_org_grant_required" }), {
			status: 403,
			headers: { "Content-Type": "application/json" },
		});
	}
	const requestedToolName = await extractMcpToolCallName(request);
	const organizationTarget =
		request.headers.get("X-Tedix-Organization") ??
		(externalAgentConnect
			? (multiOrgSelection?.organizations[0]?.organizationId ?? null)
			: null);
	const taskBody = multiOrgResource ? await readBody() : null;
	const connectTaskRequest =
		typeof taskBody?.method === "string" &&
		["tasks/get", "tasks/update", "tasks/cancel"].includes(taskBody.method);
	if (
		multiOrgResource &&
		!externalAgentConnect &&
		callerIdentity &&
		multiOrgSelection
	) {
		const requestedDefault =
			requestedToolName === "code"
				? (await extractDirectToolCallArguments(request)).organization
				: undefined;
		if (requestedDefault !== undefined && organizationTarget !== null) {
			return Response.json(
				{ error: "organization_target_ambiguous" },
				{ status: 400 },
			);
		}
		try {
			callerIdentity.connectDefaultOrganization =
				typeof requestedDefault === "string"
					? resolveConnectOrganization(multiOrgSelection, requestedDefault)
					: defaultConnectOrganization(
							multiOrgSelection,
							callerIdentity.organizationId,
						);
		} catch (error) {
			return Response.json(
				{
					error: "organization_target_invalid",
					message:
						error instanceof Error
							? error.message
							: "Invalid organization target",
				},
				{ status: 403 },
			);
		}
	}
	if (connectTaskRequest && multiOrgSelection && organizationTarget !== null) {
		try {
			multiOrgSelection = {
				organizations: [
					resolveConnectOrganization(multiOrgSelection, organizationTarget),
				],
			};
		} catch {
			return Response.json(
				{ error: "organization_target_invalid" },
				{ status: 403 },
			);
		}
	}
	if (
		multiOrgResource &&
		multiOrgSelection &&
		organizationTarget !== null &&
		!connectTaskRequest
	) {
		let selected: MultiOrgMcpSelection["organizations"][number];
		try {
			selected = resolveConnectOrganization(
				multiOrgSelection,
				organizationTarget,
			);
		} catch (error) {
			return Response.json(
				{
					error: "organization_target_invalid",
					message:
						error instanceof Error
							? error.message
							: "Invalid organization target",
				},
				{ status: 403 },
			);
		}
		const gateway = await resolveAppFromHostname(
			{ type: "subdomain", appSlug: selected.gatewaySlug },
			env,
			ctx,
		);
		if (
			!gateway ||
			gateway.app.organizationId !== selected.organizationId ||
			gateway.app.slug === "connect"
		) {
			return Response.json(
				{ error: "organization_gateway_unavailable" },
				{ status: 503 },
			);
		}
		const scopedRequest = organizationScopedRequest(
			request,
			selected.organizationId,
		);
		// Reuse the native gateway's scope gates and surface construction. Authentication
		// and the exact Connect resource audience were already verified at the edge.
		const access = await enforceMcpAccess({
			request: scopedRequest,
			// The Connect host the edge already verified this token against: the
			// request's own routed hostname, whatever domain the installation serves.
			hostname: resolveRequestHostname(
				scopedRequest.headers,
				new URL(scopedRequest.url),
				env,
			),
			resolvedApp: gateway,
			env,
			oauthJwtPayload: null,
			multiOrgSelection: { organizations: [selected] },
			isDev: env.ENVIRONMENT === "development",
		});
		if (access) return access.response;
		return {
			gateway,
			scopedRequest,
			selection: { organizations: [selected] },
		};
	}
	return {
		callerIdentity,
		multiOrgResource,
		multiOrgSelection,
		requestedToolName,
		taskBody,
		connectTaskRequest,
	};
}

export function resolveMcpBearerToken(
	request: Request,
	callerIdentity: CallerIdentity | undefined,
): string | undefined {
	// Only the authenticated kernel may carry a verified human bearer on replay.
	// Site Builder validates it again before resolving tenant human authorization.
	const kernelHumanReplay =
		callerIdentity?.authType === "service" &&
		callerIdentity.kernel === true &&
		callerIdentity.scopes?.includes("connections.execute");
	return (
		(kernelHumanReplay
			? request.headers.get("X-Forwarded-Authorization")
			: request.headers.get("Authorization")
		)?.replace(/^Bearer\s+/i, "") || undefined
	);
}
