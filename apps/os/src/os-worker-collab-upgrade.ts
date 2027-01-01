import {
	LOCAL_DEMO_ORGANIZATION_ID,
	LOCAL_DEMO_USER_ID,
	LOCAL_DEMO_USER_NAME,
} from "@tedix/auth/local-demo";
import type { DocumentRoomScope, TaskRoomScope } from "./collab/collab-access";
import { readSessionAccess } from "./collab/collab-room-auth";
import { TASK_DETAILS_ROOM_KEY } from "./collab/protocol";
import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import type { resolveOsTenant } from "@/shared/os-tenant";
import { applyInboundTrustHeaderHygiene } from "@tedix/worker-kit/request-auth";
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
import { refuse } from "./os-worker-responses";
import {
	COLLAB_VERIFIED_SESSION_HEADER,
	isLocalDemoOrigin,
} from "./os-worker-sessions";
import type { WorkspacePresenceIdentity } from "./os-worker-upgrades";
import type { OsRouterEnv } from "./worker";

type CollabGadgetDetail = { gadget: { workspaceId: string } };

type CollabOutputDetail = {
	output: { workspaceId: string | null };
	suggestionAuthorName?: string;
};

/** HTTP header values need an ASCII representation of names from JSON. */
function headerJson(value: object): string {
	return JSON.stringify(value).replace(
		/[^\u0020-\u007e]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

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
	hostOrganizationId: string | null = null,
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
	let document: DocumentRoomScope | undefined;
	let task: TaskRoomScope | undefined;
	let workspacePresence: WorkspacePresenceIdentity | null = null;
	let suggestionAuthorName: string | undefined;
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
		if (workItemId && docKey === TASK_DETAILS_ROOM_KEY) {
			const organizationId = localDemo
				? LOCAL_DEMO_ORGANIZATION_ID
				: hostOrganizationId;
			const origin = request.headers.get("Origin");
			if (!organizationId || (origin && origin !== url.origin))
				throw new CollabAccessDenied("Malformed task presence scope");
			task = { organizationId, workItemId };
		} else if (workScoped) {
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
		} else if (kind === "doc-live") {
			const organizationId = localDemo
				? LOCAL_DEMO_ORGANIZATION_ID
				: hostOrganizationId;
			const origin = request.headers.get("Origin");
			if (
				!organizationId ||
				(origin && origin !== url.origin) ||
				!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
					documentId,
				)
			)
				throw new CollabAccessDenied("Malformed live document scope");
			document = { organizationId, outputId: documentId };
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
				{ outputId: documentId, includeSuggestionAuthorName: true },
				rpcOptions,
			);
			if (detail.output.workspaceId !== workspaceId) {
				throw new CollabAccessDenied("Output workspace mismatch");
			}
			suggestionAuthorName = detail.suggestionAuthorName;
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
	let collabUserId: string | null =
		localDemo && (document || task) ? LOCAL_DEMO_USER_ID : null;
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
						workspacePresence || document || task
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
	let presence =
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
		(task && (!collabUserId || presence.kind !== "human")) ||
		(repositoryCandidate && !collabUserId) ||
		(appDraft && !localDemo && !collabUserId)
	) {
		// Do not surface the distinction to the caller: it would reveal whether a
		// document exists. The server log retains the operational cause without
		// recording a credential, document id, or identity payload.
		console.warn("Collab upgrade refused: presence verification failed");
		return refuse(403, "Collaboration identity is unavailable.");
	}
	if (task) {
		if (!collabUserId) return refuse(403, "Task edit access required.");
		try {
			const { roles, names } = await readSessionAccess(env.API_SERVICE, {
				task,
				userIds: [collabUserId],
				includeNames: true,
			});
			if (roles[collabUserId] !== "build")
				return refuse(403, "Task edit access required.");
			const name = names[collabUserId];
			presence = {
				...presence,
				displayName:
					typeof name === "string" &&
					name.length <= 100 &&
					name.trim() &&
					!name.includes("@")
						? name.trim()
						: presence.displayName,
				role: "build",
			};
		} catch {
			return refuse(503, "Tedix is busy. Live editing will reconnect.");
		}
	}
	if (document) {
		if (!collabUserId)
			return refuse(403, "Collaboration identity is unavailable.");
		try {
			const { roles, names } = await readSessionAccess(env.API_SERVICE, {
				workspaceId,
				document,
				userIds: [collabUserId],
				includeNames: true,
			});
			if (roles[collabUserId] !== "build")
				return refuse(403, "Document edit access required.");
			const name = names[collabUserId];
			presence = {
				...presence,
				displayName:
					typeof name === "string" &&
					name.length <= 100 &&
					name.trim() &&
					!name.includes("@")
						? name.trim()
						: localDemo
							? LOCAL_DEMO_USER_NAME
							: presence.displayName,
				role: "build",
			};
		} catch {
			return refuse(503, "Tedix is busy. Live editing will reconnect.");
		}
	}
	const tenantScope = tenant.kind === "tenant" ? tenant.slug : "local";
	const roomName = task
		? JSON.stringify(["task", task.organizationId, task.workItemId])
		: repositoryCandidate
			? repositoryCandidate.roomName
			: appDraft
				? appDraftRoomName({
						tenantSlug: tenantScope,
						workspaceId,
						...appDraft,
					})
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
	headers.set(COLLAB_PRESENCE_HEADER, headerJson(presence));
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
			headerJson({
				workspaceId: task?.workItemId ?? workspaceId,
				userId: collabUserId,
				...(task ? { task } : {}),
				...(suggestionAuthorName ? { suggestionAuthorName } : {}),
				...(appDraft ? { appDraft } : {}),
				...(document
					? { document, suggestionAuthorName: presence.displayName }
					: {}),
				role: workspacePresence?.role === "use" ? "use" : "build",
			}),
		);
	}
	return room.fetch(new Request(request, { headers }));
}
