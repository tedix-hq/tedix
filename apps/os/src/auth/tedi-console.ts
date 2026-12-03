import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
	type FetcherLike,
} from "@tedix/api-client/internal";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { resolveProductSession } from "@tedix/auth/product-session-broker";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import * as z from "zod";
import { mcpCall, McpProxyError } from "../widgets/proxy";

const cookie = "__Host-tedix-tedi-console";
const workspaceIdSchema = z.string().uuid();
const checkResult = z.object({
	isError: z.literal(false).optional(),
	structuredContent: z.object({
		partial: z.literal(false).optional(),
		executionId: z.string().uuid(),
		result: z.object({
			workspace: z.object({
				id: workspaceIdSchema,
				organizationId: z.string(),
				name: z.string(),
				description: z.string().nullable(),
			}),
			documents: z
				.array(z.object({ title: z.string(), kind: z.string() }))
				.max(20),
			moreDocuments: z.boolean(),
		}),
	}),
});

interface AgentWorkspaceCheckGateway {
	service: FetcherLike;
	tenantSlug: string;
	organizationId: string;
}

type ConsoleSnapshot = {
	tediId: string;
	name: string;
	readOnly: true;
	workspaces: { id: string; name: string; description: string | null }[];
	outputs: { id: string; title: string; kind: string }[];
};
function escape(value: string) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

async function readAgentWorkspace(
	authorization: string,
	workspaceId: string,
	gateway: AgentWorkspaceCheckGateway,
	headers: Headers,
): Promise<Response> {
	const appSlug = `${gateway.tenantSlug}-unified`;
	const audience = buildSurfaceUrl("mcp", appSlug, { path: "endpoint" });
	const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/i.exec(authorization)?.[1];
	const claims = token ? decodeTokenUnsafe(token) : null;
	// Classification only. The MCP edge verifies the signature, exact audience,
	// live agent session and both read grants. Send no cookies or trust headers.
	if (
		claims?.iss !== "tedix:token-exchange" ||
		claims.aud !== audience ||
		claims.organizationId !== gateway.organizationId ||
		typeof claims.sub !== "string" ||
		!claims.sub.startsWith("external-agent-session:")
	)
		return new Response(
			"A runner agent session for this organization is required.",
			{
				status: 401,
				headers,
			},
		);

	// There is no caller-supplied program or operation. Only the validated
	// workspace ID crosses into this fixed pair of gateway reads.
	const code = `async () => {
		const workspaceId = ${JSON.stringify(workspaceId)};
		const { workspace } = await os.get_os_workspace({ workspaceId });
		const outputs = await os.list_os_outputs({ workspaceId, limit: 20 });
		const { id, organizationId, name, description } = workspace;
		return {
			workspace: { id, organizationId, name, description },
			documents: outputs.items.map(({ title, kind }) => ({ title, kind })),
			moreDocuments: outputs.truncated,
		};
	}`;
	try {
		const fetchGateway = serviceBindingFetch(gateway.service);
		const raw = await mcpCall(
			appSlug,
			"tools/call",
			{ name: "code", arguments: { code } },
			{ Authorization: authorization },
			// This Worker's compatibility settings support "manual", and
			// mcpCall rejects non-2xx responses without following redirects.
			(input, init) => fetchGateway(input, { ...init, redirect: "manual" }),
		);
		const result = checkResult.safeParse(raw);
		if (!result.success) {
			return new Response("The agent could not read this Workspace.", {
				status: 403,
				headers,
			});
		}
		const {
			executionId,
			result: { workspace, documents, moreDocuments },
		} = result.data.structuredContent;
		if (
			workspace.id !== workspaceId ||
			workspace.organizationId !== gateway.organizationId
		)
			return new Response("Workspace not found.", { status: 404, headers });

		headers.set("Content-Type", "text/html; charset=utf-8");
		return new Response(
			`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(workspace.name)} · Tedix OS</title></head>
<body><main><p>Tedix OS · Workspace check</p><h1>${escape(workspace.name)}</h1>
<p data-agent-workspace-check="${escape(workspace.id)}" data-gateway-execution="${escape(executionId)}">Read-only · Agent session</p>
${workspace.description ? `<p>${escape(workspace.description)}</p>` : ""}
<h2>Documents</h2><ul>${documents.map(({ title, kind }) => `<li>${escape(title)} <small>${escape(kind)}</small></li>`).join("") || "<li>No documents in this Workspace.</li>"}</ul>
${moreDocuments ? "<p>Showing the first 20 documents.</p>" : ""}
</main></body></html>`,
			{ headers },
		);
	} catch (error) {
		const refused =
			error instanceof McpProxyError && [401, 403].includes(error.status);
		return new Response(
			refused
				? "Agent access refused or expired."
				: "Workspace check temporarily unavailable.",
			{ status: refused ? error.status : 503, headers },
		);
	}
}

export async function handleTediConsole(
	request: Request,
	api: FetcherLike | undefined,
	tenantId: string | null,
	checkGateway?: AgentWorkspaceCheckGateway,
): Promise<Response> {
	const headers = new Headers({
		"Cache-Control": "private, no-store",
		"Referrer-Policy": "no-referrer",
		"X-Robots-Tag": "noindex, nofollow, noarchive",
		"Content-Security-Policy":
			"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
	});
	if (!api || !tenantId)
		return new Response("Open the tedi console on an organization hostname.", {
			status: 404,
			headers,
		});
	const url = new URL(request.url);
	const installing = url.pathname === "/tedi-console/session";
	if (request.method !== (installing ? "POST" : "GET"))
		return new Response("Method Not Allowed", { status: 405, headers });
	const authorization = request.headers.get("Authorization");
	if (!installing && authorization !== null) {
		const workspaceId = workspaceIdSchema.safeParse(
			url.searchParams.get("workspace"),
		);
		if (!workspaceId.success)
			return new Response("A Workspace ID is required.", {
				status: 400,
				headers,
			});
		if (!checkGateway)
			return new Response("Workspace checks are unavailable at this host.", {
				status: 503,
				headers,
			});
		return readAgentWorkspace(
			authorization,
			workspaceId.data.toLowerCase(),
			checkGateway,
			headers,
		);
	}
	// Session installation requires an explicit bearer token, never ambient human authentication.
	const token = installing
		? authorization?.match(/^Bearer (tcs_\S+)$/i)?.[1]
		: resolveProductSession(request.headers.get("Cookie"), cookie);
	if (!token?.startsWith("tcs_"))
		return new Response("A tedi console session is required.", {
			status: 401,
			headers,
		});
	try {
		const snapshot = await callRpc<ConsoleSnapshot>(
			"tediConsole/read",
			installing
				? {}
				: { workspaceId: url.searchParams.get("workspace") ?? undefined },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(api),
				headers: {
					Authorization: `Bearer ${token}`,
					"X-Tedix-Tenant-Id": tenantId,
				},
				retry: 0,
			},
		);
		if (installing) {
			headers.append(
				"Set-Cookie",
				`${cookie}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300`,
			);
			headers.set("Location", "/tedi-console");
			return new Response(null, { status: 303, headers });
		}
		headers.set("Content-Type", "text/html; charset=utf-8");
		return new Response(
			`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(snapshot.name)} · Tedix OS</title><style>body{font:16px system-ui;margin:0;background:#f7f7f5;color:#18201c}main{max-width:960px;margin:4rem auto;padding:2rem}a{color:#245e44}li{margin:1rem 0}header{border-bottom:1px solid #ccd3cb;padding-bottom:1rem}.badge{display:inline-block;padding:.35rem .7rem;border-radius:2rem;background:#e1ebe2}small{color:#56615a}</style></head><body><main><header><small>TEDIX OS · TEDI CONSOLE</small><h1>${escape(snapshot.name)}</h1><span class="badge">Read-only</span><p>Signed in as this tedi. Every read is recorded under its identity.</p></header><h2>Workspaces</h2><ul>${snapshot.workspaces.map((w) => `<li><a href="/tedi-console?workspace=${encodeURIComponent(w.id)}">${escape(w.name)}</a>${w.description ? `<p>${escape(w.description)}</p>` : ""}</li>`).join("")}</ul>${url.searchParams.has("workspace") ? `<h2>Documents</h2><ul>${snapshot.outputs.map((o) => `<li>${escape(o.title)} <small>${escape(o.kind)}</small></li>`).join("") || "<li>No documents in this Workspace.</li>"}</ul>` : ""}<p>Changes go through the usual approval flow. This session cannot edit, execute, approve or grant access.</p><small>Sessions expire after five minutes. Request a fresh session to continue.</small></main></body></html>`,
			{ headers },
		);
	} catch (error) {
		const status =
			error instanceof RpcCallError && error.status >= 400 && error.status < 500
				? error.status
				: 503;
		return new Response(
			status === 503
				? "Console temporarily unavailable."
				: "Console access refused or expired.",
			{ status, headers },
		);
	}
}
