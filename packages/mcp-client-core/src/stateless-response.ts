import { isRecord } from "@tedix/api-contract/utils/is-record";
import { McpJsonRpcError } from "./stateless-headers";

export function parseMcpResponsePayload(
	text: string,
	method: string,
): { result?: unknown; error?: unknown } {
	const trimmed = text.trim();
	if (!trimmed) {
		throw new Error(`MCP ${method} returned an empty response`);
	}
	if (trimmed.startsWith("{")) {
		return JSON.parse(trimmed) as { result?: unknown; error?: unknown };
	}

	for (const event of trimmed.split(/\r?\n\r?\n/).reverse()) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();
		if (!data || data === "[DONE]") continue;
		if (data.startsWith("{")) {
			return JSON.parse(data) as { result?: unknown; error?: unknown };
		}
	}

	throw new Error(
		`MCP ${method} returned unsupported response content: ${trimmed.slice(0, 120)}`,
	);
}

export async function readMcpResponse(
	res: Response,
	method: string,
): Promise<unknown> {
	const text = await res.text();
	let payload: { result?: unknown; error?: unknown };
	try {
		payload = parseMcpResponsePayload(text, method);
	} catch (error) {
		if (!res.ok) {
			throw new Error(
				`Stateless MCP ${method} failed (${res.status}): ${text.slice(0, 500)}`,
				{ cause: error },
			);
		}
		throw error;
	}
	if (isRecord(payload.error) && typeof payload.error.code === "number") {
		throw new McpJsonRpcError(method, res.status, {
			code: payload.error.code,
			message:
				typeof payload.error.message === "string"
					? payload.error.message
					: undefined,
			data: payload.error.data,
		});
	}
	if (payload.error) {
		throw new Error(`MCP ${method} error: ${JSON.stringify(payload.error)}`);
	}
	if (!res.ok) {
		throw new Error(
			`Stateless MCP ${method} failed (${res.status}): ${text.slice(0, 500)}`,
		);
	}
	return payload.result;
}
