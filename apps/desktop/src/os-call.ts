import type { Session } from "electron";

export class OsCallError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/** Calls Tedix as the person, through the signed-in OS page's own session. */
export async function osCall<T>(
	session: Session,
	origin: string,
	path: string,
	input: object,
): Promise<T> {
	const response = await session.fetch(`${origin}/api/rpc/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ json: input }),
		credentials: "include",
		cache: "no-store",
		redirect: "error",
		signal: AbortSignal.timeout(60_000),
	});
	const body = (await response.json().catch(() => null)) as {
		json?: unknown;
	} | null;
	const payload = body?.json;
	const isObject =
		payload !== null && typeof payload === "object" && !Array.isArray(payload);
	if (!response.ok) {
		const error = isObject ? (payload as Record<string, unknown>) : {};
		throw new OsCallError(
			typeof error.code === "string" ? error.code : String(response.status),
			typeof error.message === "string"
				? error.message
				: `Tedix answered ${response.status}`,
		);
	}
	if (!isObject)
		throw new OsCallError(
			"BAD_RESPONSE",
			`Tedix sent an invalid ${path} reply`,
		);
	return payload as T;
}
