import type { Session } from "electron";

export class OsCallError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

export type OsStreamPhase =
	| "request"
	| "response"
	| "first-step"
	| "follow-ups";

export class OsStreamTimeout extends Error {
	constructor(readonly phase: OsStreamPhase) {
		super(`Tedix stream timed out: ${phase}`);
	}
}

/** The connection broke, as opposed to Tedix answering or the person stopping. */
export class OsStreamInterrupted extends Error {
	constructor() {
		super("Tedix stream lost its connection");
	}
}

// Chromium's names for a connection that was never made or did not last.
const lostConnection =
	/^net::ERR_(?:NETWORK_CHANGED|NETWORK_IO_SUSPENDED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|CONNECTION_(?:RESET|CLOSED|ABORTED|REFUSED|FAILED|TIMED_OUT)|TIMED_OUT|EMPTY_RESPONSE|INCOMPLETE_CHUNKED_ENCODING|CONTENT_LENGTH_MISMATCH|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|HTTP2_PING_FAILED|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR)\b/;

const unreadable = "Tedix sent a reply that couldn’t be read. Try again.";
const requestTimeoutMs = 60_000;

function post(
	session: Session,
	origin: string,
	path: string,
	input: object,
	signal: AbortSignal,
) {
	return session.fetch(`${origin}/api/rpc/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ json: input }),
		credentials: "include",
		cache: "no-store",
		redirect: "error",
		signal,
	});
}

const isObject = (payload: unknown): payload is Record<string, unknown> =>
	payload !== null && typeof payload === "object" && !Array.isArray(payload);

function failure(payload: unknown, status: number) {
	const error = isObject(payload) ? payload : {};
	return new OsCallError(
		typeof error.code === "string" ? error.code : String(status),
		typeof error.message === "string"
			? error.message
			: status >= 500
				? "Tedix is unavailable right now. Try again in a few minutes."
				: unreadable,
	);
}

/** Calls Tedix as the person, through the signed-in OS page's own session. */
export async function osCall<T>(
	session: Session,
	origin: string,
	path: string,
	input: object,
	signal?: AbortSignal,
): Promise<T> {
	const timeout = AbortSignal.timeout(requestTimeoutMs);
	const response = await post(
		session,
		origin,
		path,
		input,
		signal ? AbortSignal.any([signal, timeout]) : timeout,
	);
	const body = (await response.json().catch(() => null)) as {
		json?: unknown;
	} | null;
	const payload = body?.json;
	if (!response.ok) throw failure(payload, response.status);
	if (!isObject(payload)) throw new OsCallError("BAD_RESPONSE", unreadable);
	return payload as T;
}

/**
 * Reads a reply that Tedix sends in parts, each as soon as it is ready. Ends
 * only when Tedix closed the reply: one that broke off, timed out or was
 * refused throws, also after parts that already arrived. Stopping early ends
 * the request.
 */
export async function* osStream<T>(
	session: Session,
	origin: string,
	path: string,
	input: object,
	signal: AbortSignal,
	onTimeout?: (phase: OsStreamPhase) => void,
): AsyncGenerator<T, void, void> {
	const stop = new AbortController();
	const timeout = AbortSignal.timeout(requestTimeoutMs);
	const request = AbortSignal.any([signal, stop.signal, timeout]);
	let phase: OsStreamPhase = "request";
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		request.throwIfAborted();
		const response = await post(session, origin, path, input, request);
		request.throwIfAborted();
		phase = "response";
		if (!response.ok) {
			const body = (await response.json().catch(() => null)) as {
				json?: unknown;
			} | null;
			throw failure(body?.json, response.status);
		}
		if (response.headers.get("content-type")?.includes("text/event-stream"))
			reader = response.body?.getReader();
		if (!reader) throw new OsCallError("BAD_RESPONSE", unreadable);
		phase = "first-step";
		const decoder = new TextDecoder();
		let buffer = "";
		for (;;) {
			const { done, value } = await reader.read();
			request.throwIfAborted();
			if (done) throw new OsCallError("BAD_RESPONSE", unreadable);
			buffer += decoder.decode(value, { stream: true });
			for (let end; (end = buffer.indexOf("\n\n")) >= 0;) {
				let event = "message";
				let data = "";
				for (const line of buffer.slice(0, end).split("\n"))
					if (line.startsWith("event:")) event = line.slice(6).trim();
					else if (line.startsWith("data:")) data += line.slice(5).trim();
				buffer = buffer.slice(end + 2);
				if (event === "close") return;
				// A line that only keeps the connection open.
				if (!data && event === "message") continue;
				let payload: unknown;
				try {
					payload = (JSON.parse(data) as { json?: unknown } | null)?.json;
				} catch {
					throw new OsCallError("BAD_RESPONSE", unreadable);
				}
				if (event === "error") throw failure(payload, 500);
				if (event !== "message" || !isObject(payload))
					throw new OsCallError("BAD_RESPONSE", unreadable);
				request.throwIfAborted();
				yield payload as T;
				phase = "follow-ups";
				request.throwIfAborted();
			}
		}
	} catch (error) {
		if (request.aborted && request.reason === timeout.reason) {
			onTimeout?.(phase);
			throw new OsStreamTimeout(phase);
		}
		if (
			!request.aborted &&
			error instanceof Error &&
			lostConnection.test(error.message)
		)
			throw new OsStreamInterrupted();
		throw error;
	} finally {
		// Electron's body reader can cancel without closing the HTTP request.
		// Abort the transport as well so the next task can use its connection.
		stop.abort();
		void reader?.cancel().catch(() => {});
		reader?.releaseLock();
	}
}
