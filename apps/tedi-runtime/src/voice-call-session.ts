import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { Connection } from "agents";
import { ACTING_USER_HEADER } from "./mcp-authorization";
import { logTediVoiceFailure } from "./voice-log";

export interface VoiceCallContext {
	slug: string;
	isolateAgentId: string;
	tediId: string;
	organizationId: string;
	userId?: string;
	sessionKey: string;
	callId: string;
	startedAt: number;
	providerStartedAt?: number;
	sttRecorded?: boolean;
	ttsCount: number;
}

// Keep the call context separate from state stored by the Agents SDK.
const VOICE_CTX_STATE_KEY = "tedixVoiceCtx";

export class VoiceCallSessions {
	#byConnection = new Map<string, VoiceCallContext>();

	capture(connection: Connection, request: Request, name: string): void {
		const url = new URL(request.url);
		const separator = (name ?? "").indexOf(":");
		// The edge names each object `${isolateAgentId}:${conversationKey}`.
		const slug =
			url.searchParams.get("slug") ??
			(separator > 0 ? name.slice(0, separator) : (name ?? ""));
		const sessionKey =
			url.searchParams.get("conversation") ??
			(separator > 0 ? name.slice(separator + 1) : DEFAULT_SESSION_KEY);
		const call: VoiceCallContext = {
			slug,
			isolateAgentId: url.searchParams.get("agent") ?? slug,
			tediId:
				url.searchParams.get("tedi") ??
				request.headers.get("X-Tedi-Id") ??
				slug,
			organizationId:
				url.searchParams.get("organization") ??
				request.headers.get("X-Tedi-Org-Id") ??
				"",
			userId: request.headers.get(ACTING_USER_HEADER) ?? undefined,
			sessionKey,
			callId: `voice-${name}-${connection.id}-${Date.now()}`,
			startedAt: Date.now(),
			ttsCount: 0,
		};
		this.#byConnection.set(connection.id, call);
		try {
			if (typeof connection.setState === "function") {
				connection.setState({
					...connectionState(connection),
					[VOICE_CTX_STATE_KEY]: call,
				});
			}
		} catch (error) {
			logTediVoiceFailure("voice-call", "voice.context_persist_failed", error);
		}
	}

	get(connection: Connection): VoiceCallContext | undefined {
		const cached = this.#byConnection.get(connection.id);
		if (cached) return cached;
		const persisted = connectionState(connection)?.[VOICE_CTX_STATE_KEY] as
			| VoiceCallContext
			| undefined;
		if (persisted) this.#byConnection.set(connection.id, persisted);
		return persisted || undefined;
	}

	delete(connection: Connection): void {
		this.#byConnection.delete(connection.id);
	}
}

function connectionState(
	connection: Connection,
): Record<string, unknown> | undefined {
	const state = connection.state;
	return state && typeof state === "object"
		? (state as Record<string, unknown>)
		: undefined;
}
