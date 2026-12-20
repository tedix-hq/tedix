import { readTextCapped } from "@tedix/worker-kit/capped-body";

const MAX_PORTABLE_CALL_BYTES = 32_000;
export const PORTABLE_CALLABLE =
	/^([a-z][a-z0-9_]{1,127})\.([a-z][a-z0-9_]{1,127})$/;

export interface PortableCallInput {
	token: string;
	routeId: string;
	callable: string;
	args: Record<string, unknown>;
	refererPathname: string;
}

export function portableFailure(status: number, error: string): Response {
	return Response.json(
		{ error },
		{ status, headers: { "Cache-Control": "private, no-store" } },
	);
}

/** Checks a same-origin portable call and returns its exact input or the refusal. */
export async function readPortableCall(
	request: Request,
	url: URL,
): Promise<PortableCallInput | Response> {
	if (request.method !== "POST" || request.headers.get("Origin") !== url.origin)
		return portableFailure(403, "Same-origin POST required");
	if (
		request.headers.get("Content-Type")?.split(";", 1)[0]?.trim() !==
		"application/json"
	)
		return portableFailure(415, "JSON request required");
	const referer = request.headers.get("Referer");
	if (!referer) return portableFailure(403, "Current page route required");
	let refererPathname: string;
	try {
		const page = new URL(referer);
		if (page.origin !== url.origin)
			return portableFailure(403, "Page origin mismatch");
		refererPathname = page.pathname;
	} catch {
		return portableFailure(403, "Invalid page route");
	}
	let body: string | null;
	try {
		body = await readTextCapped(request, MAX_PORTABLE_CALL_BYTES);
	} catch {
		return portableFailure(400, "Unreadable portable call");
	}
	if (body === null) return portableFailure(413, "Portable call is too large");
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return portableFailure(400, "Invalid portable call");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return portableFailure(400, "Invalid portable call");
	const input = parsed as Record<string, unknown>;
	if (
		typeof input.token !== "string" ||
		input.token.length < 1 ||
		input.token.length > 24_000 ||
		typeof input.routeId !== "string" ||
		!/^[a-z][a-z0-9_-]{0,79}$/.test(input.routeId) ||
		typeof input.callable !== "string" ||
		!PORTABLE_CALLABLE.test(input.callable) ||
		!input.args ||
		typeof input.args !== "object" ||
		Array.isArray(input.args) ||
		Object.keys(input).some(
			(key) => !["token", "routeId", "callable", "args"].includes(key),
		)
	)
		return portableFailure(400, "Invalid portable call");
	return {
		token: input.token,
		routeId: input.routeId,
		callable: input.callable,
		args: input.args as Record<string, unknown>,
		refererPathname,
	};
}
