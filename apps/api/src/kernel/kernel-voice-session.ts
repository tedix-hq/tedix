import type { Connection } from "agents";
import { logKernelVoiceFailure } from "./kernel-voice-log";

/** Per-call connection context stamped from the WS upgrade URL. */
export interface KernelVoiceContext {
	organizationId: string;
	conversationKey: string;
	descopeUserId: string | null;
	callId: string;
	startedAt: number;
	/** Per-call turn counter for stable runId derivation. */
	turnCount: number;
	/** Set only after the provider STT session is live. */
	providerStartedAt?: number;
	sttGatewayLogId?: string | null;
	sttRecorded?: boolean;
	ttsCount: number;
}

const VOICE_CTX_STATE_KEY = "kernelVoiceCtx";

export function createKernelVoiceContext(
	request: Request,
	name: string,
	connectionId: string,
): KernelVoiceContext {
	const url = new URL(request.url);
	const instanceName = name ?? "";
	const separator = instanceName.indexOf(":");
	// The edge stamps the validated identity on the upgrade request.
	const organizationId =
		url.searchParams.get("organization") ??
		request.headers.get("X-Kernel-Organization-Id") ??
		(separator > 0 ? instanceName.slice(0, separator) : instanceName);
	const conversationKey =
		url.searchParams.get("conversation") ??
		(separator > 0 ? instanceName.slice(separator + 1) : "home:main");

	return {
		organizationId,
		conversationKey,
		descopeUserId: request.headers.get("X-Kernel-Descope-User-Id"),
		callId: `kvoice-${name}-${connectionId}-${Date.now()}`,
		startedAt: Date.now(),
		turnCount: 0,
		ttsCount: 0,
	};
}

export class KernelVoiceSessions {
	#byConnection = new Map<string, KernelVoiceContext>();

	set(connection: Connection, context: KernelVoiceContext): void {
		this.#byConnection.set(connection.id, context);
		try {
			const conn = connection as {
				state?: unknown;
				setState?: (state: unknown) => unknown;
			};
			if (typeof conn.setState === "function") {
				const existing =
					conn.state && typeof conn.state === "object"
						? (conn.state as Record<string, unknown>)
						: {};
				conn.setState({ ...existing, [VOICE_CTX_STATE_KEY]: context });
			}
		} catch (err) {
			logKernelVoiceFailure("voice.context_persist_failed", err, {
				connectionId: connection.id,
			});
		}
	}

	get(connection: Connection): KernelVoiceContext | undefined {
		const cached = this.#byConnection.get(connection.id);
		if (cached) return cached;
		const { state } = connection as { state?: unknown };
		const persisted =
			state && typeof state === "object"
				? ((state as Record<string, unknown>)[VOICE_CTX_STATE_KEY] as
						| KernelVoiceContext
						| undefined)
				: undefined;
		if (persisted) {
			this.#byConnection.set(connection.id, persisted);
			return persisted;
		}
		return undefined;
	}

	delete(connection: Connection): void {
		this.#byConnection.delete(connection.id);
	}
}
