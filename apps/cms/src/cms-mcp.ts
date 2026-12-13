import { coreQueryDb } from "@tedix/db/core-store/scope";
import { mountMcp } from "@tedix/mcp-shared/transport";
import {
	enforceSupportedMcpProtocol,
	validateModernProtocolHeaders,
} from "@tedix/mcp-shared/transport-protocol";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { resolveInboundTraceId } from "@tedix/mcp-shared/trace-context";
import {
	MCP_CORS_EXPOSE_HEADERS,
	MCP_CORS_HEADERS,
} from "@tedix/worker-kit/cors";
import type { Hono } from "hono";
import {
	cmsAuditActor,
	requiresCmsHumanAuth,
	resolveCmsHumanAuthorization,
	type CmsHumanAuthResolution,
} from "./agent/cms-human-auth";
import { callSandboxFreeCmsProxyTool } from "./agent/cms-proxy";
import { SANDBOX_FREE_CMS_PROXY_TOOLS } from "./agent/cms-proxy-rest";
import { installCmsToolAudit, recordCmsMcpAuditEvent } from "./agent/mcp-audit";
import { getCmsTemplateSelection } from "./agent/storage";
// Type-only static import: `buildSiteBuilderMcpServer` is loaded dynamically at its
// single call site below. `./agent/tools` pulls `template-snapshot.ts`, a large
// frozen table of embedded template files, and evaluating it on the Worker entry
// path spends startup CPU against Cloudflare's 1s validation budget before any
// request is served.
import type { SiteBuilderToolContext } from "./agent/tools-shared";
import {
	authenticateRequest,
	getForwardedHumanJwt,
	type AuthenticatedRequest,
} from "./cms-auth";
import { buildCmsProxyContext, buildSiteBuilderContext } from "./cms-contexts";
import { buildCmsMcpDiscovery } from "./mcp-discovery";
import type { AppEnv } from "./types";

// =============================================================================
// MCP Streamable HTTP — POST/GET/DELETE /mcp
// =============================================================================

function jsonRpcError(
	id: unknown,
	code: number,
	message: string,
	status = 200,
): Response {
	return Response.json(
		{ jsonrpc: "2.0", id: id ?? null, error: { code, message } },
		{ status },
	);
}

async function maybeHandleSandboxFreeCmsToolCall(
	request: Request,
	env: AppEnv["Bindings"],
	auth: AuthenticatedRequest,
	orgSlug: string,
	humanAuth: CmsHumanAuthResolution,
	recordMcpAuditEvent?: SiteBuilderToolContext["recordMcpAuditEvent"],
): Promise<Response | null> {
	if (request.method !== "POST") return null;

	let body: unknown;
	try {
		body = await request.clone().json();
	} catch {
		return null;
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;

	const rpc = body as {
		id?: unknown;
		jsonrpc?: unknown;
		method?: unknown;
		params?: unknown;
	};
	if (rpc.method !== "tools/call") return null;
	const params =
		rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
			? (rpc.params as Record<string, unknown>)
			: undefined;
	const toolName = typeof params?.name === "string" ? params.name : undefined;
	if (!toolName) {
		return jsonRpcError(rpc.id, -32602, "Missing tools/call params.name");
	}
	if (!SANDBOX_FREE_CMS_PROXY_TOOLS.has(toolName)) return null;

	// This optimization bypasses mountMcp(), so it must run the exact shared
	// 2026 request-binding ladder before executing a tenant tool.
	const violation = validateModernProtocolHeaders({
		headers: request.headers,
		method: "tools/call",
		params,
	});
	if (violation) {
		return jsonRpcError(
			rpc.id,
			violation.code,
			violation.message,
			violation.code === -32_601 ? 404 : 400,
		);
	}

	const args =
		params?.arguments &&
		typeof params.arguments === "object" &&
		!Array.isArray(params.arguments)
			? (params.arguments as Record<string, unknown>)
			: {};
	const cmsCtx = await buildCmsProxyContext(orgSlug, env, auth, humanAuth);
	const startedAt = Date.now();
	let outcome: "error" | "success" = "error";
	let resultDigest: string | null = null;
	let result;
	try {
		result = await callSandboxFreeCmsProxyTool(cmsCtx, toolName, args);
		if (result) {
			const bytes = new TextEncoder().encode(
				(JSON.stringify(result) ?? "null").slice(0, 65_536),
			);
			const digest = await crypto.subtle.digest("SHA-256", bytes);
			resultDigest = Array.from(new Uint8Array(digest), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			outcome = "success";
		}
	} finally {
		if (recordMcpAuditEvent) {
			try {
				await recordMcpAuditEvent({
					durationMs: Date.now() - startedAt,
					outcome,
					resultDigest,
					toolName,
				});
			} catch (error) {
				console.error("[cms-mcp] fast-path audit write failed", error);
			}
		}
	}
	if (!result) return null;

	return Response.json(
		{
			jsonrpc: "2.0",
			id: rpc.id ?? null,
			result: { resultType: "complete", ...result },
		},
		{
			headers: {
				"X-Tedix-CMS-Fast-Path": "sandbox-free",
			},
		},
	);
}

async function handleMcpRequest(c: {
	req: {
		raw: Request;
		header: (name: string) => string | undefined;
		query: (name: string) => string | undefined;
	};
	env: AppEnv["Bindings"];
}): Promise<Response> {
	const protocolError = enforceSupportedMcpProtocol(c.req.raw);
	if (protocolError) return protocolError;
	const auth = await authenticateRequest(c.req.raw, c.env);
	if (!auth.authenticated) {
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32000, message: `Unauthorized: ${auth.error}` },
			}),
			{
				status: auth.status ?? 401,
				headers: { "Content-Type": "application/json" },
			},
		);
	}

	const orgSlug = auth.orgSlug;
	if (!orgSlug) {
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				id: null,
				error: {
					code: -32602,
					message:
						"Missing org — pass ?org=slug or include orgSlug in the bearer token",
				},
			}),
			{
				status: 400,
				headers: { "Content-Type": "application/json" },
			},
		);
	}
	const cmsSelection = await getCmsTemplateSelection(
		coreQueryDb(c.env),
		orgSlug,
	);
	const externalAgent = auth.externalAgent;
	if (
		externalAgent &&
		cmsSelection?.organizationId !== externalAgent.organizationId
	)
		return jsonRpcError(
			null,
			-32000,
			"CMS agent is not authorized for this site",
			403,
		);
	if (!cmsSelection) {
		return jsonRpcError(
			null,
			-32602,
			`Unknown CMS organization "${orgSlug}"`,
			400,
		);
	}
	const organizationId = cmsSelection.organizationId;
	const traceId = resolveInboundTraceId(c.req.raw.headers);
	const forwardedHumanJwt = getForwardedHumanJwt(auth);
	// A forwarded bearer that did not verify is still a human-required call; its
	// denial is recorded here so the tool error names the cause, not a guess.
	const humanAuth: CmsHumanAuthResolution =
		forwardedHumanJwt && auth.user
			? await resolveCmsHumanAuthorization({
					db: coreQueryDb(c.env),
					descope: c.env,
					slug: orgSlug,
					user: auth.user,
				})
			: {
					identity: null,
					denial: requiresCmsHumanAuth(auth.forwardedAuth, auth.user)
						? { reason: "unverified_bearer" }
						: null,
				};
	const humanIdentity = humanAuth.identity;
	const { actorId, actorType } = externalAgent
		? {
				actorId: externalAgent.principalId,
				actorType: "external_agent" as const,
			}
		: cmsAuditActor(auth.user, humanIdentity);
	const auditRecorder: SiteBuilderToolContext["recordMcpAuditEvent"] = (
		event,
	) =>
		recordCmsMcpAuditEvent(c.env.API_SERVICE, {
			action: "mcp.tool.execute",
			actorId,
			actorType,
			organizationId,
			resourceId: event.toolName,
			metadata: {
				authType: auth.authType,
				durationMs: event.durationMs,
				outcome: event.outcome,
				resultDigest: event.resultDigest,
				traceId,
				...(externalAgent && {
					externalAgentSessionId: externalAgent.sessionId,
				}),
			},
		});

	const origin = c.req.header("Origin") ?? "*";
	if (externalAgent) {
		const instructions =
			"Use the CMS site tools this agent session's scopes allow.";
		const server = createMcpServer(
			{ name: "cms", version: "0.1.0" },
			{ instructions },
		);
		const [siteBuilderCtx, { registerCmsExternalAgentTools }] =
			await Promise.all([
				buildSiteBuilderContext(
					orgSlug,
					c.env,
					auth,
					humanAuth,
					auditRecorder,
					{ knownSelection: cmsSelection, skipServiceKey: true },
				),
				import("./agent/cms-external-agent-tools"),
			]);
		installCmsToolAudit(server, auditRecorder);
		registerCmsExternalAgentTools(
			server,
			c.env,
			orgSlug,
			externalAgent.scopes,
			siteBuilderCtx,
		);
		return mountMcp(server, c.req.raw, {
			route: "/mcp",
			cors: { origin },
			discover: buildCmsMcpDiscovery(instructions),
		});
	}

	const fastResponse = await maybeHandleSandboxFreeCmsToolCall(
		c.req.raw,
		c.env,
		auth,
		orgSlug,
		humanAuth,
		auditRecorder,
	);
	if (fastResponse) return fastResponse;

	const siteBuilderCtx = await buildSiteBuilderContext(
		orgSlug,
		c.env,
		auth,
		humanAuth,
		auditRecorder,
	);
	const { buildSiteBuilderMcpServer, buildInstructions } =
		await import("./agent/tools");
	const server = buildSiteBuilderMcpServer(siteBuilderCtx);

	return mountMcp(server, c.req.raw, {
		route: "/mcp",
		cors: { origin },
		discover: buildCmsMcpDiscovery(
			buildInstructions(siteBuilderCtx.templateSlug),
		),
	});
}

export function registerCmsMcpRoutes(app: Hono<AppEnv>) {
	app.post("/mcp", async (c) => {
		return handleMcpRequest({
			req: c.req,
			env: c.env,
		});
	});

	app.get("/mcp", async (c) => {
		const accept = c.req.header("Accept") ?? "";
		if (accept.includes("text/event-stream")) {
			return handleMcpRequest({
				req: c.req,
				env: c.env,
			});
		}

		return c.json({
			name: "cms",
			protocol: "MCP (Model Context Protocol)",
			transport: "Streamable HTTP",
			version: "0.1.0",
			hint: "POST JSON-RPC 2.0 requests with Content-Type: application/json. Pass ?org=slug to select the CMS org.",
			auth: "Bearer token (Descope JWT)",
		});
	});

	app.delete("/mcp", async (c) => {
		return handleMcpRequest({
			req: c.req,
			env: c.env,
		});
	});

	// authz: public — CORS preflight grants no MCP session or application authority.
	app.options("/mcp", () => {
		return new Response(null, {
			status: 204,
			headers: {
				// Wildcard origin (bearer-authenticated MCP, no cookies): not the
				// worker-kit origin allowlist. Header/expose lists are the shared ones.
				"Access-Control-Allow-Origin": "*",
				"Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
				// Shared list, not a hand-maintained copy: the previous literal omitted
				// `Mcp-Protocol-Version` (so a conformant client's preflight failed on
				// the one header the revision requires on every POST) and advertised
				// the removed `Mcp-Session-Id`.
				"Access-Control-Allow-Headers": MCP_CORS_HEADERS.join(", "),
				"Access-Control-Expose-Headers": MCP_CORS_EXPOSE_HEADERS.join(", "),
				"Access-Control-Max-Age": "86400",
			},
		});
	});
}
