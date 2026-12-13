import { EmbeddedUsageAttributionSchema } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { EmbeddedCapabilityAdapter } from "@tedix/chat-transport/embedded-capability";
import type {
	EmbeddedArtifactPin,
	EmbeddedConversationCapabilitySnapshot,
} from "@tedix/chat-transport/embedded-contract";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { assertSignedPortableRouteCall } from "@tedix/auth/gateway-browser-token";
import { callRpc } from "@tedix/api-client/internal";
import { normalizeEmbeddedPageContext } from "./embedded-page-context";
import {
	EMBEDDED_TRANSCRIPT_LIMIT,
	projectEmbeddedTranscript,
} from "./embedded-transcript";
import { rankSignedPortableTools } from "./embedded-webmcp-discovery";
import { executeEmbeddedPortableTool } from "./embedded-portable-tool";
import { buildRunId } from "./ledger-mirror";
import { fetchIsolateDo, type ResolvedTedi } from "./isolate-health";
import {
	type EmbeddedClaims,
	embeddedApi,
	embeddedTurnText,
	embeddedTenantConstraint,
} from "./embedded-api";
import { authenticateEmbeddedCapability } from "./worker-auth";

/**
 * Per-isolate cache of the model roster an embedded session may route at.
 *
 * The roster is a projection of entitlement and tier policy, which move on
 * operator action rather than per turn, so a short TTL keeps the added read off
 * the turn path without letting a revoked model stay selectable for long. It is
 * a cache of an ALLOW-LIST: a stale entry can only keep a model selectable a
 * few seconds past its revocation, never admit one that was never allowed.
 */
const embeddedModelRosterCache = new Map<
	string,
	{ expiresAt: number; models: Map<string, { reasoning: boolean }> }
>();
const EMBEDDED_MODEL_ROSTER_TTL_MS = 60_000;

export function createEmbeddedCapabilityAdapter(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): EmbeddedCapabilityAdapter {
	const origin = request.headers.get("Origin") ?? "";
	const authenticate = (token: string) =>
		authenticateEmbeddedCapability(token, origin, env, tedi);
	const internalRequest = (
		path:
			| "/__internal/chat/stream"
			| "/__internal/chat/warm"
			| "/__internal/cancel"
			| "/__internal/page-tool/result"
			| "/__internal/messages/read",
		claims: EmbeddedClaims,
		init: RequestInit,
		runId?: string,
	) => {
		const target = new URL(request.url);
		target.pathname = path;
		if (runId) target.searchParams.set("run_id", runId);
		const headers = new Headers(init.headers);
		// Every operation verifies its session token before calling this, so
		// the hop to the DO's internal route is the edge's own trusted hop and
		// carries the marker the DO requires.
		headers.set("X-Service-Binding", "true");
		headers.set("X-Tedi-Id", tedi.id);
		if (tedi.orgId) headers.set("X-Tedi-Org-Id", tedi.orgId);
		headers.set("X-Tedi-Slug", tedi.slug);
		headers.set("X-Tedi-Auth-Subject", claims.sub);
		return fetchIsolateDo(env, tedi, new Request(target, { ...init, headers }));
	};
	const readConversationCapabilities = (
		claims: EmbeddedClaims,
	): Promise<EmbeddedConversationCapabilitySnapshot> => {
		if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
			throw new Error(
				"Embedded conversation capability authority is incomplete",
			);
		}
		return callRpc(
			"tedis/listEmbeddedConversationCapabilities",
			{ tediId: tedi.id, conversationId: claims.sessionKey },
			embeddedApi(env, tedi, claims, "apps:read"),
		);
	};
	const readConversationArtifactPins = (
		claims: EmbeddedClaims,
	): Promise<{ pins: EmbeddedArtifactPin[] }> => {
		if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
			throw new Error("Embedded artifact pin authority is incomplete");
		}
		return callRpc(
			"tedis/listEmbeddedConversationArtifactPins",
			{ tediId: tedi.id, conversationId: claims.sessionKey },
			embeddedApi(env, tedi, claims, "apps:read"),
		);
	};

	/**
	 * Resolve what a browser-supplied model choice is actually allowed to be.
	 *
	 * The picker's roster is advisory UI state; THIS is the gate. The ref is
	 * matched against the same `modelCatalog.list` projection that built the
	 * roster, scoped to this tedi, so a forged or stale ref resolves to the
	 * surface default rather than routing a turn at a model the organization's
	 * entitlement or tier policy denies. An effort is kept only for a model the
	 * catalog says can take one — `resolveFacetGeneration` rejects the pairing
	 * outright, and a rejected turn is a worse answer than a dropped knob.
	 *
	 * Fail-soft: if the projection cannot be read the choice is dropped and the
	 * turn runs on the surface default, because failing a turn over an optional
	 * preference is never the better trade.
	 */
	const resolveModelChoice = async (
		claims: EmbeddedClaims,
		requested: { modelRef?: string; reasoningEffort?: string },
	): Promise<{ modelRef?: string; reasoningEffort?: string }> => {
		if (!requested.modelRef) return {};
		if (!claims.hostUserId || !tedi.orgId) return {};
		try {
			const cached = embeddedModelRosterCache.get(tedi.id);
			let roster =
				cached && cached.expiresAt > Date.now() ? cached.models : null;
			if (!roster) {
				const projection = await callRpc<{
					models: Array<{ ref: string; reasoning: boolean; allowed: boolean }>;
				}>(
					"modelCatalog/list",
					{ tediId: tedi.id, includeDenied: false },
					embeddedApi(env, tedi, claims, "apps:read"),
				);
				roster = new Map(
					projection.models
						.filter((model) => model.allowed)
						.map((model) => [model.ref, { reasoning: model.reasoning }]),
				);
				embeddedModelRosterCache.set(tedi.id, {
					expiresAt: Date.now() + EMBEDDED_MODEL_ROSTER_TTL_MS,
					models: roster,
				});
			}
			const entry = roster.get(requested.modelRef);
			if (!entry) return {};
			return {
				modelRef: requested.modelRef,
				...(requested.reasoningEffort && entry.reasoning
					? { reasoningEffort: requested.reasoningEffort }
					: {}),
			};
		} catch (error) {
			console.warn(
				"[embedded-model-choice] roster unavailable; using surface default",
				{ exception: exceptionTopology(error) },
			);
			return {};
		}
	};

	return {
		observeStream: (timing) => {
			console.info("embedded.stream.timing", { tediId: tedi.id, ...timing });
		},
		readTranscript: async (token, signal) => {
			const { claims } = await authenticate(token);
			const response = await internalRequest(
				"/__internal/messages/read",
				claims,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						session_key: claims.sessionKey,
						limit: EMBEDDED_TRANSCRIPT_LIMIT,
					}),
					signal,
				},
			);
			if (!response.ok)
				throw new Error("Embedded conversation history unavailable");
			return projectEmbeddedTranscript(await response.json());
		},
		readCompletedTurn: async (token, input) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey) return null;
			const conversationId = buildTediConversationId({
				tediRef: tedi.slug || tedi.id,
				sessionKey: claims.sessionKey,
			});
			const read = (
				kind: "run.completed" | "message.completed",
				summary: boolean,
			) =>
				callRpc<{
					events: Array<{
						kind: string;
						runId?: string;
						conversationId?: string;
						payload?: Record<string, unknown>;
					}>;
				}>(
					"cognitiveRuntime/listEvents",
					{
						tediId: tedi.id,
						conversationId,
						runId: input.runId,
						kind,
						limit: 1,
						summary,
					},
					embeddedApi(env, tedi, claims, "tedis:read"),
				);
			const terminal = (await read("run.completed", true)).events[0];
			if (
				terminal?.kind !== "run.completed" ||
				terminal.runId !== input.runId ||
				terminal.conversationId !== conversationId
			)
				return null;
			const message = (await read("message.completed", false)).events[0];
			const payload = message?.payload;
			if (
				message?.kind !== "message.completed" ||
				message.runId !== input.runId ||
				message.conversationId !== conversationId ||
				payload?.role !== "assistant" ||
				typeof payload.content !== "string" ||
				!payload.content.trim()
			)
				return null;
			return { text: payload.content };
		},
		authorize: async (token) => {
			const { claims, origin: allowedOrigin } = await authenticate(token);
			if (!claims.hostUserId || !claims.hostOrganizationId) {
				throw new Error("Embedded host identity is incomplete");
			}
			// The panel is open and nothing has been typed yet. Resolve the tool
			// schemas now so the first question does not wait on a describe it
			// could have paid for during this gap. Deliberately NOT awaited: the
			// connection must not wait on the warm, and a warm that never lands
			// just means the turn describes inline exactly as it did before.
			const warmConstraint = embeddedTenantConstraint(claims, token);
			if (warmConstraint.tool_argument_constraints) {
				void internalRequest("/__internal/chat/warm", claims, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						session_key: claims.sessionKey,
						...warmConstraint,
					}),
				}).catch(() => {});
			}
			return {
				sessionKey: claims.sessionKey!,
				subject: claims.hostUserId,
				tenant: `${tedi.id}:${claims.hostOrganizationId}`,
				origin: allowedOrigin,
				expiresAt: claims.exp * 1000,
			};
		},
		stream: async (token, input) => {
			const { claims, origin: allowedOrigin } = await authenticate(token);
			const headers = new Headers();
			if (input.lastEventId) headers.set("Last-Event-ID", input.lastEventId);
			if (input.resume) {
				return internalRequest(
					"/__internal/chat/stream",
					claims,
					{
						method: "GET",
						headers,
						signal: input.signal,
					},
					input.runId,
				);
			}
			headers.set("Content-Type", "application/json");
			const tenantConstraint = embeddedTenantConstraint(claims, token);
			const modelChoice = await resolveModelChoice(claims, {
				...(input.modelRef ? { modelRef: input.modelRef } : {}),
				...(input.reasoningEffort
					? { reasoningEffort: input.reasoningEffort }
					: {}),
			});
			let conversationCapabilities: EmbeddedConversationCapabilitySnapshot["attached"] =
				[];
			let artifactPins: EmbeddedArtifactPin[] = [];
			try {
				const [capabilities, pins] = await Promise.all([
					readConversationCapabilities(claims),
					readConversationArtifactPins(claims),
				]);
				conversationCapabilities = capabilities.attached;
				artifactPins = pins.pins.filter((pin) => pin.state === "active");
			} catch (error) {
				console.error("[Embedded capabilities] Context read failed", {
					exception: exceptionTopology(error),
				});
			}
			const embeddedAttribution =
				claims.providerAppId && claims.hostUserId && claims.sessionKey
					? EmbeddedUsageAttributionSchema.safeParse({
							appId: claims.providerAppId,
							appName: claims.providerAppName ?? null,
							userId: /^[A-Za-z0-9_-]{1,200}$/.test(claims.hostUserId)
								? claims.hostUserId
								: await sha256Hex(
										JSON.stringify([
											claims.providerAppId,
											claims.hostOrganizationId,
											claims.hostUserId,
										]),
									),
							conversationId: buildTediConversationId({
								tediRef: tedi.slug || tedi.id,
								sessionKey: claims.sessionKey,
							}),
						}).data
					: undefined;
			return internalRequest("/__internal/chat/stream", claims, {
				method: "POST",
				headers,
				body: JSON.stringify({
					text: embeddedTurnText(
						input.text,
						input.pageContext,
						claims,
						conversationCapabilities,
						artifactPins,
						Boolean(input.pageTools?.length),
					),
					client_request_id: input.turnKey,
					...(input.pageTools?.length ? { page_tools: input.pageTools } : {}),
					session_key: claims.sessionKey,
					embedded_attribution: embeddedAttribution,
					// Host-scoped recall is not available: keep embedded context session-only.
					context_policy: "session_only",
					// Hourly ceilings the API signed into the session; the DO counts
					// them in its own storage so every session of one host shares them.
					embedded_quota: {
						origin: allowedOrigin,
						visitor_key: claims.hostUserId
							? `${claims.hostOrganizationId ?? ""}:${claims.hostUserId}`
							: claims.sessionKey,
						visitor_turns_per_hour: claims.visitorTurnsPerHour,
						origin_turns_per_hour: claims.originTurnsPerHour,
					},
					// A user's own pick wins, once the roster has confirmed the tedi may
					// route at it. With no pick, the session's signed default applies:
					// it is resolved from D1 config when the session is minted and is
					// checked against the same catalog, so an operator can still make
					// quick chat a cheap utility surface without this edge hardcoding a
					// model. The old pin named a Workers AI model the catalog denies
					// (`runtime_provider_unsupported`), so the default bypassed the very
					// policy the picker enforces. With neither, the tedi's own chat model
					// stands, which is what a third-party widget has always used.
					...(modelChoice.modelRef
						? { model_ref: modelChoice.modelRef }
						: claims.defaultModelRef
							? { model_ref: claims.defaultModelRef }
							: {}),
					...(modelChoice.reasoningEffort
						? { reasoning_effort: modelChoice.reasoningEffort }
						: {}),
					...tenantConstraint,
				}),
				signal: input.signal,
			});
		},
		cancel: async (token, turnKey, signal) => {
			const { claims } = await authenticate(token);
			const response = await internalRequest("/__internal/cancel", claims, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					client_request_id: turnKey,
					run_id: buildRunId(tedi.id, turnKey, "chat"),
				}),
				signal,
			});
			return response.json();
		},
		resolvePageTool: async (token, input, signal) => {
			const { claims } = await authenticate(token);
			const response = await internalRequest(
				"/__internal/page-tool/result",
				claims,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						run_id: input.runId,
						call_id: input.callId,
						result: input.result,
					}),
					signal,
				},
			);
			const body = (await response.json().catch(() => null)) as {
				accepted?: unknown;
			} | null;
			return { accepted: body?.accepted === true };
		},
		listApprovals: async (token) => {
			const { claims } = await authenticate(token);
			const result = await callRpc<{
				data: Array<{ tediId: string }>;
				pagination: unknown;
			}>(
				"tediApprovals/list",
				{ tediId: tedi.id, status: "pending", limit: 20 },
				embeddedApi(env, tedi, claims, "mcp:memory.read"),
			);
			return {
				...result,
				data: result.data.filter((item) => item.tediId === tedi.id),
			};
		},
		requestApproval: async (token, description) => {
			const { claims, origin: allowedOrigin } = await authenticate(token);
			return callRpc(
				"tediApprovals/create",
				{
					tediId: tedi.id,
					orgId: tedi.orgId,
					actionType: "embedded_user_confirmation",
					description,
					payload: {
						hostUserId: claims.hostUserId ?? claims.sub,
						hostOrganizationId: claims.hostOrganizationId ?? null,
						sessionKey: claims.sessionKey,
						origin: allowedOrigin,
					},
					ttlHours: 1,
				},
				embeddedApi(env, tedi, claims, "mcp:memory.admin"),
			);
		},
		resolveApproval: async (token, id, approved) => {
			const { claims } = await authenticate(token);
			const api = embeddedApi(
				env,
				tedi,
				claims,
				"mcp:memory.read mcp:memory.admin",
			);
			const approval = await callRpc<{ tediId: string }>(
				"tediApprovals/getById",
				{ id },
				api,
			);
			if (approval.tediId !== tedi.id) throw new Error("Approval not found");
			return callRpc(
				"tediApprovals/resolve",
				{ id, status: approved ? "approved" : "rejected" },
				api,
			);
		},
		pin: async (token, rawSummary, rawPageContext) => {
			const { claims } = await authenticate(token);
			const summary = rawSummary.trim().slice(0, 8_000);
			const pageContext = normalizeEmbeddedPageContext(rawPageContext);
			if (!summary || !pageContext) throw new Error("Invalid pin payload");
			if (
				!claims.hostUserId ||
				!/^[A-Za-z0-9_-]{4,128}$/.test(claims.hostUserId)
			) {
				throw new Error("Host user required");
			}
			const api = embeddedApi(env, tedi, claims, "apps:read apps:write");
			const organizationLabel = claims.hostOrganizationLabel?.trim() || "Tedi";
			const workspaceName = `${organizationLabel} Operations`;
			const briefTitle = `${organizationLabel} attention brief`;
			const listed = await callRpc<{
				items: Array<{ id: string; name: string; status: string }>;
			}>("osWorkspaces/workspaces/list", { status: "active", limit: 100 }, api);
			let workspace = listed.items.find((item) => item.name === workspaceName);
			if (!workspace) {
				workspace = (
					await callRpc<{
						workspace: { id: string; name: string; status: string };
					}>(
						"osWorkspaces/workspaces/create",
						{
							name: workspaceName,
							description: `Attention briefs saved explicitly from the ${organizationLabel} Tedi widget.`,
						},
						api,
					)
				).workspace;
			}
			const created = await callRpc<{ output: { id: string; title: string } }>(
				"osWorkspaces/outputs/create",
				{
					kind: "document",
					title: `${briefTitle} — ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
					workspaceId: workspace.id,
					content: {
						kind: "document",
						blocks: [
							{ type: "heading", level: 1, text: briefTitle },
							{ type: "paragraph", text: summary },
							{
								type: "paragraph",
								text: `Source page: ${pageContext.pathname}`,
							},
						],
					},
					note: `Pinned explicitly by the embedded ${organizationLabel} user.`,
				},
				api,
			);
			return { workspace, output: created.output };
		},
		listConversationCapabilities: async (token) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error(
					"Embedded conversation capability authority is incomplete",
				);
			}
			return readConversationCapabilities(claims);
		},
		attachConversationCapability: async (token, input) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error(
					"Embedded conversation capability authority is incomplete",
				);
			}
			return callRpc(
				"tedis/attachEmbeddedConversationCapability",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					capabilityId: input.capabilityId,
					replayName: input.replayName,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		detachConversationCapability: async (token, referenceId) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error(
					"Embedded conversation capability authority is incomplete",
				);
			}
			return callRpc(
				"tedis/detachEmbeddedConversationCapability",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					referenceId,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		listConversationArtifactPins: async (token) => {
			const { claims } = await authenticate(token);
			return readConversationArtifactPins(claims);
		},
		attachConversationArtifactPin: async (token, input) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error("Embedded artifact pin authority is incomplete");
			}
			return callRpc(
				"tedis/attachEmbeddedConversationArtifactPin",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					artifactId: input.artifactId,
					replayName: input.replayName,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		detachConversationArtifactPin: async (token, pinId) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error("Embedded artifact pin authority is incomplete");
			}
			return callRpc(
				"tedis/detachEmbeddedConversationArtifactPin",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					pinId,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		metrics: async (token, input) => {
			const { claims } = await authenticate(token);
			if (
				!claims.providerInstallationId ||
				!claims.providerAppId ||
				!claims.allowedOrigin ||
				!claims.hostOrganizationId ||
				!claims.hostUserId ||
				!claims.sessionKey ||
				!tedi.orgId
			) {
				throw new Error("Embedded telemetry authority is incomplete");
			}
			await callRpc(
				"analytics/trackEmbeddedWidgetLifecycle",
				{
					installationId: claims.providerInstallationId,
					providerAppId: claims.providerAppId,
					externalTenantId: claims.hostOrganizationId,
					allowedOrigin: claims.allowedOrigin,
					events: input.events,
				},
				embeddedApi(env, tedi, claims, "analytics:write"),
			);
		},
		callPortableTool: async (token, input, signal) => {
			const { claims } = await authenticate(token);
			if (
				!claims.hostOrganizationId ||
				!claims.hostUserId ||
				!claims.hostTenantArgument ||
				!claims.hostTenantNamespace ||
				!claims.sessionKey ||
				!claims.portableWebMcpCallables?.includes(input.callable) ||
				!tedi.orgId
			) {
				throw new Error("Portable WebMCP authority is incomplete");
			}
			if (claims.portableRoute) {
				assertSignedPortableRouteCall(
					claims.portableRoute,
					input.callable,
					input.args,
				);
			}
			return executeEmbeddedPortableTool({
				embeddedSessionToken: claims.hostDelegation ? token : undefined,
				env,
				tediId: tedi.id,
				orgId: tedi.orgId,
				authority: {
					hostOrganizationId: claims.hostOrganizationId,
					hostUserId: claims.hostUserId,
					...(claims.hostUserLabel
						? { hostUserLabel: claims.hostUserLabel }
						: {}),
					...(claims.hostRole ? { hostRole: claims.hostRole } : {}),
					hostTenantArgument: claims.hostTenantArgument,
					hostTenantNamespace: claims.hostTenantNamespace,
					sessionKey: claims.sessionKey,
					allowedCallables: claims.portableWebMcpCallables,
				},
				callable: input.callable,
				args: input.args,
				signal,
			});
		},
		rankPortableTools: async (token, input, signal) => {
			const { claims } = await authenticate(token);
			if (
				!claims.providerInstallationId ||
				!claims.hostOrganizationId ||
				!claims.hostUserId ||
				!claims.sessionKey ||
				!claims.portableWebMcpCallables ||
				!tedi.orgId
			)
				throw new Error("Portable WebMCP authority is incomplete");
			if (signal.aborted) return { rankedIds: null, receipt: null };
			const signedCallables = claims.portableRoute
				? claims.portableWebMcpCallables.filter((name) =>
						Object.hasOwn(claims.portableRoute!.bindings, name),
					)
				: claims.portableWebMcpCallables;
			return rankSignedPortableTools({
				query: input.query,
				callables: input.callables,
				signedCallables,
				rank: (request) =>
					callRpc(
						"cognitiveRuntime/rankDiscovery",
						request,
						embeddedApi(env, tedi, claims, "apps:read"),
					),
			});
		},
		runId: (turnKey) => buildRunId(tedi.id, turnKey, "chat"),
	};
}
