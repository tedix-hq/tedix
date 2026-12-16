import { isRecord } from "@tedix/api-contract/utils/is-record";

const CALLBACK_REASONS = [
	"connection_refused",
	"timeout",
	"tls_error",
	"http_4xx",
	"http_5xx",
	"challenge_failed",
] as const;
type CallbackReason = (typeof CALLBACK_REASONS)[number];

const AUTHORIZATION_UNAVAILABLE_MESSAGE =
	"Event authorization unavailable; retry shortly";
const AUTHORIZATION_UNAVAILABLE_DATA = { retryable: true, retryAfterMs: 5000 };

export class InteractionEventError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: Record<string, unknown>,
	) {
		super(message);
	}

	static invalidParams(message: string) {
		return new InteractionEventError(-32602, message);
	}

	static humanOAuthRequired() {
		return new InteractionEventError(-32024, "Human OAuth required");
	}

	static forbidden(message = "Forbidden") {
		return new InteractionEventError(-32024, message);
	}

	/** The authorizer could not answer; the caller keeps its access and retries. */
	static authorizationUnavailable() {
		return new InteractionEventError(
			-32603,
			AUTHORIZATION_UNAVAILABLE_MESSAGE,
			AUTHORIZATION_UNAVAILABLE_DATA,
		);
	}

	static unknownEvent(message = "Unknown event") {
		return new InteractionEventError(-32023, message, {
			kind: "event",
		});
	}

	static subscriptionLimit() {
		return new InteractionEventError(
			-32025,
			"Event subscription limit reached",
			{
				limit: "subscriptions",
			},
		);
	}

	static webhookUnsupported() {
		return new InteractionEventError(-32026, "Webhook delivery unavailable", {
			feature: "deliveryMode",
			value: "webhook",
		});
	}

	static callbackFailed(reason: CallbackReason) {
		return new InteractionEventError(-32027, "Callback verification failed", {
			reason,
		});
	}
}

/** Rebuild the public error from known fields, including across the DO boundary. */
export function eventErrorPayload(
	error: unknown,
	source: "local" | "subscriptionObject" = "local",
): { code: number; message: string; data?: Record<string, unknown> } {
	const local = error instanceof InteractionEventError ? error : undefined;
	const failure =
		local ??
		(source === "subscriptionObject" && isRecord(error) ? error : undefined);
	switch (failure?.code) {
		case -32601:
			return { code: -32601, message: local?.message ?? "Method not found" };
		case -32602:
			return {
				code: -32602,
				message: local?.message ?? "Invalid event parameters",
			};
		case -32023:
			return {
				code: -32023,
				message: local?.message ?? "Unknown event",
				data: { kind: "event" },
			};
		case -32024:
			return { code: -32024, message: local?.message ?? "Forbidden" };
		case -32025:
			return {
				code: -32025,
				message: "Event subscription limit reached",
				data: { limit: "subscriptions" },
			};
		case -32026:
			return {
				code: -32026,
				message: "Webhook delivery unavailable",
				data: { feature: "deliveryMode", value: "webhook" },
			};
		case -32027: {
			const reason = isRecord(failure.data) ? failure.data.reason : undefined;
			return {
				code: -32027,
				message: "Callback verification failed",
				data: {
					reason:
						CALLBACK_REASONS.find((value) => value === reason) ??
						"challenge_failed",
				},
			};
		}
		case -32603:
			if (isRecord(failure.data) && failure.data.retryable === true)
				return {
					code: -32603,
					message: AUTHORIZATION_UNAVAILABLE_MESSAGE,
					data: AUTHORIZATION_UNAVAILABLE_DATA,
				};
			return {
				code: -32603,
				message: local?.message ?? "Event operation unavailable",
			};
		default:
			return { code: -32603, message: "Event operation unavailable" };
	}
}

const CHATGPT_DRAFT_EVENT_CODES: Readonly<Record<number, number>> = {
	[-32023]: -32011,
	[-32024]: -32012,
	[-32027]: -32015,
};

/** OpenAI's MCP Events guide still requires the draft codes for ChatGPT.
 * The worker strips incoming trust headers and sets these from verified OAuth.
 * Match only the ChatGPT metadata documents identified by Cloudflare's clients.ts.
 */
export function webhookEventErrorCode(request: Request, code: number): number {
	if (request.headers.get("x-tedix-auth-type") !== "oauth") return code;
	const clientId = request.headers.get("x-tedix-auth-client-id");
	if (
		clientId === "https://chatgpt.com/oauth/client.json" ||
		(clientId !== null &&
			clientId !== "https://chatgpt.com/oauth/codex/client.json" &&
			/^https:\/\/chatgpt\.com\/oauth\/[A-Za-z0-9_-]+\/client\.json$/.test(
				clientId,
			))
	)
		return CHATGPT_DRAFT_EVENT_CODES[code] ?? code;
	return code;
}
