/**
 * apps/tedi-runtime — Worker entry.
 *
 * Receives traffic forwarded from apps/tedi (via service binding) for
 * Agent-runtime tedis. Persisted Agent rows use `runtime_kind = 'agent'`;
 * responsibilities at this layer:
 *
 *   1. Parse slug from Host header — `{slug}.tedi.{platformDomain}`.
 *      Supported platform domains: `tedix.dev` (prod) and `tedix.tech`
 *      (local). Bare
 *      hostnames (no slug) return 404.
 *
 *   2. Resolve the tedi row from D1. Reject if not found.
 *
 *   3. Authenticate the request at the Worker edge:
 *        - `/mcp`  — Tedi V2 JWT / Descope JWT / API key (sk_*)
 *        - `/acp`  — Tedi V2 JWT or gateway token (via Authorization or ?jwt=)
 *      Reject early with 401 + WWW-Authenticate so the DO never sees
 *      unauthenticated traffic.
 *
 *   4. Forward to the DO with `X-Tedi-Id`/`X-Tedi-Org-Id`/`X-Tedi-Slug`
 *      headers so the DO can hydrate identity without a second D1 query.
 */
import { env as workerEnv, waitUntil } from "cloudflare:workers";
import {
	installCoreChangeSink,
	relayCoreChanges,
} from "@tedix/db/core-store/work-change";
import { setD1LedgerOrganization, withD1Ledger } from "@tedix/db/slow-query";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";
import { mountEmbeddedCapability } from "@tedix/chat-transport/embedded-mount";
import {
	isServiceBinding,
	pickEchoableSubprotocol,
	stripRuntimeStampedHeaders,
	stripServiceBindingMarker,
} from "@tedix/worker-kit/request-auth";
import {
	handleMasterKeyFingerprint,
	MASTER_KEY_FINGERPRINT_PATH,
} from "./master-key-fingerprint";
import { handleLegacyCensus, LEGACY_CENSUS_PATH } from "./legacy-census-route";
import { targetsInternalRoute } from "./internal-route";
import {
	isSessionObjectivePilotTarget,
	SESSION_OBJECTIVE_PILOT_PATH,
} from "./session-objective-pilot";
import { isTelegramSecretPilotTarget } from "@tedix/db/utils/telegram-secret-pilot";
import { TELEGRAM_SECRET_PILOT_PATH } from "./telegram-secret-pilot";
import { PRIVATE_DELEGATION_CHECK_PATH } from "./private-delegation-check";
import { CALLER_TRUST_HEADER } from "@tedix/mcp-shared/auth/caller-trust";
import { TEDI_MCP_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { handleProtectedResource } from "@tedix/mcp-shared/well-known";
import { getDescopeAuthServerUrl } from "@tedix/mcp-shared/well-known/oauth";
import { encodeBase64Audio, transcribeAudioAttachment } from "@tedix/voice/stt";
import { VoiceBillingRefusal } from "@tedix/voice/billing";
import { runtimeVoiceBilling } from "./voice-billing";
import {
	agentStatusPayload,
	agentWakePayload,
	cronSyncEdgeDecision,
	configRefreshEdgeDecision,
} from "./agent-status";
import { ChatTurnWorkflow } from "./chat-turn-workflow";
import { AgentTediDO } from "./do";
import { canManageDurableCode } from "./durable-codemode-auth";
import { callerTrustTierForDirectMcpAuth } from "./mcp-caller-trust";
import {
	applyDurableCodeRecoveryAuthority,
	resolveDurableCodeDelegation,
} from "./durable-code-delegation";
import { handleInboundEmail } from "./email-ingress";
import {
	ACTING_USER_HEADER,
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";
import { resolveSlugFromHost } from "./slug-routing";
import { VoiceCallDO } from "./voice-call-do";
import { VoiceInputDO } from "./voice-input-do";
import {
	handleWorkspaceAppValidate,
	WORKSPACE_APP_VALIDATE_PATH,
	handleWorkspaceAppCall,
	handleWorkspaceAppCloseDraft,
	WORKSPACE_APP_CLOSE_DRAFT_PATH,
	handleWorkspaceAppRevoke,
	handleWorkspaceAppStorage,
	WORKSPACE_APP_CALL_PATH,
	WORKSPACE_APP_REVOKE_PATH,
	WORKSPACE_APP_STORAGE_PATH,
} from "./workspace-app-route";
import { probeVoiceProviders } from "./voice-probes";
import {
	fetchIsolateDo,
	probeAgentHealth,
	markIsolateGenerationReady,
	resolveTedi,
} from "./isolate-health";
import { authenticateMcp, authenticateAcpUpgrade } from "./worker-auth";
import { createEmbeddedCapabilityAdapter } from "./embedded-capability-adapter";

export { InertRuntimeDO } from "./inert-runtime-do";
// @cloudflare/codemode resolves this exported class through the Agent DO's
// facets API. The facet owns an isolated SQLite database per tedi/runtime name.
export { TedixCodemodeRuntime as CodemodeRuntime } from "./durable-codemode-runtime";
export { WorkspaceServiceProxy } from "@cloudflare/computer";
export { TediComputerWorkspaceDO } from "./computer-workspace-do";
export {
	WorkspaceAppHostDO,
	WorkspaceAppCapability,
	WorkspaceAppTail,
} from "./workspace-app-host-do";
// Native Pi conversation and review facets used by this Agent runtime.
// Resolved through `ctx.exports` by class name, like CodemodeRuntime above;
// facet-only classes need no dedicated wrangler DO binding.
export { ConversationFacet } from "./conversation-facet";
export { JudgeSessionFacet } from "./judge-session-facet";
export { SynthesisSessionFacet } from "./synthesis-session-facet";
// Storage-only reader the legacy census opens facets with; see legacy-census.ts.
export { LegacyCensusFacet } from "./legacy-census";
// Re-export the DO classes and workflow so wrangler can locate them by name.
// These are referenced from `durable_objects.bindings[*].class_name` and
// `workflows[*].class_name` in `wrangler.jsonc`.
export { AgentTediDO, ChatTurnWorkflow, VoiceCallDO, VoiceInputDO };

const DEFAULT_VOICE_SESSION_KEY = "agent:main:main";

// ---------------------------------------------------------------------------
// Main fetch
// ---------------------------------------------------------------------------

const worker = {
	async email(
		message: ForwardableEmailMessage,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		await withD1Ledger("email", () => handleInboundEmail(message, env, ctx), {
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-tedi-runtime" },
		});
	},

	async fetch(inbound: Request, env: Cloudflare.Env): Promise<Response> {
		// The tedi DO trusts the service-binding marker on its `/__internal/*`
		// routes, so only the exact marker a trusted hop stamped may travel on
		// to it: any other spelling an untrusted caller sent is dropped here.
		// Chat caller identity is stamped below, after authentication, and by
		// nothing else: an inbound copy is forged on every hop.
		const request = stripRuntimeStampedHeaders(
			isServiceBinding(inbound.headers)
				? inbound
				: stripServiceBindingMarker(inbound),
		);
		const url = new URL(request.url);

		if (url.pathname === WORKSPACE_APP_VALIDATE_PATH)
			return handleWorkspaceAppValidate(request, env);
		if (url.pathname === WORKSPACE_APP_CLOSE_DRAFT_PATH)
			return handleWorkspaceAppCloseDraft(request, env);
		if (url.pathname === WORKSPACE_APP_CALL_PATH) {
			if (!isServiceBinding(request.headers))
				return new Response("Forbidden", { status: 403 });
			return handleWorkspaceAppCall(request, env);
		}
		if (url.pathname === WORKSPACE_APP_STORAGE_PATH)
			return handleWorkspaceAppStorage(request, env);
		if (url.pathname === WORKSPACE_APP_REVOKE_PATH) {
			if (!isServiceBinding(request.headers))
				return new Response("Forbidden", { status: 403 });
			return handleWorkspaceAppRevoke(request, env);
		}

		// authz: public — liveness + deployed-sha probe; serves no tenant data.
		if (url.pathname === "/" || url.pathname === "/health") {
			return Response.json({
				status: "ok",
				service: "tedi-runtime",
				// The release SHA this Worker is running. Every other Worker in the
				// fleet reports one (apps/tedi, apps/api, apps/mcp); this was the
				// only surface where "is the runtime carrying commit X?" could not
				// be answered without inferring it from behaviour. `wrangler types`
				// generates a LITERAL type from the wrangler.jsonc placeholder while
				// --var replaces it at deploy time, so String() widens it.
				deployedSha: String(env.GIT_SHA || "unknown"),
				timestamp: new Date().toISOString(),
			});
		}

		// Fleet-scoped: answers for this Worker, not a tedi, so it sits before
		// slug resolution. A public caller falls through to the ordinary 404.
		if (
			url.pathname === MASTER_KEY_FINGERPRINT_PATH &&
			request.method === "GET" &&
			isServiceBinding(request.headers)
		) {
			return handleMasterKeyFingerprint(env);
		}

		// Fleet-scoped like the fingerprint above: a page of object ids, not a
		// tedi. A public caller falls through to the internal-route refusal.
		if (
			url.pathname === LEGACY_CENSUS_PATH &&
			isServiceBinding(request.headers)
		)
			return handleLegacyCensus(request, env);

		// `/__internal/*` is the DO's privileged control surface. Only a trusted
		// service-binding hop (apps/api via packages/provisioning, apps/mcp) may
		// carry one of these paths through this edge; apps/tedi strips the
		// marker from public ingress, so an external caller is refused here
		// before any tenant resolution or DO wake. The edge's own aliases
		// (`/hooks/*`, `/api/cron/sync`, `/api/config/refresh`) rewrite to
		// these paths after their own checks and never enter this branch.
		if (targetsInternalRoute(url) && !isServiceBinding(request.headers)) {
			return new Response(
				JSON.stringify({ error: "Forbidden", message: "Internal route" }),
				{ status: 403, headers: { "Content-Type": "application/json" } },
			);
		}

		// The hostname is authoritative. The `?slug=` query fallback is honored
		// only for trusted internal service-binding forwards (neutral internal
		// host); public ingress must resolve its slug from the Host header.
		const slug = resolveSlugFromHost(
			url.hostname,
			url,
			isServiceBinding(request.headers),
			env,
		);
		if (!slug) {
			return new Response(
				JSON.stringify({
					error: "Bad Request",
					message: "Cannot resolve tedi slug from host",
				}),
				{ status: 400, headers: { "Content-Type": "application/json" } },
			);
		}

		// D1 resolve. Module-scoped caching is intentionally avoided here — the
		// DO hydrates its own copy from the headers below, so repeated requests
		// to the same tedi hit D1 once per Worker cold start at worst (D1 binding
		// itself caches; this is one indexed select).
		const tedi = await resolveTedi(env, slug);
		if (!tedi) {
			return new Response(
				JSON.stringify({
					error: "Not Found",
					message: `tedi not found: ${slug}`,
				}),
				{ status: 404, headers: { "Content-Type": "application/json" } },
			);
		}
		if (tedi.orgId) setD1LedgerOrganization(tedi.orgId);
		const generationAuth = await markIsolateGenerationReady(env, tedi, request);
		if (generationAuth === "rejected") {
			// Generation credentials prove that a newly armed runtime body became
			// ready; they are not caller authorization. Concurrent edge requests can
			// briefly carry the previous proof while apps/tedi rotates the generation.
			// Keep the readiness update fail-closed, but let the request continue to
			// the path-specific JWT/API-key/service-binding authorization below.
			console.error(
				`[tedi.body-generation] rejected stale or invalid proof tedi=${tedi.id}`,
			);
		}

		// apps/tedi forwards every resolved tedi to the Agent runtime. Runtime kind
		// is validated at provisioning/schema boundaries.

		// RFC 9728 OAuth Protected Resource discovery. Served by this Worker
		// (NOT the DO) so external AIH clients can discover auth metadata
		// without going through any tedi-specific auth gates. We only advertise an
		// `authorization_servers` entry when the tedi has explicitly opted into
		// Descope AIH registration (descope_mcp_resource_id set).
		// authz: public — RFC 9728 protected-resource discovery document; metadata only.
		if (
			url.pathname === "/.well-known/oauth-protected-resource" ||
			url.pathname.startsWith("/.well-known/oauth-protected-resource/")
		) {
			const resource = `https://${url.hostname}/mcp`;
			const descopeProjectId = env.DESCOPE_PROJECT_ID;
			const descopeBaseUrl =
				(env as { DESCOPE_BASE_URL?: string }).DESCOPE_BASE_URL ??
				"https://api.descope.com";
			const authServer =
				descopeProjectId && tedi.descopeMcpResourceId
					? getDescopeAuthServerUrl(
							descopeProjectId,
							tedi.descopeMcpResourceId,
							descopeBaseUrl,
						)
					: undefined;
			return handleProtectedResource({
				resource,
				authorizationServers: authServer ? [authServer] : [],
				scopesSupported: [...TEDI_MCP_SCOPES],
				bearerMethodsSupported: ["header"],
			});
		}

		// Per-path auth at the Worker edge.
		const isPublicStatus = url.pathname === "/api/status";
		const isAdminWake = url.pathname === "/api/admin/status/wake";
		const cronSyncDecision = cronSyncEdgeDecision(request);
		const configRefreshDecision = configRefreshEdgeDecision(request);
		const isMcp = url.pathname === "/mcp" || url.pathname.startsWith("/mcp/");
		const isAcp = url.pathname === "/acp" || url.pathname.startsWith("/acp/");
		const isVoiceCall = url.pathname === "/voice/call";
		const isVoiceInput = url.pathname === "/voice/input";
		const isVoiceTranscription = url.pathname === "/voice/transcribe";
		const isVoiceProviderHealth = url.pathname === "/voice/provider-health";
		const isChatStreamHook = url.pathname === "/hooks/chat-stream";
		const isInjectHook = url.pathname === "/hooks/inject";
		const isReviewCapabilitiesHook =
			url.pathname === "/hooks/review-capabilities";
		const isAdmin = url.pathname.startsWith("/__admin/");

		// Agent-runtime implementation of the stable Tedi edge/control status
		// contract. The Agent body exposes liveness through its DO `/health` route.
		if (isPublicStatus) {
			if (request.method !== "GET" && request.method !== "HEAD") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			const health = await probeAgentHealth(env, tedi, request);
			return Response.json(agentStatusPayload(tedi, health));
		}

		if (isAdminWake) {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (!isServiceBinding(request.headers)) {
				return new Response(
					JSON.stringify({ error: "Forbidden", message: "Internal route" }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			const started = Date.now();
			const health = await probeAgentHealth(env, tedi, request);
			return Response.json(
				agentWakePayload(tedi, health, Date.now() - started),
			);
		}

		if (url.pathname === "/chat/capn") {
			return mountEmbeddedCapability(
				request,
				createEmbeddedCapabilityAdapter(request, env, tedi),
			);
		}

		if (configRefreshDecision !== "not_config_refresh") {
			if (configRefreshDecision !== "forward") {
				const status =
					configRefreshDecision === "deny_internal_path"
						? 404
						: configRefreshDecision === "method_not_allowed"
							? 405
							: 403;
				return new Response("Configuration refresh unavailable", { status });
			}
			const headers = new Headers(request.headers);
			headers.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headers.set("X-Tedi-Org-Id", tedi.orgId);
			headers.set("X-Tedi-Slug", tedi.slug);
			const target = new URL(request.url);
			target.pathname = "/__internal/config/refresh";
			return fetchIsolateDo(
				env,
				tedi,
				new Request(target, { method: "POST", headers }),
			);
		}

		// `/api/cron/sync` — service-binding-only policy projection repair used
		// by `tedis.triggerCronSync`. The runtime's persistent scheduler can
		// outlive a D1 policy update, so this explicitly re-runs the same
		// name-keyed reconciliation used at identity resolution.
		if (cronSyncDecision === "deny_internal_path") {
			return new Response("Not Found", { status: 404 });
		}
		if (cronSyncDecision !== "not_cron_sync") {
			if (cronSyncDecision === "method_not_allowed") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (cronSyncDecision === "forbidden") {
				return new Response(
					JSON.stringify({ error: "Forbidden", message: "Internal route" }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			const headersForDo = new Headers(request.headers);
			// This private capability is overwritten at the authenticated edge.
			headersForDo.set("X-Tedix-Can-Approve-Tools", "false");
			headersForDo.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
			headersForDo.set("X-Tedi-Slug", tedi.slug);
			const internalUrl = new URL(request.url);
			internalUrl.pathname = "/__internal/cron/sync";
			return fetchIsolateDo(
				env,
				tedi,
				new Request(internalUrl.toString(), {
					method: "POST",
					headers: headersForDo,
				}),
			);
		}

		// /voice/provider-health — authenticated provider probe for live voice.
		// This checks the SAME Workers AI primitives `VoiceCallDO` needs before a
		// call: Flux/Nova streaming STT websocket creation and Aura TTS synthesis.
		// It deliberately does NOT touch the `VOICE_CALL` DO or the canonical tedi
		// loop, so it separates provider/account/config health from call protocol
		// and `onTurn` consult bugs.
		if (isVoiceProviderHealth) {
			if (request.method !== "GET") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			const auth = await authenticateAcpUpgrade(request, env, tedi);
			if (!auth.ok) return auth.response;
			return probeVoiceProviders(env, {
				stt: "@cf/deepgram/flux",
				tts: "@cf/deepgram/aura-1",
			});
		}

		// /voice/call — LIVE BROWSER VOICE CALL WebSocket. Upgrades to the SIBLING
		// `VoiceCallDO` (`withVoice(Agent)`), keyed `${slug}:${conversationKey}`.
		// Auth MIRRORS the `/acp` WS path (Tedi V2 JWT / gateway browser token via
		// `Sec-WebSocket-Protocol: bearer-<token>`, ?jwt=, cookie, or the
		// service-binding bypass). The VoiceCallDO holds NO canonical state — its
		// `onTurn` consults the canonical `AgentTediDO` loop via RPC. Requires the
		// `AI` binding (Deepgram STT/TTS); missing → clean 501, never a crash.
		if (isVoiceCall) {
			if (!(env as { AI?: unknown }).AI) {
				return new Response(
					JSON.stringify({
						error: "Not Implemented",
						message: "Voice (Workers AI) binding is not configured",
					}),
					{ status: 501, headers: { "Content-Type": "application/json" } },
				);
			}
			const upgrade = request.headers.get("Upgrade")?.toLowerCase();
			if (upgrade !== "websocket") {
				// Plain GET → capability probe (no auth, no DO touch).
				return Response.json({
					status: "ok",
					service: "tedi-runtime-voice",
					transport: "websocket",
					slug: tedi.slug,
				});
			}
			const auth = await authenticateAcpUpgrade(request, env, tedi);
			if (!auth.ok) return auth.response;

			// Conversation key: explicit `?conversation=` wins; default to the
			// canonical `agent:main:main` so a voice call lands in the SAME
			// conversation as the tedi's default chat session.
			const conversationKey =
				url.searchParams.get("conversation") ?? DEFAULT_VOICE_SESSION_KEY;

			// Stamp the context the VoiceCallDO reads at onConnect: slug, the
			// canonical `isolateAgentId` (so it can `TEDI_AGENT.idFromName(...)`),
			// and the conversation key. The DO instance is keyed
			// `${slug}:${conversationKey}` via idFromName.
			const voiceUrl = new URL(request.url);
			voiceUrl.searchParams.set("slug", tedi.slug);
			voiceUrl.searchParams.set("agent", tedi.isolateAgentId);
			voiceUrl.searchParams.set("conversation", conversationKey);
			voiceUrl.searchParams.set("tedi", tedi.id);
			if (tedi.orgId) voiceUrl.searchParams.set("organization", tedi.orgId);

			const headersForVoice = new Headers(request.headers);
			headersForVoice.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForVoice.set("X-Tedi-Org-Id", tedi.orgId);
			headersForVoice.set("X-Tedi-Slug", tedi.slug);
			headersForVoice.set("X-Tedi-Auth-Subject", auth.subject);
			headersForVoice.delete(ACTING_USER_HEADER);
			if (auth.actingUserId)
				headersForVoice.set(ACTING_USER_HEADER, auth.actingUserId);
			if (auth.tediId) headersForVoice.set("X-Tedi-Auth-TediId", auth.tediId);
			if (auth.orgId) headersForVoice.set("X-Tedi-Auth-OrgId", auth.orgId);

			const voiceRequest = new Request(voiceUrl.toString(), {
				method: request.method,
				headers: headersForVoice,
				body: request.body,
			});

			const voiceNs = (
				env as unknown as {
					VOICE_CALL: {
						idFromName(name: string): unknown;
						get(id: unknown): { fetch(req: Request): Promise<Response> };
					};
				}
			).VOICE_CALL;
			const voiceStub = durableObjectStubByName(
				voiceNs,
				env,
				`${tedi.slug}:${conversationKey}`,
			);
			const doResponse = await voiceStub.fetch(voiceRequest);

			// Echo the auth-bearing subprotocol on the 101, exactly like /acp — a
			// browser `new WebSocket(url, ["bearer-<token>"])` closes the socket
			// unless the server echoes one offered protocol verbatim.
			const acceptedProtocol = pickEchoableSubprotocol(
				request.headers.get("Sec-WebSocket-Protocol"),
			);
			if (
				acceptedProtocol &&
				doResponse.status === 101 &&
				doResponse.webSocket &&
				!doResponse.headers.get("Sec-WebSocket-Protocol")
			) {
				const echoedHeaders = new Headers(doResponse.headers);
				echoedHeaders.set("Sec-WebSocket-Protocol", acceptedProtocol);
				return new Response(doResponse.body, {
					status: doResponse.status,
					statusText: doResponse.statusText,
					headers: echoedHeaders,
					webSocket: doResponse.webSocket,
				});
			}
			return doResponse;
		}

		// /voice/input — DICTATION-ONLY WebSocket. Upgrades to the SIBLING
		// `VoiceInputDO` (`withVoiceInput(Agent)`), keyed `${slug}:input`.
		// STT-only: no TTS, no LLM consult. The browser streams PCM16 and
		// receives `transcript` / `transcript_interim` events back. Auth MIRRORS
		// the `/voice/call` path (Tedi V2 JWT / gateway browser token). Requires
		// the same AI binding as `/voice/call`.
		if (isVoiceInput) {
			if (!(env as { AI?: unknown }).AI) {
				return new Response(
					JSON.stringify({
						error: "Not Implemented",
						message: "Voice (Workers AI) binding is not configured",
					}),
					{ status: 501, headers: { "Content-Type": "application/json" } },
				);
			}
			const upgrade = request.headers.get("Upgrade")?.toLowerCase();
			if (upgrade !== "websocket") {
				// Plain GET → capability probe (no auth, no DO touch).
				return Response.json({
					status: "ok",
					service: "tedi-runtime-voice-input",
					transport: "websocket",
					slug: tedi.slug,
				});
			}
			const auth = await authenticateAcpUpgrade(request, env, tedi);
			if (!auth.ok) return auth.response;

			// Stamp validated attribution for VoiceInputDO diagnostics and direct
			// provider-usage recording. Query params survive the DO upgrade path.
			const inputUrl = new URL(request.url);
			inputUrl.searchParams.set("slug", tedi.slug);
			inputUrl.searchParams.set("tedi", tedi.id);
			if (tedi.orgId) inputUrl.searchParams.set("organization", tedi.orgId);

			const headersForInput = new Headers(request.headers);
			headersForInput.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForInput.set("X-Tedi-Org-Id", tedi.orgId);
			headersForInput.set("X-Tedi-Slug", tedi.slug);
			headersForInput.set("X-Tedi-Auth-Subject", auth.subject);
			headersForInput.delete(ACTING_USER_HEADER);
			if (auth.actingUserId)
				headersForInput.set(ACTING_USER_HEADER, auth.actingUserId);
			if (auth.tediId) headersForInput.set("X-Tedi-Auth-TediId", auth.tediId);
			if (auth.orgId) headersForInput.set("X-Tedi-Auth-OrgId", auth.orgId);

			const inputRequest = new Request(inputUrl.toString(), {
				method: request.method,
				headers: headersForInput,
				body: request.body,
			});

			const inputNs = (
				env as unknown as {
					VOICE_INPUT: {
						idFromName(name: string): unknown;
						get(id: unknown): { fetch(req: Request): Promise<Response> };
					};
				}
			).VOICE_INPUT;
			// Keyed `${slug}:input` — dictation sessions are ephemeral and per-slug.
			// Single-active-session enforcement is inside VoiceInputDO.beforeCallStart.
			const inputStub = durableObjectStubByName(
				inputNs,
				env,
				`${tedi.slug}:input`,
			);
			const doResponse = await inputStub.fetch(inputRequest);

			// Echo the auth-bearing subprotocol on the 101 — same pattern as /acp
			// and /voice/call.
			const acceptedProtocol = pickEchoableSubprotocol(
				request.headers.get("Sec-WebSocket-Protocol"),
			);
			if (
				acceptedProtocol &&
				doResponse.status === 101 &&
				doResponse.webSocket &&
				!doResponse.headers.get("Sec-WebSocket-Protocol")
			) {
				const echoedHeaders = new Headers(doResponse.headers);
				echoedHeaders.set("Sec-WebSocket-Protocol", acceptedProtocol);
				return new Response(doResponse.body, {
					status: doResponse.status,
					statusText: doResponse.statusText,
					headers: echoedHeaders,
					webSocket: doResponse.webSocket,
				});
			}
			return doResponse;
		}

		if (isVoiceTranscription) {
			const origin = request.headers.get("Origin") ?? "";
			const corsHeaders = new Headers({
				"Access-Control-Allow-Headers": "Authorization, Content-Type",
				"Access-Control-Allow-Methods": "POST, OPTIONS",
				// Echoed raw, then enforced below against auth.allowedOrigin (403):
				// a per-tedi single origin, not the worker-kit allowlist.
				"Access-Control-Allow-Origin": origin,
				Vary: "Origin",
			});
			if (request.method === "OPTIONS")
				return new Response(null, { status: 204, headers: corsHeaders });
			if (request.method !== "POST")
				return new Response("Method Not Allowed", {
					status: 405,
					headers: corsHeaders,
				});
			const auth = await authenticateAcpUpgrade(request, env, tedi);
			if (!auth.ok) return auth.response;
			if (auth.allowedOrigin && origin !== auth.allowedOrigin)
				return new Response("Forbidden", { status: 403, headers: corsHeaders });
			let file: File | string | null = null;
			let language: string | undefined;
			try {
				const form = await request.formData();
				file = form.get("file");
				const requestedLanguage = form.get("language");
				if (typeof requestedLanguage === "string") language = requestedLanguage;
			} catch {
				// handled by the validation below
			}
			if (!(file instanceof File) || file.size === 0)
				return Response.json(
					{ error: "Audio file is required" },
					{ status: 400, headers: corsHeaders },
				);
			if (file.size > 25 * 1024 * 1024)
				return Response.json(
					{ error: "Audio recording is too large" },
					{ status: 413, headers: corsHeaders },
				);
			try {
				await requireUnrestrictedModelEgress(
					env,
					tedi.orgId ?? "",
					"Speech transcription",
				);
				const result = await transcribeAudioAttachment(
					env as unknown as Parameters<typeof transcribeAudioAttachment>[0],
					{
						type: "audio",
						content: encodeBase64Audio(
							new Uint8Array(await file.arrayBuffer()),
						),
						fileName: file.name || "dictation.webm",
						mimeType: file.type || "audio/webm",
					},
					{
						billing: runtimeVoiceBilling(env, {
							organizationId: tedi.orgId ?? "",
							tediId: tedi.id,
							userId: auth.actingUserId,
						}),
						gatewayMetadata: {
							channel: "composer-dictation",
							tediId: tedi.id,
							organizationId: tedi.orgId ?? undefined,
						},
						language,
					},
				);
				return Response.json(result, { headers: corsHeaders });
			} catch (error) {
				if (error instanceof VoiceBillingRefusal)
					return Response.json(
						{ error: error.message, code: error.code },
						{ status: 403, headers: corsHeaders },
					);
				console.error("[tedi.voice.transcription] failed", {
					tediId: tedi.id,
					exception: exceptionTopology(error),
				});
				return Response.json(
					{
						error:
							error instanceof Error &&
							/^(EU_PROVIDER_|RESIDENCY_POLICY_)/.test(error.message)
								? error.message
								: "Transcription failed",
					},
					{ status: 502, headers: corsHeaders },
				);
			}
		}

		// `/__admin/*` — operator workflow control surface (P11.3). The Worker
		// edge passes through;
		// the DO enforces a shared-secret gate (`X-Tedix-Admin-Token` matching
		// `SECRETS_MASTER_KEY`) PLUS the same service-binding trust shape used
		// by `/hooks/chat-stream`. Keeping the gate inside the DO means the
		// secret never crosses the Worker bundle boundary.
		if (isAdmin) {
			if (url.pathname === SESSION_OBJECTIVE_PILOT_PATH) {
				if (!isServiceBinding(request.headers))
					return new Response("Forbidden", { status: 403 });
				if (!isSessionObjectivePilotTarget(env, tedi.orgId, tedi.id))
					return new Response("Not Found", { status: 404 });
			}
			if (url.pathname === TELEGRAM_SECRET_PILOT_PATH) {
				if (!isServiceBinding(request.headers))
					return new Response("Forbidden", { status: 403 });
				if (!isTelegramSecretPilotTarget(env, tedi.orgId, tedi.id))
					return new Response("Not Found", { status: 404 });
			}
			if (
				url.pathname === PRIVATE_DELEGATION_CHECK_PATH &&
				!isServiceBinding(request.headers)
			)
				return new Response("Forbidden", { status: 403 });
			const headersForAdmin = new Headers(request.headers);
			headersForAdmin.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForAdmin.set("X-Tedi-Org-Id", tedi.orgId);
			headersForAdmin.set("X-Tedi-Slug", tedi.slug);
			const forward = new Request(request, { headers: headersForAdmin });
			return fetchIsolateDo(env, tedi, forward);
		}

		// /hooks/chat-stream — service-binding-only SSE endpoint, called by the
		// skill-runtime benchmark adapter. Shares /hooks/email trust and forwards to the DO's
		// `/__internal/chat/stream` route. Returns text/event-stream emitting
		// `delta` / `done` / `error` events.
		//   POST = initiate a chat turn (message body → streamed SSE).
		//   GET  = RESUME a turn's SSE from a reconnecting EventSource; the DO's
		//          GET resume replays exactly the missed frames (via the incoming
		//          `Last-Event-ID` header or `?last_event_id=`) then continues
		//          live. `run_id` + `last_event_id` ride the query, which
		//          `new URL(request.url)` + `.pathname` preserve; `Last-Event-ID`
		//          rides the copied headers. No body on GET.
		if (isChatStreamHook || url.pathname === "/hooks/poppy") {
			if (request.method !== "POST" && request.method !== "GET") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (!isServiceBinding(request.headers)) {
				return new Response(
					JSON.stringify({ error: "Forbidden", message: "Internal route" }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			const headersForDo = new Headers(request.headers);
			headersForDo.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
			headersForDo.set("X-Tedi-Slug", tedi.slug);
			const internalUrl = new URL(request.url);
			internalUrl.pathname = isChatStreamHook
				? "/__internal/chat/stream"
				: "/__internal/poppy";
			const forward = new Request(internalUrl.toString(), {
				method: request.method,
				headers: headersForDo,
				body: request.method === "POST" ? request.body : undefined,
			});
			return fetchIsolateDo(env, tedi, forward);
		}

		// /hooks/inject — service-binding-only operator/system message inject, the
		// runtime-kind-aware equivalent of the container's /api/admin/notify.
		// Mirrors the /hooks/chat-stream trust gate; forwarded to the DO's
		// `/__internal/inject` route, which drives one turn through the same
		// durable ChatTurnWorkflow path (`runDurableChatTurn`). Returns a JSON
		// run receipt for status polling, or the existing assistant on redelivery.
		if (isInjectHook || url.pathname === "/hooks/steer-run") {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (!isServiceBinding(request.headers)) {
				return new Response(
					JSON.stringify({ error: "Forbidden", message: "Internal route" }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			const headersForDo = new Headers(request.headers);
			headersForDo.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
			headersForDo.set("X-Tedi-Slug", tedi.slug);
			const internalUrl = new URL(request.url);
			internalUrl.pathname = isInjectHook
				? "/__internal/inject"
				: "/__internal/steer-run";
			const forward = new Request(internalUrl.toString(), {
				method: "POST",
				headers: headersForDo,
				body: request.body,
			});
			return fetchIsolateDo(env, tedi, forward);
		}

		if (isReviewCapabilitiesHook) {
			if (request.method !== "GET") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (!isServiceBinding(request.headers)) {
				return Response.json(
					{ error: "Forbidden", message: "Internal route" },
					{ status: 403 },
				);
			}
			const headersForDo = new Headers(request.headers);
			headersForDo.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
			headersForDo.set("X-Tedi-Slug", tedi.slug);
			const internalUrl = new URL(request.url);
			internalUrl.pathname = "/__internal/review-capabilities";
			return fetchIsolateDo(
				env,
				tedi,
				new Request(internalUrl.toString(), {
					method: "GET",
					headers: headersForDo,
				}),
			);
		}

		// /hooks/cancel-turn — service-binding-only workflow cancel for kernel
		// delegation. Called by the kernel cancel cascade (apps/api kernelChildStopper)
		// when a parent Home run is canceled while a child CHAT_TURN_WORKFLOW is
		// running. Mirrors the /hooks/inject trust gate; forwards to the DO's
		// `/__internal/cancel` which terminates the workflow instance.
		// Returns JSON `{ success, workflowInstanceId }`.
		if (
			url.pathname === "/hooks/cancel-turn" ||
			url.pathname === "/hooks/cleanup-orphan-turn"
		) {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (!isServiceBinding(request.headers)) {
				return new Response(
					JSON.stringify({ error: "Forbidden", message: "Internal route" }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			const headersForDo = new Headers(request.headers);
			headersForDo.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
			headersForDo.set("X-Tedi-Slug", tedi.slug);
			const internalUrl = new URL(request.url);
			internalUrl.pathname =
				url.pathname === "/hooks/cleanup-orphan-turn"
					? "/__internal/cleanup-orphan"
					: "/__internal/cancel";
			const forward = new Request(internalUrl.toString(), {
				method: "POST",
				headers: headersForDo,
				body: request.body,
			});
			return fetchIsolateDo(env, tedi, forward);
		}

		// /hooks/mesh-inject — service-binding-only cross-tedi mesh send. The
		// request hostname identifies the CALLER tedi (the "from"); the target
		// peer is named in the body. Mirrors the /hooks/inject trust gate and
		// forwards to the caller DO's `/__internal/mesh/inject`, which resolves
		// the peer, enforces the same-org guard, and forwards DO→DO to the peer's
		// `/__internal/inject`. Returns JSON `{ success, target, session_key,
		// assistant }`. System callers without a "from" tedi should instead POST
		// directly to the TARGET hostname's `/hooks/inject`.
		if (url.pathname === "/hooks/mesh-inject") {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			if (!isServiceBinding(request.headers)) {
				return new Response(
					JSON.stringify({ error: "Forbidden", message: "Internal route" }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			const headersForDo = new Headers(request.headers);
			headersForDo.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
			headersForDo.set("X-Tedi-Slug", tedi.slug);
			const internalUrl = new URL(request.url);
			internalUrl.pathname = "/__internal/mesh/inject";
			const forward = new Request(internalUrl.toString(), {
				method: "POST",
				headers: headersForDo,
				body: request.body,
			});
			return fetchIsolateDo(env, tedi, forward);
		}

		// /webhooks/telegram — public Chat SDK Telegram webhook. The Worker
		// forwards POSTs to the parent DO without user authentication and stamps
		// its identity headers. PiTelegram delegates to the Chat SDK Telegram
		// adapter, which verifies X-Telegram-Bot-Api-Secret-Token against the
		// configured webhook secret. The parent returns 404 when Telegram is off.
		// authz: public — the Chat SDK adapter verifies the webhook secret before acting.
		if (url.pathname === "/webhooks/telegram") {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", { status: 405 });
			}
			const headersForTelegram = new Headers(request.headers);
			headersForTelegram.set("X-Tedi-Id", tedi.id);
			if (tedi.orgId) headersForTelegram.set("X-Tedi-Org-Id", tedi.orgId);
			headersForTelegram.set("X-Tedi-Slug", tedi.slug);
			const forward = new Request(request, { headers: headersForTelegram });
			return fetchIsolateDo(env, tedi, forward);
		}

		// /hooks/email removed (P9.2) — inbound email now flows via the Agents
		// SDK `routeAgentEmail()` primitive in email-ingress.ts, which invokes
		// `Agent.onEmail()` directly through the DO namespace binding.

		const headersForDo = new Headers(request.headers);
		headersForDo.delete(TEDI_MCP_AUTH_CONTEXT_HEADER);
		headersForDo.set("X-Tedi-Id", tedi.id);
		if (tedi.orgId) headersForDo.set("X-Tedi-Org-Id", tedi.orgId);
		headersForDo.set("X-Tedi-Slug", tedi.slug);

		if (isMcp && request.method !== "OPTIONS") {
			const mcpAuth = await authenticateMcp(request, env, tedi);
			if (mcpAuth.error) return mcpAuth.error;
			const auth = mcpAuth.auth;
			const serviceBinding = isServiceBinding(request.headers);
			// The gateway stamps the caller's trust tier on its service-binding hop.
			// A direct caller's tier is derived from the authentication above, so
			// an inbound copy of the header is never trusted.
			if (!serviceBinding) {
				headersForDo.set(
					CALLER_TRUST_HEADER,
					callerTrustTierForDirectMcpAuth(auth),
				);
			}
			const durableDelegation = await resolveDurableCodeDelegation({
				request,
				trustedServiceBinding: serviceBinding,
				tediId: tedi.id,
				organizationId: tedi.orgId ?? "",
				now: Date.now(),
			});
			if (durableDelegation.kind === "denied") {
				return Response.json(
					{
						error: "durable_code_delegation_invalid",
						reason: durableDelegation.reason,
					},
					{ status: 403 },
				);
			}
			const delegatedServiceScopes = (
				request.headers.get("X-Tedix-Tedi-Scopes") ?? ""
			)
				.split(/[\s,]+/)
				.filter(Boolean);
			headersForDo.set(
				TEDI_MCP_AUTH_CONTEXT_HEADER,
				encodeTediMcpCaller(
					durableDelegation.kind === "verified"
						? durableDelegation.caller
						: auth
							? {
									method: auth.authMethod === "none" ? "jwt" : auth.authMethod,
									principalId:
										auth.principal?.subject ??
										auth.tediId ??
										auth.userId ??
										auth.clientId ??
										"authenticated-caller",
									principalType: auth.tediId
										? "tedi"
										: auth.userId
											? "user"
											: auth.clientId
												? "client"
												: auth.authMethod === "api-key"
													? "api_key"
													: "client",
									scopes: auth.scopes,
								}
							: {
									delegatedToolName:
										request.headers.get("X-Tedix-Mcp-Delegated-Tool") ??
										undefined,
									method: "service",
									principalId:
										request.headers.get("X-Tedix-Tedi-Id") ??
										request.headers.get("X-Tedix-Org-Id") ??
										"service-binding",
									principalType: "service",
									// Binding provenance proves transport, not authority. An internal
									// caller must delegate exact tedi scopes into this private envelope.
									scopes: serviceBinding ? delegatedServiceScopes : [],
								},
				),
			);
			// Lifecycle approval is a human/operator boundary. Stamp a private edge-
			// derived capability for the DO only when a non-tedi caller has the
			// tedi-specific or platform-admin scope. Never trust an inbound copy of
			// this header; this assignment overwrites it after authentication.
			headersForDo.set(
				"X-Tedix-Can-Manage-Durable-Code",
				String(
					canManageDurableCode(mcpAuth.auth) ||
						(durableDelegation.kind === "verified" &&
							durableDelegation.canManage),
				),
			);
			applyDurableCodeRecoveryAuthority(headersForDo, durableDelegation);
		} else {
			// The DO replays conversation history on every WebSocket connect and
			// on `/get-messages`, whatever the path, so both are authenticated
			// here. Other plain requests (the ACP info response) pass through.
			const upgrade = request.headers.get("Upgrade")?.toLowerCase();
			if (upgrade === "websocket" || url.pathname.endsWith("/get-messages")) {
				const auth = await authenticateAcpUpgrade(request, env, tedi);
				if (!auth.ok) return auth.response;
				headersForDo.set("X-Tedi-Auth-Subject", auth.subject);
				headersForDo.delete(ACTING_USER_HEADER);
				if (auth.actingUserId)
					headersForDo.set(ACTING_USER_HEADER, auth.actingUserId);
				headersForDo.set(
					"X-Tedix-Can-Approve-Tools",
					String(auth.canApproveTools),
				);
				if (auth.tediId) headersForDo.set("X-Tedi-Auth-TediId", auth.tediId);
				if (auth.orgId) headersForDo.set("X-Tedi-Auth-OrgId", auth.orgId);

				// Subprotocol echo. When a browser opens
				// `new WebSocket(url, ["bearer-<token>"])` it advertises that
				// protocol in `Sec-WebSocket-Protocol`. The 101 upgrade response
				// MUST echo back exactly one accepted protocol or the browser
				// immediately closes the connection with a protocol error. The
				// Agents/partyserver WS accept inside the DO does NOT set this
				// header, so we echo it here at the edge after the DO completes
				// the upgrade. We only echo the auth-bearing `bearer*` protocol.
				const acceptedProtocol = pickEchoableSubprotocol(
					request.headers.get("Sec-WebSocket-Protocol"),
				);
				const forwardRequest = new Request(request, { headers: headersForDo });
				const doResponse = await fetchIsolateDo(env, tedi, forwardRequest);
				if (
					acceptedProtocol &&
					doResponse.status === 101 &&
					doResponse.webSocket &&
					!doResponse.headers.get("Sec-WebSocket-Protocol")
				) {
					const echoedHeaders = new Headers(doResponse.headers);
					echoedHeaders.set("Sec-WebSocket-Protocol", acceptedProtocol);
					return new Response(doResponse.body, {
						status: doResponse.status,
						statusText: doResponse.statusText,
						headers: echoedHeaders,
						webSocket: doResponse.webSocket,
					});
				}
				return doResponse;
			}
			if (isAcp && env.ENVIRONMENT === "development") {
				console.log(
					`[isolate.acp-ingress] tedi=${tedi.slug} method=${request.method} upgrade=${request.headers.get("upgrade")}`,
				);
			}
		}

		// Forward to DO with hydrated headers. DO instance name = isolateAgentId
		// (defaults to slug) so we can rebind a tedi to a fresh DO by updating
		// `tedis.isolate_agent_id` without losing the slug.
		const forwardRequest = new Request(request, { headers: headersForDo });
		return fetchIsolateDo(env, tedi, forwardRequest);
	},
};

installCoreChangeSink((changes) =>
	relayCoreChanges(workerEnv.API_SERVICE, changes, waitUntil),
);

export default {
	async email(
		message: ForwardableEmailMessage,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		const { withCoreStore, trackedExecutionContext, TRACKED_CLOSE_DELAY_MS } =
			await import("@tedix/db/core-store/scope");
		await withCoreStore(
			env,
			() => worker.email(message, env, trackedExecutionContext(ctx)),
			(promise) => ctx.waitUntil(promise),
			TRACKED_CLOSE_DELAY_MS,
			"email",
		);
	},
	async fetch(inbound: Request, env: Cloudflare.Env): Promise<Response> {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withD1Ledger(
			`${inbound.method} ${new URL(inbound.url).pathname}`,
			() => withCoreStore(env, () => worker.fetch(inbound, env)),
			{ analytics: { sink: env.D1_REQUESTS, worker: "tedix-tedi-runtime" } },
		);
	},
};
