/**
 * apps/api — `KernelVoiceDO`: LIVE VOICE CALLS for the kernel.
 *
 * Sibling Durable Object to KernelDO. Keyed `${organizationId}:${conversation}`.
 * On each voice turn it runs startKernelTurn + runKernelTurnWork — the same
 * persist-first pipeline the HTTP path uses — then voice-shapes the result for TTS.
 *
 * Edge route: GET /kernel/voice/call (apps/api/src/index.ts)
 * Auth: shared kernel edge policy (scoped WS token primary, Descope session JWT fallback).
 * Tedix OS client: wss://{apiHost}/kernel/voice/call?organization={orgId}&conversation=home:main
 *             Sec-WebSocket-Protocol: bearer-<token>
 */

import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import {
	createInstrumentedVoiceTranscriber,
	filterVoiceUtterance,
	installVoiceWireGuard,
	SingleSpeakerGate,
} from "@tedix/voice/runtime";
import { Agent, type Connection, type ConnectionContext } from "agents";
import {
	type Transcriber,
	type VoiceTurnContext,
	WorkersAIFluxSTT,
	WorkersAITTS,
	withVoice,
} from "agents/voice";

import { loadKernelTurnDelegation, loadTurnWork } from "./kernel-lazy";
import {
	createKernelVoiceAi,
	recordKernelVoiceSttUsage,
} from "./kernel-voice-audio";
import { logKernelVoiceEvent, logKernelVoiceFailure } from "./kernel-voice-log";
import {
	createKernelVoiceContext,
	type KernelVoiceContext,
	KernelVoiceSessions,
} from "./kernel-voice-session";
import type { VoiceChannel } from "./voice-gateway-ai";
import { voiceShapeResult } from "./voice-helpers";
import { watchVoiceMembership } from "./voice-membership";

const VoiceAgentBase = withVoice(Agent<Cloudflare.Env>);

export class KernelVoiceDO extends VoiceAgentBase {
	static options = { hibernate: false, sendIdentityOnConnect: false };

	transcriber = new WorkersAIFluxSTT(this.voiceAi("voice-stt"), {
		eotTimeoutMs: 3000,
	});
	tts = new WorkersAITTS(this.voiceAi("voice-tts"));

	#sessions = new KernelVoiceSessions();
	#membershipWatches = new Map<string, () => void>();
	#speakerGate = new SingleSpeakerGate();
	#activeConnectionId: string | null = null;
	#activeContext: KernelVoiceContext | null = null;

	constructor(...args: ConstructorParameters<typeof VoiceAgentBase>) {
		super(...args);
		installVoiceWireGuard(this, {
			log: (event, fields) => this.#vlog(event, fields),
		});
	}

	/** Read-only operator RPC: the saved words of past calls. */
	billingReadCounts(from?: BillingReadPosition) {
		return countBillingReads(this.ctx.storage, from);
	}

	#vlog(event: string, fields?: Record<string, unknown>): void {
		const dev =
			(this.env as { ENVIRONMENT?: string }).ENVIRONMENT === "development";
		const safe =
			dev || !fields
				? fields
				: Object.fromEntries(
						Object.entries(fields).filter(([key]) => key !== "preview"),
					);
		console.log(`[KernelVoiceDO] ${event}`, safe ? JSON.stringify(safe) : "");
	}

	private voiceAi(channel: VoiceChannel) {
		return createKernelVoiceAi(
			this.env,
			channel,
			() => this.#activeContext,
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override createTranscriber(connection: Connection): Transcriber | null {
		return createInstrumentedVoiceTranscriber({
			base: this.transcriber,
			fields: () => ({
				conn: connection.id,
				orgId: this.#sessions.get(connection)?.organizationId,
			}),
			log: (event, fields) => this.#vlog(event, fields),
		});
	}

	override async onConnect(
		connection: Connection,
		ctx: ConnectionContext,
	): Promise<void> {
		const stop = await watchVoiceMembership(connection, ctx.request, this.env);
		if (!stop) return;
		this.#membershipWatches.set(connection.id, stop);
		(connection as { binaryType?: string }).binaryType = "arraybuffer";
		try {
			this.#sessions.set(
				connection,
				createKernelVoiceContext(ctx.request, this.name, connection.id),
			);
		} catch (err) {
			logKernelVoiceFailure("voice.context_capture_failed", err, {
				connectionId: connection.id,
			});
		}
		await super.onConnect(connection, ctx);
	}

	override beforeCallStart(connection: Connection): boolean {
		const ctx = this.#sessions.get(connection);
		if (!ctx) {
			logKernelVoiceEvent("voice.call_context_missing", {
				stage: "before_call_start",
				connectionId: connection.id,
			});
			return false;
		}
		const claimed = this.#speakerGate.tryClaim(connection, {
			fields: () => ({ conn: connection.id, orgId: ctx.organizationId }),
			log: (event, fields) => this.#vlog(event, fields),
		});
		if (claimed) {
			this.#activeConnectionId = connection.id;
			this.#activeContext = ctx;
		}
		return claimed;
	}

	override afterTranscribe(
		transcript: string,
		connection: Connection,
	): string | null {
		return filterVoiceUtterance(transcript, {
			fields: () => ({
				conn: connection.id,
				orgId: this.#sessions.get(connection)?.organizationId,
			}),
			log: (event, fields) => this.#vlog(event, fields),
		});
	}

	override async onCallStart(connection: Connection): Promise<void> {
		const ctx = this.#sessions.get(connection);
		if (ctx) ctx.providerStartedAt = Date.now();
		this.#vlog("call.start", {
			conn: connection.id,
			orgId: ctx?.organizationId,
			conversation: ctx?.conversationKey,
		});
		await super.onCallStart(connection);
	}

	override async onInterrupt(connection: Connection): Promise<void> {
		this.#vlog("interrupt", { conn: connection.id });
		await super.onInterrupt(connection);
	}

	override onError(connectionOrError: unknown, maybeError?: unknown): void {
		const isConnectionError = maybeError !== undefined;
		const connection = isConnectionError
			? (connectionOrError as Connection)
			: undefined;
		const error = isConnectionError ? maybeError : connectionOrError;
		const ctx = connection ? this.#sessions.get(connection) : undefined;
		logKernelVoiceFailure("voice.call_failed", error, {
			connectionId: connection?.id,
			organizationId: ctx?.organizationId,
		});
	}

	/**
	 * NON-STREAMING v1: run the kernel turn (persist-first via startKernelTurn),
	 * voice-shape the result. Latency ack: 2.5s timer fires speak("One moment…")
	 * if the turn has not resolved. Returns a plain string (the SDK sentence-chunks
	 * and TTS-synthesizes it).
	 */
	override async onTurn(
		transcript: string,
		context: VoiceTurnContext,
	): Promise<string> {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withCoreStore(
			this.env,
			() => this.#runTurn(transcript, context),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async #runTurn(
		transcript: string,
		context: VoiceTurnContext,
	): Promise<string> {
		const ctx = this.#sessions.get(context.connection);
		if (!ctx) {
			logKernelVoiceEvent("voice.call_context_missing", {
				stage: "turn",
				connectionId: context.connection.id,
			});
			return "Sorry, this voice call lost its session context. Please reconnect.";
		}

		// Increment turn counter for stable per-utterance runId
		ctx.turnCount = (ctx.turnCount ?? 0) + 1;
		const turnN = ctx.turnCount;
		const runId = `${ctx.callId}:turn:${turnN}`;

		this.#vlog("turn.start", {
			conn: context.connection.id,
			orgId: ctx.organizationId,
			chars: transcript.length,
			preview: transcript.slice(0, 120),
			turnN,
		});

		const startedAt = Date.now();

		// Latency ack: if turn takes >2.5s, speak "One moment…" once.
		let ackSent = false;
		const ackTimer = setTimeout(() => {
			if (!ackSent) {
				ackSent = true;
				this.speak(context.connection, "One moment…").catch(() => {});
			}
		}, 2500);

		try {
			const { createContext } = await import("../rpc/context");
			const turnContext = createContext(
				new Request("https://kernel-voice.internal/turn"),
				this.env,
			);

			// Loaded here rather than imported at module scope: these reach the
			// oRPC router graph, which would then be evaluated on every cold
			// isolate. See src/kernel/kernel-lazy.ts.
			const { startKernelTurn, buildKernelTurnWorkDeps } =
				await loadKernelTurnDelegation();
			const { runKernelTurnWork } = await loadTurnWork();

			// Persist-first (same as the HTTP path): startKernelTurn inserts
			// message.received + run.started + run row before the turn body runs.
			// The stable runId makes this idempotent.
			const turnInput = await startKernelTurn(turnContext, {
				organizationId: ctx.organizationId,
				conversationId: ctx.conversationKey,
				content: transcript,
				descopeUserId: ctx.descopeUserId ?? undefined,
				// The voice route admits only the person's own verified session.
				startedByPerson: true,
				runId,
				source: "kernelVoice.onTurn",
			});

			const result = await runKernelTurnWork(
				buildKernelTurnWorkDeps(turnContext),
				turnInput,
			);

			clearTimeout(ackTimer);

			const spoken = voiceShapeResult(result);
			this.#vlog("turn.done", {
				conn: context.connection.id,
				orgId: ctx.organizationId,
				ms: Date.now() - startedAt,
				status: result.status,
				spokenChars: spoken.length,
				turnN,
			});
			return spoken;
		} catch (err) {
			clearTimeout(ackTimer);
			logKernelVoiceFailure("voice.turn_failed", err, {
				connectionId: context.connection.id,
				organizationId: ctx.organizationId,
			});
			return "I ran into a problem reaching the kernel. Please try again in a moment.";
		}
	}

	override async onCallEnd(connection: Connection): Promise<void> {
		this.#speakerGate.release(connection);
		if (this.#activeConnectionId === connection.id) {
			this.#activeConnectionId = null;
			this.#activeContext = null;
		}
		const ctx = this.#sessions.get(connection);
		if (ctx) await recordKernelVoiceSttUsage(this.env, ctx, Date.now());
		this.#sessions.delete(connection);
		if (ctx) {
			this.#vlog("call.end", {
				conn: connection.id,
				orgId: ctx.organizationId,
				ms: Date.now() - ctx.startedAt,
				turns: ctx.turnCount,
			});
		}
	}

	override onClose(connection: Connection, ...rest: unknown[]): void {
		this.#membershipWatches.get(connection.id)?.();
		this.#membershipWatches.delete(connection.id);
		const ctx = this.#sessions.get(connection);
		if (this.#activeConnectionId === connection.id) {
			this.#activeConnectionId = null;
			this.#activeContext = null;
		}
		if (this.#speakerGate.release(connection)) {
			this.#vlog("call.speaker_slot_cleared", {
				conn: connection.id,
				reason: "socket_close",
			});
		}
		if (ctx) {
			this.ctx.waitUntil(recordKernelVoiceSttUsage(this.env, ctx, Date.now()));
		}
		this.#sessions.delete(connection);
		(super.onClose as ((...args: unknown[]) => unknown) | undefined)?.(
			connection,
			...rest,
		);
	}
}
