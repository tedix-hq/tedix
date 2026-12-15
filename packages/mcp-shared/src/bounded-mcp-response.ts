/** Limit decoded upstream body bytes before parsing or encoding them. */
export const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;

export class ResponseTooLargeError extends Error {
	constructor() {
		super(`Response too large (limit: ${MAX_MCP_RESPONSE_BYTES} bytes)`);
	}
}

export async function boundMcpResponse(
	response: Response,
	onLimit?: (error: ResponseTooLargeError) => void,
): Promise<Response> {
	if (!response.body) return response;
	if (Number(response.headers.get("Content-Length")) > MAX_MCP_RESPONSE_BYTES) {
		const error = new ResponseTooLargeError();
		void response.body.cancel(error).catch(() => {});
		onLimit?.(error);
		throw error;
	}
	const reader = response.body.getReader();
	let bytes = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const next = await reader.read();
					if (next.done) {
						controller.close();
						return;
					}
					bytes += next.value.byteLength;
					if (bytes > MAX_MCP_RESPONSE_BYTES) {
						const error = new ResponseTooLargeError();
						controller.error(error);
						// Cancellation may wait for a tee sibling or the underlying source.
						void reader.cancel(error).catch(() => {});
						onLimit?.(error);
						return;
					}
					controller.enqueue(next.value);
				} catch (error) {
					controller.error(error);
				}
			},
			cancel(reason) {
				return reader.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}
