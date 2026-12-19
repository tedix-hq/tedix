import { EmbeddedUsageAttributionSchema } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { EmbeddedCapabilityAdapter } from "@tedix/chat-transport/embedded-capability";
import type {
	EmbeddedArtifactPin,
	EmbeddedConversationCapabilitySnapshot,
} from "@tedix/chat-transport/embedded-contract";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { callRpc } from "@tedix/api-client/internal";
import { createEmbeddedToolOperations } from "./embedded-capability-tools";
import { createEmbeddedConversationAttachments } from "./embedded-conversation-attachments";
import { resolveEmbeddedModelChoice } from "./embedded-model-choice";
import { normalizeEmbeddedPageContext } from "./embedded-page-context";
import {
	EMBEDDED_TRANSCRIPT_LIMIT,
	projectEmbeddedTranscript,
} from "./embedded-transcript";
import { buildRunId } from "./ledger-turn-identity";
import { fetchIsolateDo, type ResolvedTedi } from "./isolate-health";
import {
	type EmbeddedClaims,
	embeddedApi,
	embeddedTurnText,
	embeddedTenantConstraint,
} from "./embedded-api";
import { authenticateEmbeddedCapability } from "./worker-auth";

const EMBEDDED_APPROVAL_ACTION = "embedded_user_confirmation";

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
	const {
		operations: conversationAttachmentOperations,
		readConversationCapabilities,
		readConversationArtifactPins,
	} = createEmbeddedConversationAttachments(env, tedi, authenticate);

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
				sessionKey: claims.sessionKey,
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
			const modelChoice = await resolveEmbeddedModelChoice(env, tedi, claims, {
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
				claims.providerAppId && claims.hostUserId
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
			if (!response.ok) {
				throw new Error("Embedded cancel failed");
			}
			return response.json().catch(() => {
				throw new Error("Embedded cancel failed");
			});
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
			const limit = 20;
			const result = await callRpc<{ data: ApprovalRequest[] }>(
				"tediApprovals/list",
				{
					tediId: tedi.id,
					actionType: EMBEDDED_APPROVAL_ACTION,
					status: "pending",
					limit,
				},
				embeddedApi(env, tedi, claims, "mcp:memory.read"),
			);
			const data = result.data
				.filter(
					({ tediId, actionType, payload }) =>
						tediId === tedi.id &&
						actionType === EMBEDDED_APPROVAL_ACTION &&
						payload?.sessionKey === claims.sessionKey &&
						payload?.hostUserId === (claims.hostUserId ?? claims.sub) &&
						payload?.hostOrganizationId === (claims.hostOrganizationId ?? null),
				)
				.map(({ payload: _payload, ...approval }) => approval);
			return {
				data,
				pagination: { limit, offset: 0, total: data.length, hasMore: false },
			};
		},
		requestApproval: async (token, description) => {
			const { claims, origin: allowedOrigin } = await authenticate(token);
			return callRpc(
				"tediApprovals/create",
				{
					tediId: tedi.id,
					orgId: tedi.orgId,
					actionType: EMBEDDED_APPROVAL_ACTION,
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
			const approval = await callRpc<{
				tediId: string;
				actionType: string;
				payload: unknown;
			}>("tediApprovals/getById", { id }, api);
			// A visitor may decide only the confirmation its own session asked
			// for; another visitor's token on the same tedi must not see it.
			const payload = approval.payload as { sessionKey?: unknown } | null;
			if (
				approval.tediId !== tedi.id ||
				approval.actionType !== "embedded_user_confirmation" ||
				!claims.sessionKey ||
				payload?.sessionKey !== claims.sessionKey
			)
				throw new Error("Approval not found");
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
			type Workspace = { id: string; name: string; status: string };
			let workspace: Workspace | undefined;
			// Search narrows to substring matches; page so "X Operations 2" and
			// similar names cannot push the exact match off the first page.
			for (let offset = 0; !workspace; offset += 200) {
				const page = await callRpc<{ items: Workspace[]; truncated: boolean }>(
					"osWorkspaces/workspaces/list",
					{ status: "active", search: workspaceName, limit: 200, offset },
					api,
				);
				workspace = page.items.find((item) => item.name === workspaceName);
				if (!page.truncated) break;
			}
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
		...conversationAttachmentOperations,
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
		...createEmbeddedToolOperations(env, tedi, authenticate),
		runId: (turnKey) => buildRunId(tedi.id, turnKey, "chat"),
	};
}
