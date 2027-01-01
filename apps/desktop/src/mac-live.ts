/**
 * The live voice and screen session of Control Mac through Tedix Cloud.
 *
 * The page connects its microphone and display to the model directly; this
 * connection to Tedix opens that session, keeps it alive and ends it. When it
 * is gone the session is over, so the page must close its own connection too.
 */
import type { Session } from "electron";
import { noOrganizationOpen } from "./mac-assist-result";
import { isOrganizationsHost } from "./navigation";

const LIVE_URL = "wss://api.tedix.dev/kernel/voice/live";
const PING_MS = 15_000;
/** Voice sign-ins last ten minutes; two renewals fit into that. */
const RENEW_MS = 4 * 60_000;
const START_TIMEOUT_MS = 30_000;
const OFFLINE = "The connection to Tedix was lost, so the live session ended.";
const FAILED = "Could not reach Tedix. Check your connection and try again.";

type LiveMessage =
	| { type: "ready"; sdp: string }
	| { type: "usage"; seconds: number }
	| { type: "refused"; code: string; message: string }
	| { type: "ended"; reason: string; seconds: number; message: string }
	| { type: "pong" };

export interface MacLive {
	start(
		sdp: string,
		teach: boolean,
	): Promise<{ sdp: string } | { error: string }>;
	stop(): void;
}

/** `current` throws when the person signed out or switched organization. */
export function openMacLive(
	current: () => { session: Session; origin: string },
	on: {
		usage?(seconds: number): void;
		/** "idle": nobody spoke for a while; open a new one at the next words. */
		ended(reason: string, message: string): void;
		/** True while a task runs, which keeps a quiet session open. */
		acting(): boolean;
	},
	signal: AbortSignal,
): MacLive {
	let socket: WebSocket | undefined;
	let over = false;
	let settle:
		| ((result: { sdp: string } | { error: string }) => void)
		| undefined;
	const timers: ReturnType<typeof setInterval>[] = [];

	const send = (message: object) => {
		if (socket?.readyState === WebSocket.OPEN)
			socket.send(JSON.stringify(message));
	};
	const finish = (message: string, reason = "stopped") => {
		if (over) return;
		over = true;
		timers.forEach(clearInterval);
		signal.removeEventListener("abort", stop);
		send({ type: "stop" });
		// Closing alone ends the session as well.
		socket?.close(1000);
		if (settle) settle({ error: message });
		else on.ended(reason, message);
		settle = undefined;
	};
	const stop = () => finish("The live session ended.");
	const signedIn = () => {
		try {
			return current();
		} catch {
			return undefined;
		}
	};
	async function token() {
		const { session, origin } = current();
		const response = await session.fetch(origin + "/api/kernel/ws-token", {
			credentials: "include",
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
		});
		if (response.status === 403 && isOrganizationsHost(origin))
			throw Error(noOrganizationOpen);
		if (!response.ok) throw Error("Voice sign-in failed");
		const body = (await response.json()) as { token?: unknown };
		if (typeof body.token !== "string") throw Error("Voice sign-in failed");
		current();
		return body.token;
	}
	const receive = (message: LiveMessage) => {
		if (message.type === "ready") {
			settle?.({ sdp: message.sdp });
			settle = undefined;
		} else if (message.type === "usage") on.usage?.(message.seconds);
		else if (message.type === "refused" || message.type === "ended")
			finish(
				message.message,
				message.type === "ended" ? message.reason : message.code,
			);
	};

	return {
		stop,
		async start(sdp, teach) {
			signal.addEventListener("abort", stop);
			let bearer: string;
			try {
				signal.throwIfAborted();
				bearer = await token();
			} catch (error) {
				const message =
					error instanceof Error && error.message === noOrganizationOpen
						? noOrganizationOpen
						: "Sign in to Tedix again to use live voice.";
				finish(message);
				return { error: message };
			}
			if (over) return { error: "The live session ended." };
			return new Promise((resolve) => {
				settle = resolve;
				const live = new WebSocket(LIVE_URL, `bearer-${bearer}`);
				socket = live;
				const slow = setTimeout(
					() => settle && finish(FAILED),
					START_TIMEOUT_MS,
				);
				live.addEventListener("open", () =>
					send({ type: "start", sdp, teach }),
				);
				live.addEventListener("message", (event) => {
					try {
						receive(JSON.parse(String(event.data)) as LiveMessage);
					} catch {
						// Not a message of this session.
					}
				});
				live.addEventListener("close", () => {
					clearTimeout(slow);
					finish(settle ? FAILED : OFFLINE, "connection_lost");
				});
				timers.push(
					setInterval(() => {
						if (signedIn()) send({ type: "ping", acting: on.acting() });
						else finish("Sign in to Tedix again to use live voice.");
					}, PING_MS),
					setInterval(() => {
						// A failed renewal is tried again; the server ends an expired sign-in.
						void token().then(
							(fresh) => send({ type: "token", token: fresh }),
							() => {},
						);
					}, RENEW_MS),
				);
			});
		},
	};
}
