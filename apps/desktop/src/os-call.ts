import type { Session } from "electron";

export class OsCallError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

const unreadable = "Tedix sent a reply that couldn’t be read. Try again.";

function post(
	session: Session,
	origin: string,
	path: string,
	input: object,
	signal?: AbortSignal,
) {
	return session.fetch(`${origin}/api/rpc/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ json: input }),
		credentials: "include",
		cache: "no-store",
		redirect: "error",
		signal: signal
			? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
			: AbortSignal.timeout(60_000),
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
	const response = await post(session, origin, path, input, signal);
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
	signal?: AbortSignal,
): AsyncGenerator<T, void, void> {
	const response = await post(session, origin, path, input, signal);
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as {
			json?: unknown;
		} | null;
		throw failure(body?.json, response.status);
	}
	const reader = response.headers
		.get("content-type")
		?.includes("text/event-stream")
		? response.body?.getReader()
		: undefined;
	if (!reader) {
		await response.body?.cancel().catch(() => {});
		throw new OsCallError("BAD_RESPONSE", unreadable);
	}
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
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
				if (!data) continue;
				let payload: unknown;
				try {
					payload = (JSON.parse(data) as { json?: unknown } | null)?.json;
				} catch {
					throw new OsCallError("BAD_RESPONSE", unreadable);
				}
				if (event === "error") throw failure(payload, 500);
				if (event !== "message" || !isObject(payload))
					throw new OsCallError("BAD_RESPONSE", unreadable);
				yield payload as T;
			}
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
}
