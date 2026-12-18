import { asRecord } from "@tedix/api-contract/utils/is-record";

type JsonRpcMessage =
	| { method: string; params: Record<string, unknown>; id?: number }
	| { id: unknown; result: unknown }
	| { id: unknown; error: { code: number; message: string } };

type AcpFrame =
	| {
			type: "request";
			method: string;
			params: Record<string, unknown>;
			id: unknown;
	  }
	| { type: "notification"; method: string; params: Record<string, unknown> }
	| { type: "result"; id: number; result: Record<string, unknown> }
	| { type: "error"; id: number; error: Error };

export function encodeAcpFrame(message: JsonRpcMessage): string {
	return JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
}

export function decodeAcpFrame(line: string): AcpFrame | undefined {
	const message = asRecord(JSON.parse(line));
	if (!message) return;
	const { method, id } = message;
	if (typeof method === "string") {
		const params = asRecord(message.params) ?? {};
		return id === undefined
			? { type: "notification", method, params }
			: { type: "request", method, params, id };
	}
	if (typeof id !== "number") return;
	if (message.error)
		return {
			type: "error",
			id,
			error: new Error(JSON.stringify(message.error)),
		};
	const result = asRecord(message.result);
	return result
		? { type: "result", id, result }
		: { type: "error", id, error: new Error("Malformed ACP response") };
}
