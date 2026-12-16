import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { OS_WORKSPACE_INSPECTION_HEADER } from "@tedix/api-contract/schemas/os-workspace-inspections";
import { LOCAL_DEMO_ORGANIZATION_ID } from "@tedix/auth/local-demo";
import type { resolveOsTenant } from "@/shared/os-tenant";
import { applyInboundTrustHeaderHygiene } from "@tedix/worker-kit/request-auth";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import { COLLAB_PRESENCE_HEADER } from "./collab/presence";
import {
	RepositoryCandidateDescriptorSchema,
	type RepositoryCandidateDescriptor,
} from "@tedix/api-contract/schemas/repository-candidate";
import {
	repositoryCandidateDocKey,
	repositoryCandidateRoomName,
} from "@tedix/api-contract/utils/repository-candidate";
import { appDraftRoomName } from "@tedix/api-contract/utils/app-draft-room";
import {
	authenticateCollabPresence,
	isPlaceholderPresenceName,
	localCollabPresence,
} from "./collab/worker-presence";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	type TenantResolver,
	resolveWithCache,
	tenantResolutionUnavailable,
} from "./os-worker-tenant-resolution";
import { withSecurityHeaders, refuse } from "./os-worker-responses";
import {
	COLLAB_VERIFIED_SESSION_HEADER,
	isLocalDemoOrigin,
} from "./os-worker-sessions";
import type { OsRouterEnv } from "./worker";

type CollabGadgetDetail = { gadget: { workspaceId: string } };

type CollabOutputDetail = { output: { workspaceId: string | null } };

type WorkspacePresenceIdentity = {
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
 * Longer than the API's own 5 s identity read, so the last-known identity it
 * serves when that read times out still reaches this upgrade.
 */
const COLLAB_AUTHORIZATION_TIMEOUT_MS = 8_000;

/** The API answered, and the answer does not admit this room. */
class CollabAccessDenied extends Error {}

function isTransientAuthorizationFailure(error: unknown): boolean {
	if (error instanceof RpcCallError)
		return error.status === 408 || error.status === 429 || error.status >= 500;
	// Timeouts and transport failures never reached an access decision.
	return !(error instanceof CollabAccessDenied);
}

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
	const upstream = env.WORKSPACE_RUNTIME
		? {
				fetch: serviceBindingFetch(env.WORKSPACE_RUNTIME),
				base: "https://workspace.internal",
			}
		: localDemo
			? {
					fetch: globalThis.fetch.bind(globalThis),
					base: LOCAL_WORKSPACE_OBJECT_URL,
				}
			: null;
	const available = upstream !== null && Boolean(env.API_SERVICE);
	// A plain GET is the browser's probe: a socket that fails before it opens
	// cannot tell "the object is away" from "this origin has no object lane",
	// and the pane says something different for each.
	const url = new URL(request.url);
	const search = url.searchParams.get("search");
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
	if (!upstream || !env.API_SERVICE) {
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
	if (organizationId) headers.set(WORKSPACE_ORG_HEADER, organizationId);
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
		if (!search.trim() || search.length > 200)
			return refuse(400, "Search for up to 200 characters.");
		return upstream.fetch(
			`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/search?search=${encodeURIComponent(search)}`,
			{ headers, method: "GET" },
		);
	}
	// The object replays every event after this cursor, then streams live.
	const query = after && /^\d+$/.test(after) ? `?after=${after}` : "";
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

/**
 * Collaborative-editing socket: `/collab/{workspaceId}/{docKey}` on a tenant
 * host upgrades into the workspace's CollabRoom Durable Object.
 *
 * The room holds LIVE SESSION STATE ONLY (an OT change stream plus presence) —
 * canonical truth stays in D1 behind apps/api's CAS revision contracts, and the
 * DO never sees a credential. Authorization happens HERE, per connection: the
 * caller's own forwarded credentials must read the document through apps/api
 * (the sole authority) before the socket reaches the room. The hostname slug
 * only namespaces the room id; it grants nothing.
 *
 * Workspace rooms use a document read as the authorization probe and accept
 * the client's initial seed. Work candidates use `/collab/work/{workId}/{docKey}`:
 * the API's bounded candidate read supplies the exact server-reserved descriptor,
 * while only the admitted executor can hydrate its immutable source base. Browser
 * seeds and canonical changes never replace a Work candidate's server-owned base.
 */
export async function handleCollabUpgrade(
	request: Request,
	env: OsRouterEnv,
	url: URL,
	tenant: ReturnType<typeof resolveOsTenant>,
	hostTenantId: string | null = null,
): Promise<Response> {
	const localDemo = isLocalDemoOrigin(request, env);
	if (tenant.kind !== "tenant" && !localDemo) {
		return refuse(404, "Collaboration is only served on tenant hosts.");
	}
	if (!env.COLLAB_ROOM || !env.API_SERVICE) {
		return refuse(503, "Collaboration is unavailable on this origin.");
	}
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return refuse(426, "Expected a WebSocket upgrade.");
	}
	const segments = url.pathname.split("/").filter(Boolean);
	const workScoped = segments[1] === "work";
	const workItemId = workScoped ? segments[2] : undefined;
	const workspaceId = workScoped ? "" : (segments[1] ?? "");
	const rawDocKey = segments[workScoped ? 3 : 2];
	const docKey = rawDocKey ? decodeURIComponent(rawDocKey) : "";
	if (
		(workScoped
			? !workItemId || segments.length !== 4
			: !workspaceId || segments.length !== 3) ||
		!docKey
	) {
		return refuse(404, "Malformed collaboration room path.");
	}
	// The caller's OWN credentials authenticate this read — never a
	// service-binding claim, which would swap the auth mode and evaluate
	// the call without the user's org context (the /api proxy sets no such
	// header either). Reading the selected document proves its exact
	// workspace membership. The workspace-wide room instead keeps only the
	// collaborator endpoint's allowlisted name and effective role.
	const apiHeaders: Record<string, string> = {};
	const authorization = request.headers.get("Authorization");
	const apiKey = request.headers.get("X-API-Key");
	const cookie = request.headers.get("Cookie");
	if (authorization) apiHeaders.Authorization = authorization;
	if (apiKey) apiHeaders["X-API-Key"] = apiKey;
	if (cookie) apiHeaders.Cookie = cookie;
	if (hostTenantId) apiHeaders["X-Tedix-Tenant-Id"] = hostTenantId;
	const rpcOptions = {
		apiUrl: "https://api",
		fetch: serviceBindingFetch(env.API_SERVICE),
		headers: apiHeaders,
		timeoutMs: COLLAB_AUTHORIZATION_TIMEOUT_MS,
	};
	let workspacePresence: WorkspacePresenceIdentity | null = null;
	let repositoryCandidate: RepositoryCandidateDescriptor | undefined;
	let appDraft:
		| { gadgetId: string; proposalId: string; baseRevisionId: string }
		| undefined;
	try {
		const separator = docKey.indexOf(":");
		const kind = separator > 0 ? docKey.slice(0, separator) : "";
		const documentId = separator > 0 ? docKey.slice(separator + 1) : "";
		if (!documentId)
			throw new CollabAccessDenied("Malformed collaboration document key");
		// `app:<gadgetId>` is a runtime app's own room (who is using it, and its
		// live updates); it is admitted by the same read as the app's manifest.
		if (workScoped) {
			const [candidateWorkId, attemptId] = documentId.split(":");
			if (
				localDemo ||
				kind !== "repo-candidate" ||
				candidateWorkId !== workItemId ||
				!attemptId
			)
				throw new CollabAccessDenied("Malformed Work candidate key");
			const result = await callRpc<{
				descriptor: unknown;
				state: { sealed: boolean };
			}>(
				"workItems/readRepositoryCandidate",
				{ id: workItemId, attemptId },
				rpcOptions,
			);
			const organization = await callRpc<{ organization: { id: string } }>(
				"userSettings/getContext",
				{},
				rpcOptions,
			);
			const parsed = RepositoryCandidateDescriptorSchema.safeParse(
				result.descriptor,
			);
			if (!parsed.success)
				throw new CollabAccessDenied("Malformed repository candidate");
			const descriptor = parsed.data;
			if (
				result.state.sealed ||
				descriptor.workItemId !== workItemId ||
				descriptor.organizationId !== organization.organization.id ||
				descriptor.docKey !== docKey ||
				descriptor.docKey !== repositoryCandidateDocKey(descriptor) ||
				descriptor.roomName !== repositoryCandidateRoomName(descriptor)
			)
				throw new CollabAccessDenied("Repository candidate scope changed");
			repositoryCandidate = descriptor;
		} else if (kind === "workspace" && documentId === workspaceId) {
			workspacePresence = await callRpc<WorkspacePresenceIdentity>(
				"osCollaborators/presence",
				{ workspaceId },
				rpcOptions,
			);
			if (workspacePresence.workspaceId !== workspaceId) {
				throw new CollabAccessDenied("Workspace presence mismatch");
			}
		} else if (kind === "app-draft") {
			const [gadgetId, proposalId, baseRevisionId, extra] =
				documentId.split(":");
			if (!gadgetId || !proposalId || !baseRevisionId || extra !== undefined)
				throw new CollabAccessDenied("Malformed app draft key");
			const draft = await callRpc<{ role: string; revisionId: string }>(
				"osAppRuntime/draft",
				{ workspaceId, gadgetId, proposalId },
				rpcOptions,
			);
			if (draft.role !== "build" || draft.revisionId !== baseRevisionId)
				throw new CollabAccessDenied("App draft base or access changed");
			appDraft = { gadgetId, proposalId, baseRevisionId };
		} else if (kind === "gadget" || kind === "app") {
			const detail = await callRpc<CollabGadgetDetail>(
				"osWorkspaces/gadgets/get",
				{ workspaceId, gadgetId: documentId },
				rpcOptions,
			);
			if (detail.gadget.workspaceId !== workspaceId) {
				throw new CollabAccessDenied("App workspace mismatch");
			}
		} else if (kind === "output") {
			const detail = await callRpc<CollabOutputDetail>(
				"osWorkspaces/outputs/get",
				{ outputId: documentId },
				rpcOptions,
			);
			if (detail.output.workspaceId !== workspaceId) {
				throw new CollabAccessDenied("Output workspace mismatch");
			}
		} else {
			throw new CollabAccessDenied("Unsupported collaboration document kind");
		}
	} catch (error) {
		// A slow or unavailable API says nothing about access: the socket's
		// reconnect ladder retries it instead of showing a refusal.
		if (isTransientAuthorizationFailure(error)) {
			console.warn(
				"Collab upgrade deferred: document authorization unavailable",
			);
			return refuse(503, "Tedix is busy. Live editing will reconnect.");
		}
		// Unauthorized, foreign-org, and not-found all collapse to one refusal:
		// room existence must not leak across organizations.
		console.warn("Collab upgrade refused: document authorization failed");
		return refuse(403, "You do not have access to this workspace.");
	}
	let collabUserId: string | null = null;
	const authenticatedPresence = localDemo
		? await localCollabPresence("local")
		: env.DESCOPE_PROJECT_ID
			? hostTenantId
				? await authenticateCollabPresence(
						request,
						env.DESCOPE_PROJECT_ID,
						hostTenantId,
						undefined,
						request.headers.get(COLLAB_VERIFIED_SESSION_HEADER) ?? undefined,
						workspacePresence
							? undefined
							: async (subject) => {
									const context = await callRpc<{
										organization: { id: string };
									}>("userSettings/getContext", {}, rpcOptions);
									const members = await callRpc<{
										data: { descopeUserId: string; name: string | null }[];
									}>(
										"members/listMembers",
										{
											organizationId: context.organization.id,
											limit: 100,
											offset: 0,
										},
										rpcOptions,
									);
									return (
										members.data.find(
											(member) => member.descopeUserId === subject,
										)?.name ?? null
									);
								},
						workspacePresence !== null ||
							appDraft !== undefined ||
							repositoryCandidate !== undefined,
						(subject) => {
							collabUserId = subject;
						},
					)
				: null
			: await localCollabPresence(
					tenant.kind === "tenant" ? tenant.slug : "local",
				);
	const presence =
		authenticatedPresence && workspacePresence
			? {
					...authenticatedPresence,
					// The workspace's own answer, unless it only has a placeholder
					// and the sign-in carries the person's name.
					displayName: isPlaceholderPresenceName(workspacePresence.displayName)
						? authenticatedPresence.displayName
						: workspacePresence.displayName,
					role: workspacePresence.role,
				}
			: authenticatedPresence;
	if (
		!presence ||
		(repositoryCandidate && !collabUserId) ||
		(appDraft && !localDemo && !collabUserId)
	) {
		// Do not surface the distinction to the caller: it would reveal whether a
		// document exists. The server log retains the operational cause without
		// recording a credential, document id, or identity payload.
		console.warn("Collab upgrade refused: presence verification failed");
		return refuse(403, "Collaboration identity is unavailable.");
	}
	const tenantScope = tenant.kind === "tenant" ? tenant.slug : "local";
	const roomName = repositoryCandidate
		? repositoryCandidate.roomName
		: appDraft
			? appDraftRoomName({ tenantSlug: tenantScope, workspaceId, ...appDraft })
			: `${tenantScope}:${workspaceId}:${docKey}`;
	const room = durableObjectStubByName(env.COLLAB_ROOM, env, roomName);
	// Credentials stop at this Worker. The DO receives only a strict, verified,
	// privacy-safe presence projection over the internal namespace binding.
	const headers = new Headers(request.headers);
	headers.delete("Authorization");
	headers.delete("Cookie");
	headers.delete("X-API-Key");
	headers.delete(COLLAB_VERIFIED_SESSION_HEADER);
	// Strip every client-suppliable internal-trust marker (this is public
	// browser ingress) so no forged identity/authority header reaches the room.
	applyInboundTrustHeaderHygiene(headers, false);
	headers.delete(COLLAB_PRESENCE_HEADER);
	headers.set(COLLAB_PRESENCE_HEADER, JSON.stringify(presence));
	headers.delete("X-Tedix-Collab-Access");
	headers.delete("X-Tedix-Repository-Candidate-Access");
	if (repositoryCandidate && collabUserId) {
		headers.set(
			"X-Tedix-Repository-Candidate-Access",
			JSON.stringify({ descriptor: repositoryCandidate, userId: collabUserId }),
		);
	} else if (collabUserId) {
		headers.set(
			"X-Tedix-Collab-Access",
			JSON.stringify({
				workspaceId,
				userId: collabUserId,
				...(appDraft ? { appDraft } : {}),
				role: workspacePresence?.role === "use" ? "use" : "build",
			}),
		);
	}
	return room.fetch(new Request(request, { headers }));
}
