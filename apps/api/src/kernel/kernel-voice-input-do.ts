/**
 * The live voice and screen session of one person in one organization, for
 * Control Mac. The Mac holds a WebSocket here for as long as the session runs;
 * losing it, or the person's access, ends the session at the provider.
 *
 * Messages from the Mac: `{type:"start", sdp, teach?}`, `{type:"ping", acting?}`
 * every 15 seconds, with `acting` while a task runs on the Mac, `{type:"token", token}` with a fresh voice token before the last
 * one expires, and `{type:"stop"}`. Messages to it: `ready` with the answer,
 * `usage`, `pong`, `refused` and `ended`.
 */
import { DurableObject } from "cloudflare:workers";
import { runtimeInferenceDenialReason } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { RuntimeVoiceReceipt } from "@tedix/voice/billing";
import { z } from "zod";
import { DataResidencyError } from "../services/data-residency";
import { VoiceCreditRefusal } from "../services/voice-credit-pricing";
import { readPlatformServiceToken } from "./edge-auth";
import { logKernelVoiceFailure } from "./kernel-voice-log";
import {
	LIVE_CLIENT_TIMEOUT_MS,
	LIVE_END_MESSAGES,
	LIVE_PART_SECONDS,
	type LiveEndReason,
	LiveSession,
	type LiveSessionState,
} from "./live-session";
import {
	LIVE_SESSION_MODEL,
	type LiveProviderEnv,
	liveSessionProvider,
} from "./live-session-provider";
import { watchVoiceMembership } from "./voice-membership";
import { KERNEL_WS_TOKEN_TTL_SECONDS, verifyKernelWsToken } from "./ws-token";

const STATE_KEY = "live-session";
const TICK_MS = 5_000;
/** A restarted object closes a session it left open after at most this long. */
const RECOVERY_MS = 60_000;

const clientMessage = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("start"),
		sdp: z.string().startsWith("v=0").max(64_000),
		teach: z.boolean().optional(),
	}),
	z.object({ type: z.literal("ping"), acting: z.boolean().optional() }),
	z.object({ type: z.literal("token"), token: z.string().max(4_000) }),
	z.object({ type: z.literal("stop") }),
]);

interface Person {
	organizationId: string;
	userId: string;
}
interface StoredSession extends Person {
	state: LiveSessionState;
}
interface Running {
	live: LiveSession;
	stop(reason: LiveEndReason): Promise<void>;
}

export class KernelVoiceInputDO extends DurableObject<CloudflareEnv> {
	#running: Running | null = null;

	override async fetch(request: Request): Promise<Response> {
		const person = {
			organizationId: request.headers.get("X-Kernel-Organization-Id") ?? "",
			userId: request.headers.get("X-Kernel-Descope-User-Id") ?? "",
		};
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
		server.accept();
		this.ctx.waitUntil(this.#serve(server, request, person));
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Retry unfinished closes even after the Mac's socket and timer are gone. */
	override async alarm(): Promise<void> {
		const live = this.#running?.live;
		if (live?.open) {
			await this.#wakeLater();
			await live.tick();
			return;
		}
		await this.#recover();
	}

	async #recover(): Promise<void> {
		const stored = await this.ctx.storage.get<StoredSession>(STATE_KEY);
		if (!stored) return;
		await this.#wakeLater();
		await this.#session(stored, {
			teach: false,
			tell: () => {},
			ended: () => {},
		}).recover(stored.state);
		await this.ctx.storage.deleteAlarm();
	}

	async #wakeLater(): Promise<void> {
		await this.ctx.storage.setAlarm(Date.now() + RECOVERY_MS);
	}

	#provider() {
		const provider = liveSessionProvider(
			this.env as unknown as LiveProviderEnv,
		);
		if (!provider) throw new Error("Live sessions are not configured");
		return provider;
	}

	async #serve(
		socket: WebSocket,
		request: Request,
		person: Person,
	): Promise<void> {
		let heardAt = Date.now();
		let accessUntil = Date.now() + KERNEL_WS_TOKEN_TTL_SECONDS * 1_000;
		let started = false;
		let finished = false;
		let stopWatching: (() => void) | null = null;
		const tell = (message: Record<string, unknown>) => {
			try {
				socket.send(JSON.stringify(message));
			} catch {
				// The Mac is gone; its close event ends the session.
			}
		};
		const finish = (message: Record<string, unknown>) => {
			if (finished) return;
			finished = true;
			clearInterval(timer);
			stopWatching?.();
			tell(message);
			try {
				socket.close(1000);
			} catch {
				// Already closed.
			}
		};
		let teach = false;
		const live = this.#session(person, {
			teach: () => teach,
			tell,
			ended: (reason, seconds) => {
				console.log({
					component: "kernel-voice",
					event: "live_session.ended",
					reason,
					seconds,
					organizationId: person.organizationId,
				});
				finish({
					type: "ended",
					reason,
					seconds,
					message: LIVE_END_MESSAGES[reason],
				});
			},
		});
		const stop = (reason: LiveEndReason) =>
			live
				.end(reason)
				.catch((error: unknown) =>
					logKernelVoiceFailure("live_session.end_failed", error),
				);
		const timer = setInterval(() => {
			const now = Date.now();
			if (now - heardAt >= LIVE_CLIENT_TIMEOUT_MS) void stop("connection_lost");
			else if (now >= accessUntil) void stop("signed_out");
			else void live.tick();
		}, TICK_MS);
		socket.addEventListener("close", () => void stop("connection_lost"));
		socket.addEventListener("error", () => void stop("connection_lost"));

		// One session per person: a new connection replaces the old one.
		const previous = this.#running;
		this.#running = { live, stop };
		const ready = (async () => {
			await previous?.stop("replaced");
			if (!previous) await this.#recover();
			stopWatching = await watchVoiceMembership(
				{ close: () => void stop("access_changed") },
				request,
				this.env,
			);
			if (finished) stopWatching?.();
			return stopWatching !== null;
		})();
		ready.catch(() => {});

		socket.addEventListener("message", (event) => {
			heardAt = Date.now();
			let parsed: unknown;
			try {
				parsed = JSON.parse(String(event.data));
			} catch {
				return;
			}
			const message = clientMessage.safeParse(parsed).data;
			if (!message || finished) return;
			if (message.type === "ping") {
				if (message.acting) live.acting();
				return tell({ type: "pong" });
			}
			if (message.type === "stop") return void stop("stopped");
			if (message.type === "token")
				return void verifyKernelWsToken(
					message.token,
					readPlatformServiceToken(this.env) ?? "",
				).then((token) => {
					if (
						token?.organizationId === person.organizationId &&
						token.descopeUserId === person.userId
					)
						accessUntil = token.exp * 1_000;
				});
			if (started) return;
			started = true;
			teach = message.teach === true;
			void (async () => {
				try {
					if (!(await ready) || finished) return;
					await this.#provider().prepare();
					await this.#wakeLater();
					if (finished) return;
					const receipt = await this.#admit(person);
					tell({
						type: "ready",
						...(await live.start(receipt, message.sdp)),
					});
				} catch (error) {
					finish({ type: "refused", ...refusal(error) });
				}
			})();
		});
	}

	#session(
		person: Person,
		mac: {
			teach: boolean | (() => boolean);
			tell(message: Record<string, unknown>): void;
			ended(reason: LiveEndReason, seconds: number): void;
		},
	): LiveSession {
		return new LiveSession({
			admit: async () => {
				try {
					return await this.#admit(person);
				} catch (error) {
					if (isRefusal(error)) return null;
					throw error;
				}
			},
			finish: async (receipt, outcome) => {
				const [{ withCoreStore }, { finishVoiceUsage }] = await Promise.all([
					import("@tedix/db/core-store/scope"),
					import("../services/voice-usage"),
				]);
				await withCoreStore(this.env, () =>
					finishVoiceUsage(this.env, {
						organizationId: person.organizationId,
						receipt,
						...outcome,
					}),
				);
			},
			open: (sdp) =>
				this.#provider().open({
					sdp,
					teach: typeof mac.teach === "function" ? mac.teach() : mac.teach,
					organizationId: person.organizationId,
				}),
			attach: (sessionId) => this.#provider().attach(sessionId),
			save: async (state) => {
				if (state)
					await this.ctx.storage.put<StoredSession>(STATE_KEY, {
						...person,
						state,
					});
				else await this.ctx.storage.delete(STATE_KEY);
			},
			tell: mac.tell,
			ended: mac.ended,
			fail: logKernelVoiceFailure,
			now: Date.now,
		});
	}

	/** Hold credits for the next part of the session on Tedix's own route. */
	async #admit(person: Person): Promise<RuntimeVoiceReceipt> {
		const [
			{ withCoreStore },
			{ admitVoiceRoute },
			{ azureVoiceDeploymentScope },
		] = await Promise.all([
			import("@tedix/db/core-store/scope"),
			import("../services/voice-routes"),
			import("@tedix/voice/billing"),
		]);
		const { resource } = this.#provider();
		const admitted = await withCoreStore(this.env, () =>
			admitVoiceRoute(
				this.env,
				{ ...person, source: "kernel" },
				{
					callId: crypto.randomUUID(),
					usageKind: "voice_live",
					unit: "seconds",
					estimatedQuantity: LIVE_PART_SECONDS,
					ownKeys: false,
					candidates: [
						{
							provider: "azure-openai",
							model: LIVE_SESSION_MODEL,
							deploymentScope: azureVoiceDeploymentScope(
								this.env,
								resource,
								LIVE_SESSION_MODEL,
							),
						},
					],
				},
			),
		);
		if (!admitted) throw new Error("No live session route was admitted");
		return admitted.receipt;
	}
}

/** A refusal by credits, limits or data residency, not a fault. */
function isRefusal(
	error: unknown,
): error is VoiceCreditRefusal | DataResidencyError {
	return (
		error instanceof VoiceCreditRefusal || error instanceof DataResidencyError
	);
}

const CREDITS_OFF =
	"Tedix credits are off for this organization, and live sessions need them. An organization owner can switch them on in Settings > Providers.";
/** Where the general wording speaks of chat replies or own keys. */
const LIVE_REFUSALS: Partial<Record<string, string>> = {
	monthly_credit_limit_reached:
		"There aren't enough Tedix credits left for a live session. An organization owner can buy a credit pack in Billing.",
	tedix_credits_off: CREDITS_OFF,
	TEDIX_CREDITS_OFF: CREDITS_OFF,
};

function refusal(error: unknown): { code: string; message: string } {
	if (isRefusal(error))
		return {
			code: error.code,
			message:
				LIVE_REFUSALS[error.code] ??
				(error instanceof VoiceCreditRefusal
					? runtimeInferenceDenialReason(error.code)
					: error.message.replace(`${error.code}: `, "")),
		};
	logKernelVoiceFailure("live_session.start_failed", error);
	return {
		code: "unavailable",
		message: "Tedix could not start the live session. Try again in a minute.",
	};
}
