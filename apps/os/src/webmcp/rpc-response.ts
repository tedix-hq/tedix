/** One JSON-RPC 2.0 response with private, uncached headers. */
export function rpcResponse(
	id: unknown,
	body: { result?: unknown; error?: { code: number; message: string } },
	status = 200,
): Response {
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: id ?? null, ...body }),
		{
			status,
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "private, no-store",
			},
		},
	);
}

export function rpcError(
	id: unknown,
	code: number,
	message: string,
	status = 200,
): Response {
	return rpcResponse(id, { error: { code, message } }, status);
}
