import type { resolveOsTenant } from "@/shared/os-tenant";
import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { OS_WORKSPACE_INSPECTION_HEADER } from "@tedix/api-contract/schemas/os-workspace-inspections";
import { LOCAL_DEMO_ORGANIZATION_ID } from "@tedix/auth/local-demo";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import {
	durableObjectStubByName,
	workspaceObjectName,
} from "@tedix/worker-kit/durable-objects";
import { withSecurityHeaders, refuse } from "./os-worker-responses";
import { isLocalDemoOrigin } from "./os-worker-sessions";
import {
	type TenantResolver,
	resolveWithCache,
	tenantResolutionUnavailable,
} from "./os-worker-tenant-resolution";
import type { OsRouterEnv } from "./worker";

export type WorkspacePresenceIdentity = {
	workspaceId: string;
	displayName: string;
	/** `inspect` only on the chat socket, whose object then refuses every write. */
	role: "owner" | "build" | "use" | "inspect";
	/** The signed-in person's id, once the presence read returns it. */
	userId?: string;
};

/** The mock workspace object `apps/os/dev/mock-workspace-object.ts` listens here. */
const LOCAL_WORKSPACE_OBJECT_URL = "http://localhost:8793";
/** Scope and identity the OS Worker asserts to the workspace object after authorizing the caller. */
const WORKSPACE_ORG_HEADER = "X-Workspace-Org";
const WORKSPACE_ID_HEADER = "X-Workspace-Id";
const WORKSPACE_CHAT_PERSON_HEADER = "X-Tedix-Person";
const WORKSPACE_ACTOR_HEADER = "X-Workspace-Actor-Id";
const WORKSPACE_CHAT_ROLE_HEADER = "X-Tedix-Workspace-Role";

/**
 * Workspace chat socket: `/workspace/{workspaceId}/chat` upgrades straight into
 * the workspace object, which runs the agent loop and streams its ledger.
 *
 * Authorization happens HERE, per connection, exactly as for `/collab`: the
 * caller's own credentials must pass the workspace presence read through
 * apps/api before the socket reaches the object. The object then trusts the
 * identity headers this Worker sets; a browser can never reach the binding.
 */
export async function handleWorkspaceChatUpgrade(
	request: Request,
	env: OsRouterEnv,
	workspaceId: string,
	tenant: ReturnType<typeof resolveOsTenant>,
	hostTenantId: string | null,
	organizationId: string | null,
	after: string | null,
	/** The chat the page opens, sent with the socket; empty for the list alone. */
	conversation: string | null,
	resolver: TenantResolver,
	tenantMs: number,
	/** An organization admin's read-only inspection; the API decides whether it holds. */
	inspect = false,
): Promise<Response> {
	const localDemo = isLocalDemoOrigin(request, env);
	if (tenant.kind !== "tenant" && !localDemo) {
		return refuse(404, "Workspace chat is only served on tenant hosts.");
	}
	if (!/^[0-9a-f-]{36}$/i.test(workspaceId) && !localDemo) {
		return refuse(404, "Malformed workspace chat path.");
	}
	const { WORKSPACE: workspaces, WORKSPACE_JURISDICTION: jurisdiction } = env;
	// Without its jurisdiction, the same name addresses a different, empty object.
	const available =
		(workspaces ? jurisdiction !== undefined : localDemo) &&
		Boolean(env.API_SERVICE);
	// A plain GET is the browser's probe: a socket that fails before it opens
	// cannot tell "the object is away" from "this origin has no object lane",
	// and the pane says something different for each.
	const url = new URL(request.url);
	const search = url.searchParams.get("search");
	const older =
		url.searchParams.has("before") ||
		url.searchParams.has("sideChatParentId") ||
		url.searchParams.has("exists");
	const changeChat = request.method === "POST";
	if (changeChat) {
		if (inspect || request.headers.get("Origin") !== url.origin)
			return refuse(403, "Conversation actions must come from this site.");
		if (
			request.headers.get("Content-Type")?.split(";")[0] !== "application/json"
		)
			return refuse(415, "Expected a JSON conversation action.");
	} else if (request.method !== "GET") {
		return refuse(405, "Expected GET or POST.");
	}
	if (
		!changeChat &&
		search === null &&
		!older &&
		request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
	) {
		return withSecurityHeaders(
			new Response(JSON.stringify({ available }), {
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			}),
		);
	}
	if (!available || !env.API_SERVICE) {
		return refuse(503, "Workspace chat is unavailable on this origin.");
	}
	if (!organizationId && localDemo) {
		if (tenant.kind === "local" && tenant.slug) {
			const resolution = await resolveWithCache(env, tenant.slug, resolver);
			if (resolution === "unavailable")
				return tenantResolutionUnavailable(request);
			organizationId = resolution.organizationId ?? null;
		} else {
			organizationId = LOCAL_DEMO_ORGANIZATION_ID;
		}
	}
	if (!organizationId) {
		return refuse(503, "Organization is unavailable.");
	}
	const upstream = workspaces
		? {
				fetch: serviceBindingFetch(
					durableObjectStubByName(
						workspaces,
						{ DO_JURISDICTION: jurisdiction },
						workspaceObjectName(organizationId, workspaceId),
					),
				),
				base: "https://workspace.internal",
			}
		: {
				fetch: globalThis.fetch.bind(globalThis),
				base: LOCAL_WORKSPACE_OBJECT_URL,
			};
	const apiHeaders: Record<string, string> = {};
	const authorization = request.headers.get("Authorization");
	const cookie = request.headers.get("Cookie");
	if (authorization) apiHeaders.Authorization = authorization;
	if (cookie) apiHeaders.Cookie = cookie;
	if (hostTenantId) apiHeaders["X-Tedix-Tenant-Id"] = hostTenantId;
	if (inspect) apiHeaders[OS_WORKSPACE_INSPECTION_HEADER] = workspaceId;
	let presence: WorkspacePresenceIdentity;
	const presenceStartedAt = performance.now();
	try {
		presence = await callRpc<WorkspacePresenceIdentity>(
			"osCollaborators/presence",
			{ workspaceId },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: apiHeaders,
				timeoutMs: 5_000,
			},
		);
	} catch (error) {
		if (!localDemo) {
			if (
				error instanceof RpcCallError &&
				[401, 403, 404].includes(error.status)
			)
				return refuse(403, "You do not have access to this workspace.");
			return refuse(
				503,
				"Tedix is busy. Workspace chat will try to reconnect.",
			);
		}
		presence = { workspaceId, displayName: "Local owner", role: "owner" };
	}
	if (presence.workspaceId !== workspaceId)
		return refuse(403, "You do not have access to this workspace.");
	if (presence.role === "use" || (changeChat && presence.role === "inspect")) {
		return refuse(403, "Workspace chat requires build access.");
	}
	const headers = new Headers();
	for (const name of [
		"Upgrade",
		"Connection",
		"Sec-WebSocket-Key",
		"Sec-WebSocket-Version",
		"Sec-WebSocket-Protocol",
		"Sec-WebSocket-Extensions",
	]) {
		const value = request.headers.get(name);
		if (value) headers.set(name, value);
	}
	headers.set(WORKSPACE_CHAT_PERSON_HEADER, presence.displayName);
	headers.set(WORKSPACE_CHAT_ROLE_HEADER, presence.role);
	headers.set(WORKSPACE_ID_HEADER, workspaceId);
	// The object writes turns under this actor; it never sees a credential.
	if (presence.userId) headers.set(WORKSPACE_ACTOR_HEADER, presence.userId);
	headers.set(WORKSPACE_ORG_HEADER, organizationId);
	if (changeChat) {
		const body = await readTextCapped(request, 4096);
		if (body === null) return refuse(413, "Conversation action is too large.");
		headers.set("Content-Type", "application/json");
		return withSecurityHeaders(
			await upstream.fetch(
				`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/chat-actions`,
				{ headers, method: "POST", body },
			),
		);
	}
	if (search !== null) {
		if (search.length > 200)
			return refuse(400, "Search for up to 200 characters.");
		const query = new URLSearchParams({ search });
		for (const key of ["answerTedi", "createdFrom", "createdBefore"]) {
			const value = url.searchParams.get(key);
			if (value !== null) query.set(key, value);
		}
		return upstream.fetch(
			`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/search?${query}`,
			{ headers, method: "GET" },
		);
	}
	if (older) {
		return upstream.fetch(
			`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/conversations${url.search}`,
			{ headers, method: "GET" },
		);
	}
	// The object replays every event after this cursor, then streams live.
	const query =
		after && /^\d+$/.test(after)
			? `?after=${after}`
			: conversation !== null && /^[A-Za-z0-9_-]{0,48}$/.test(conversation)
				? `?conversation=${conversation}`
				: "";
	const upstreamStartedAt = performance.now();
	const response = await upstream.fetch(
		`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/subscribe${query}`,
		{ headers, method: "GET" },
	);
	console.info({
		event: "workspace_chat_upgrade_timing",
		status: response.status,
		tenantMs: Math.round(tenantMs),
		presenceMs: Math.round(upstreamStartedAt - presenceStartedAt),
		upstreamMs: Math.round(performance.now() - upstreamStartedAt),
	});
	return response;
}
