import { readBytesCapped } from "./capped-body";

const TRACE_ID =
	/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Correlation is diagnostic only. Never retain arbitrary header content. */
export function traceIdFromHeaders(headers: Headers): string | undefined {
	const parent = /^00-([a-f0-9]{32})-(?!0{16})[a-f0-9]{16}-[a-f0-9]{2}$/.exec(
		headers.get("traceparent")?.trim().toLowerCase() ?? "",
	)?.[1];
	return parent && !/^0+$/.test(parent)
		? parent.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
		: undefined;
}

export function requestTraceId(headers: Headers): string {
	return traceIdFromHeaders(headers) ?? crypto.randomUUID();
}

function setTraceparent(headers: Headers, traceId: string) {
	const span = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
	headers.set(
		"traceparent",
		`00-${traceId.replaceAll("-", "").toLowerCase()}-${span}-01`,
	);
}

export function correlatedRequest(request: Request): {
	request: Request;
	traceId: string;
} {
	const headers = new Headers(request.headers);
	const inbound = traceIdFromHeaders(headers);
	const traceId = inbound ?? crypto.randomUUID();
	if (!inbound) setTraceparent(headers, traceId);
	return { request: new Request(request, { headers }), traceId };
}

/** Keep error bodies and HTTP status intact while making support references portable. */
export async function correlatedErrorResponse(
	response: Response,
	traceId: string,
	includeOrpcData = true,
): Promise<Response> {
	if (response.status < 400) return response;
	const headers = new Headers(response.headers);
	traceId = traceIdFromHeaders(headers) ?? traceId;
	setTraceparent(headers, traceId);
	const contentLength = headers.get("content-length");
	if (
		includeOrpcData &&
		contentLength !== null &&
		/^\d+$/.test(contentLength) &&
		Number(contentLength) <= MAX_ERROR_BODY_BYTES &&
		headers.get("content-type")?.includes("application/json")
	) {
		try {
			const bytes = await readBytesCapped(
				response.clone(),
				MAX_ERROR_BODY_BYTES,
			);
			const body =
				bytes &&
				(JSON.parse(new TextDecoder().decode(bytes)) as Record<
					string,
					unknown
				>);
			if (body && typeof body === "object" && !Array.isArray(body)) {
				if (typeof body.traceId === "string" && TRACE_ID.test(body.traceId)) {
					traceId = body.traceId;
					setTraceparent(headers, traceId);
				}
				const envelope = body.json as Record<string, unknown> | undefined;
				if (
					envelope &&
					typeof envelope === "object" &&
					typeof envelope.code === "string"
				) {
					if (
						!envelope.data ||
						(typeof envelope.data === "object" && !Array.isArray(envelope.data))
					)
						envelope.data = { ...(envelope.data as object), traceId };
				}
				headers.delete("content-length");
				return new Response(JSON.stringify(body), {
					status: response.status,
					statusText: response.statusText,
					headers,
				});
			}
		} catch {
			/* Non-JSON upstream failures still carry the response header. */
		}
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
