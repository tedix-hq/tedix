import { PRODUCT_SESSION_BROKER_POLICIES } from "@tedix/auth/mount-session-broker";
import type { SessionBrokerRpc } from "@tedix/auth/session-broker";

export const CMS_BROKER_SESSION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.cms.productCookie;
export const CMS_BROKER_START_PATH = "/_emdash/api/auth/session-broker/start";
export const CMS_BROKER_CALLBACK_PATH =
	"/_emdash/api/auth/session-broker/callback";
/**
 * Same-origin bounce in front of `start`. A signed-out visitor who arrives from
 * the OS Sites page (or any other site) carries cross-origin provenance, which
 * `start` rejects; this page re-issues the navigation from the CMS origin.
 */
export const CMS_BROKER_CONTINUE_PATH =
	"/_emdash/api/auth/session-broker/continue";
export const CMS_FORWARDED_USER_AUTH_HEADER = "X-Tedix-CMS-Forwarded-User-Auth";

export interface CmsSessionBrokerEnv {
	CMS_SESSION_BROKER?: SessionBrokerRpc;
	ENVIRONMENT?: string;
}

export interface CmsProductSessionDiagnostic {
	audienceMatchesProject: boolean;
	dctMatchesTenant: boolean;
	expiresInFuture: boolean;
	hasEmail: boolean;
	hasSubject: boolean;
	issuerMatchesProject: boolean;
	issuerIsProjectId: boolean;
}

export function safeAdminRedirect(value: string | null): string {
	return value?.startsWith("/_emdash/admin") &&
		!value.startsWith("//") &&
		!value.includes("\\") &&
		!value.includes("#") &&
		value.length < 2048
		? value
		: "/_emdash/admin";
}
