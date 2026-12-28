import type { DescopeFlowNext } from "@/shared/descope-byos-contract";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export type InboundConsentFlowFailure =
	| "expired-callback"
	| "invalid-session"
	| "lost-request"
	| "unknown";

function errorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

function isInvalidDescopeJwtFamily(error: unknown): boolean {
	return /E064006|JWT family ID invalidated/i.test(errorText(error));
}

function isExpiredDescopeOauthCallback(error: unknown): boolean {
	return /E061301|Failed to exchange OAuth code/i.test(errorText(error));
}

export function inboundConsentFlowFailure(
	error: unknown,
): InboundConsentFlowFailure {
	if (isInvalidDescopeJwtFamily(error)) return "invalid-session";
	if (isExpiredDescopeOauthCallback(error)) return "expired-callback";
	return "unknown";
}

function inboundConsentFlowError(result: unknown): unknown | null {
	const record = asRecord(result);
	if (!record) return null;
	if (record.ok === false) return record.error ?? record;
	return record.error ?? null;
}

export function inboundConsentContextError(
	context: Record<string, unknown>,
): unknown | null {
	return context.error ?? null;
}

export function inboundConsentDecisionError(error: unknown): string {
	const details =
		typeof error === "object" && error !== null
			? (error as { code?: unknown; status?: unknown })
			: null;
	if (details?.code === "UNAUTHORIZED" || details?.status === 401)
		return "Your Tedix session expired. Return to the application and sign in again.";
	if (details?.code === "FORBIDDEN" || details?.status === 403)
		return "This application or access selection could not be verified. Return to the application and check its OAuth client configuration and your organization access.";
	return "Could not save this consent decision. Please try again.";
}

export async function advanceInboundConsentFlow(
	next: DescopeFlowNext,
	interactionId: string,
	form: Record<string, unknown>,
): Promise<unknown | null> {
	try {
		return inboundConsentFlowError(await next(interactionId, form));
	} catch (error) {
		return error;
	}
}
