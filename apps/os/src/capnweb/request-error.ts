import { RpcCallError } from "@tedix/api-client/internal";

/**
 * A refusal the PEER is allowed to read: contract violations and this root's
 * own limits. Every other failure (upstream oRPC text, binding-absent detail,
 * anything thrown by `callRpc`) is redacted by `mount.ts`'s `onSendError`,
 * which passes exactly this class through by name.
 */
export class CapnRequestError extends Error {
	/** The API's refusal code; the browser reads it to say "not sent". */
	readonly code?: string;

	constructor(message: string, code?: string) {
		super(message);
		this.name = CAPN_REQUEST_ERROR_NAME;
		if (code) this.code = code;
	}
}

/**
 * The API's own reason for refusing a message before anything ran (a 4xx it
 * wrote for the caller, such as "requires a human approval"). The person needs
 * that reason; without it the refusal reads as a broken connection. Anything
 * else, including a 401 and every 5xx, stays redacted.
 */
export function enqueueRefusal(error: unknown): CapnRequestError | null {
	if (
		!(error instanceof RpcCallError) ||
		error.status < 400 ||
		error.status >= 500 ||
		error.status === 401
	)
		return null;
	try {
		const body = (
			JSON.parse(error.detail) as {
				json?: { defined?: unknown; code?: unknown; message?: unknown };
			}
		).json;
		return body?.defined === true &&
			typeof body.code === "string" &&
			typeof body.message === "string"
			? new CapnRequestError(body.message, body.code)
			: null;
	} catch {
		return null;
	}
}

/** Serialized `Error.name` of {@link CapnRequestError}; read by `mount.ts`. */
export const CAPN_REQUEST_ERROR_NAME = "CapnRequestError";
