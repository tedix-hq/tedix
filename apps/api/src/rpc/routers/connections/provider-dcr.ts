import { ORPCError } from "@orpc/server";
import type {
	ConnectionProviderDcrException,
	ConnectionProviderDcrExceptionRecord,
} from "@tedix/api-contract/schemas/connection-provider-config";
import { DESCOPE_DEFAULT_BASE_URL } from "@tedix/auth/types";
import { ErrorCodes, createError } from "../../orpc";

// Tedix-fallback DCR redirect. Must use the same Descope host as the providers'
// default callbackDomain (DESCOPE_DEFAULT_BASE_URL, the custom domain) so the
// registered redirect and the authorize redirect agree — otherwise OAuth fails
// with redirect_uri mismatch on the useDcr:false fallback path.
export const DESCOPE_OUTBOUND_CALLBACK_DOMAIN = new URL(
	DESCOPE_DEFAULT_BASE_URL,
).host;
const DESCOPE_OUTBOUND_CALLBACK_URL = `${DESCOPE_DEFAULT_BASE_URL}/v1/outbound/oauth/callback`;

export function isDescopeDcrRegistrationError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	const normalized = message.toLowerCase();
	return (
		message.includes("E152006") ||
		normalized.includes("dynamic client registration") ||
		normalized.includes("oauth metadata with url fetch failed")
	);
}

const DCR_EXCEPTION_MAX_DAYS = 366;

/**
 * Dynamic Client Registration is deprecated (MCP 2026-07-28). Every path that
 * would register a new upstream OAuth client dynamically, whether Descope
 * registers it or Tedix does and stores it as a static client, needs a
 * recorded reason and a review date no more than a year out.
 */
export function requireDcrException(input: {
	providerId: string;
	exception: ConnectionProviderDcrException | undefined;
	recordedBy: string | null;
	now?: Date;
}): ConnectionProviderDcrExceptionRecord {
	const now = input.now ?? new Date();
	if (!input.exception) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Provider ${input.providerId} would use Dynamic Client Registration, which is deprecated. Prefer an upstream with client ID metadata document support; otherwise pass dcrException { justification, reviewBy } to record why DCR is needed and when to review it.`,
		);
	}
	const today = now.toISOString().slice(0, 10);
	const latest = new Date(now.getTime() + DCR_EXCEPTION_MAX_DAYS * 86_400_000)
		.toISOString()
		.slice(0, 10);
	if (input.exception.reviewBy <= today || input.exception.reviewBy > latest) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`dcrException.reviewBy must be after ${today} and no later than ${latest}`,
		);
	}
	return {
		justification: input.exception.justification,
		reviewBy: input.exception.reviewBy,
		recordedAt: now.toISOString(),
		recordedBy: input.recordedBy,
	};
}

export const MCP_DCR_TIMEOUT_MS = 10_000;
export const MCP_DCR_MAX_RESPONSE_BYTES = 64 * 1024;

/** Settles when `work` does, or rejects as soon as `signal` aborts, even if `work` ignores it. */
function raceAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		if (signal.aborted) return onAbort();
		signal.addEventListener("abort", onAbort, { once: true });
		work().then(resolve, reject);
	});
}

async function readCappedText(response: Response): Promise<string> {
	const tooLarge = () =>
		createError(
			ErrorCodes.BAD_GATEWAY,
			`Upstream MCP DCR response exceeds ${MCP_DCR_MAX_RESPONSE_BYTES} bytes`,
		);
	if (
		Number(response.headers.get("content-length")) > MCP_DCR_MAX_RESPONSE_BYTES
	) {
		await response.body?.cancel();
		throw tooLarge();
	}
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MCP_DCR_MAX_RESPONSE_BYTES) throw tooLarge();
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

export async function registerMcpOAuthClientForDescope(input: {
	dcrUrl: string;
	name: string;
	tokenEndpointAuthMethodsSupported?: string[];
	fetchFn?: typeof fetch;
}): Promise<{
	clientId: string;
	clientSecret?: string;
	tokenEndpointAuthMethod: string;
	expiresAt?: number;
}> {
	const fetchFn = input.fetchFn ?? fetch;
	const supportedMethods = input.tokenEndpointAuthMethodsSupported ?? [];
	const tokenEndpointAuthMethod = supportedMethods.includes(
		"client_secret_post",
	)
		? "client_secret_post"
		: supportedMethods.includes("none")
			? "none"
			: "client_secret_post";
	const signal = AbortSignal.timeout(MCP_DCR_TIMEOUT_MS);
	let bodyText: string;
	try {
		bodyText = await raceAbort(signal, async () => {
			const res = await fetchFn(input.dcrUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
				},
				body: JSON.stringify({
					client_name: `Tedix ${input.name} AIH`,
					redirect_uris: [DESCOPE_OUTBOUND_CALLBACK_URL],
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
					token_endpoint_auth_method: tokenEndpointAuthMethod,
				}),
				redirect: "manual",
				signal,
			});
			if (res.status >= 300 && res.status < 400) {
				await res.body?.cancel();
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					`Upstream MCP DCR registration redirected (${res.status}); redirects are not followed`,
				);
			}
			if (!res.ok) {
				void res.body?.cancel().catch(() => undefined);
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					`Upstream MCP DCR registration failed (${res.status})`,
				);
			}
			return readCappedText(res);
		});
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			signal.aborted
				? `Upstream MCP DCR registration timed out after ${MCP_DCR_TIMEOUT_MS}ms`
				: "Upstream MCP DCR registration request failed",
		);
	}
	let body: Record<string, unknown> = {};
	try {
		const parsed: unknown = bodyText ? JSON.parse(bodyText) : null;
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed)
		) {
			body = parsed as Record<string, unknown>;
		}
	} catch {
		body = {};
	}
	const clientId = typeof body.client_id === "string" ? body.client_id : null;
	const clientSecret =
		typeof body.client_secret === "string" ? body.client_secret : undefined;
	if (!clientId) {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Upstream MCP DCR response missing client_id",
		);
	}
	if (tokenEndpointAuthMethod !== "none" && !clientSecret) {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Upstream MCP DCR response missing client_secret",
		);
	}
	const expiresAt =
		typeof body.client_secret_expires_at === "number"
			? body.client_secret_expires_at
			: undefined;
	return {
		clientId,
		clientSecret,
		tokenEndpointAuthMethod,
		expiresAt,
	};
}
