import { releaseOnExit } from "./rpc-lifetime";
import { RuntimeRunSteeringInputSchema } from "@tedix/api-contract/schemas/kernel-run-control";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { sanitizeChatAttachments } from "./chat-attachments";
import { revokeAutomationSignInForSteering } from "./automation-browser-sign-in";
import {
	type InternalChatStreamPayload,
	internalChatStreamTrust,
	isEmbeddedSessionKey,
} from "./chat-stream-input";
import {
	isPageToolCallId,
	normalizePageToolDescriptors,
	normalizePageToolResult,
} from "@tedix/chat-transport/page-tools";
import { ConversationFacet } from "./conversation-facet";
import {
	handleEmbeddedTranscriptRequest,
	handleEmbeddedWarmRequest,
} from "./embedded-internal-routes";
import { embeddedTurnQuotaFromPayload } from "./embedded-turn-quota";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function readChatHistory(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "state" | "subAgent">,
	request: Request,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	if (request.method !== "GET")
		return new Response("Method Not Allowed", { status: 405 });
	await host.ensureIdentity(hints);
	// The Worker edge authenticates this same Agents route before forwarding.
	if (
		!request.headers.get("X-Tedi-Auth-Subject") ||
		request.headers.get("X-Tedi-Auth-TediId") !== host.state.tediId
	)
		return new Response("Forbidden", { status: 403 });
	const sessionKey =
		url.searchParams.get("sessionKey") ??
		url.searchParams.get("conversationId") ??
		DEFAULT_SESSION_KEY;
	const facet = await host.subAgent(
		ConversationFacet,
		sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
	);
	using _facet = releaseOnExit(facet);
	return Response.json(await facet.historyMessages());
}

export function readEmbeddedTranscript(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "readMessagesForSession">,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	return handleEmbeddedTranscriptRequest(request, {
		ensureIdentity: () => host.ensureIdentity(hints),
		readMessagesForSession: (sessionKey, limit) =>
			host.readMessagesForSession(sessionKey, limit),
		defaultSessionKey: DEFAULT_SESSION_KEY,
	});
}

export async function streamChat(
	host: Pick<
		RuntimeRequestHost,
		"ensureIdentity" | "resumeChatStream" | "streamChatTurn"
	>,
	request: Request,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	// GET = resume: a reconnecting EventSource re-attaches to an in-flight
	// run via `Last-Event-ID` (no message body). POST = the initiating turn.
	if (request.method === "GET") {
		await host.ensureIdentity(hints);
		return host.resumeChatStream(request, url);
	}
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	await host.ensureIdentity(hints);
	const body: unknown = await request.json().catch(() => null);
	if (!isRecord(body)) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const payload = body as InternalChatStreamPayload;
	// Stable runId source: the caller (Tedix OS) MUST supply a client-generated
	// id. No wall-clock fallback — a missing id is a contract error, not a
	// reason to fabricate a runId that breaks redelivery dedup.
	const clientRequestId = (payload.client_request_id ?? "").trim();
	if (!clientRequestId) {
		return Response.json(
			{ ok: false, error: "client_request_id is required" },
			{ status: 400 },
		);
	}
	const sessionKey = payload.session_key || DEFAULT_SESSION_KEY;
	return host.streamChatTurn({
		sessionKey,
		text: payload.text ?? "",
		clientRequestId,
		...internalChatStreamTrust(payload, sessionKey),
		attachments: sanitizeChatAttachments(payload.attachments),
		learningMode: payload.learning_mode,
		contextPolicy: payload.context_policy,
		toolArgumentConstraints: payload.tool_argument_constraints,
		toolNamespacePrefix: payload.tool_namespace_prefix,
		toolAllowedCallables: payload.tool_allowed_callables,
		embeddedSessionToken: payload.embedded_session_token,
		embeddedQuota: embeddedTurnQuotaFromPayload(payload.embedded_quota),
		// Only a widget turn on an embedded session may carry page tools.
		...(isEmbeddedSessionKey(sessionKey)
			? {
					pageTools: normalizePageToolDescriptors(payload.page_tools),
					embeddedAttribution: payload.embedded_attribution,
				}
			: {}),
		// `/__internal/*` is reachable only from this Worker's own edge, which
		// resolves a model choice against the tedi's model-catalog roster
		// before dispatching. Re-deriving that verdict here would need a
		// second API read per turn and could only disagree with the gate that
		// already ran, so this accepts the ref the edge settled on. The
		// narrow shape check stays: a ref is the only thing this may be.
		modelRefOverride:
			typeof payload.model_ref === "string" &&
			/^[a-z0-9-]+\/[\w./@-]{1,120}$/i.test(payload.model_ref)
				? payload.model_ref
				: undefined,
		reasoningEffortOverride:
			payload.reasoning_effort === "none" ||
			payload.reasoning_effort === "low" ||
			payload.reasoning_effort === "medium" ||
			payload.reasoning_effort === "high"
				? payload.reasoning_effort
				: undefined,
	});
}

export async function resolvePageTool(
	host: Pick<RuntimeRequestHost, "pageToolBroker">,
	request: Request,
): Promise<Response> {
	// The browser's result for one page tool call. The edge derived the run
	// id from the posting session's own authority, so this can only settle
	// a call that conversation's turn requested.
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	const body: unknown = await request.json().catch(() => null);
	if (
		!isRecord(body) ||
		typeof body.run_id !== "string" ||
		!isPageToolCallId(body.call_id)
	)
		return Response.json({ accepted: false }, { status: 400 });
	const accepted = host.pageToolBroker.resolve(
		body.run_id,
		body.call_id,
		normalizePageToolResult(body.result),
	);
	return Response.json({ accepted }, { status: accepted ? 200 : 404 });
}

export async function warmChat(
	host: Pick<RuntimeRequestHost, "getMcpRuntime" | "state">,
	request: Request,
): Promise<Response> {
	// Warm the tool schemas while the panel opens — see the module.
	return handleEmbeddedWarmRequest(request, {
		getMcpRuntime: () => host.getMcpRuntime(),
		tediRef: host.state.slug || host.state.tediId,
		defaultSessionKey: DEFAULT_SESSION_KEY,
	});
}

export async function steerRun(
	host: Pick<RuntimeRequestHost, "ctx" | "ensureIdentity" | "subAgent">,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	const parsed = RuntimeRunSteeringInputSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!parsed.success)
		return Response.json(
			{ error: "Invalid steering request" },
			{ status: 400 },
		);
	await host.ensureIdentity(hints);
	const input = parsed.data;
	const facet = await host.subAgent(
		ConversationFacet,
		input.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
	);
	using _facet = releaseOnExit(facet);
	try {
		if (input.action === "enqueue")
			revokeAutomationSignInForSteering(
				host.ctx.storage,
				input.runId,
				input.sessionKey,
			);
		return Response.json({ messages: await facet.controlRunSteering(input) });
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 409 },
		);
	}
}
