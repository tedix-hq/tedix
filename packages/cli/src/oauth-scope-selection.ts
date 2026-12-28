import { computer } from "./computer";
import type { StoredOAuthTokens } from "@modelcontextprotocol/client";
import {
	CONSENT_PROTOCOL_SCOPES,
	HUMAN_CONNECT_CONSENT_SCOPES,
	isMemberConsentScope,
	isReadConsentScope,
	selectConnectConsentRequestScopes,
} from "@tedix/mcp-shared/auth/consent-scopes";
import { TEDI_MCP_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";

export const DEFAULT_TEDIX_CONNECT_MCP_URL =
	"https://connect.mcp.tedix.dev/mcp";
// Self-hosted installations point the CLI at their own connect surface; the
// env var is the product hostname's operator-facing override.
export const TEDIX_CONNECT_MCP_URL =
	process.env.TEDIX_CONNECT_MCP_URL?.trim() || DEFAULT_TEDIX_CONNECT_MCP_URL;
export function isMultiOrganizationMcpUrl(value: string): boolean {
	return value === TEDIX_CONNECT_MCP_URL;
}

/**
 * Managed MCP endpoints sit under the connect surface's `mcp.` host —
 * `connect.mcp.tedix.dev` yields the `mcp.tedix.dev` suffix. A custom
 * TEDIX_CONNECT_MCP_URL rebases the predicate on the installation's domain.
 */
export function isTedixHostedMcpUrl(
	value: string,
	connectUrl: string = TEDIX_CONNECT_MCP_URL,
): boolean {
	try {
		const url = new URL(value);
		const connectHost = new URL(connectUrl).hostname;
		const dot = connectHost.indexOf(".");
		const baseHost = dot === -1 ? "" : connectHost.slice(dot + 1);
		return (
			url.protocol === "https:" &&
			baseHost.length > 0 &&
			(url.hostname === baseHost || url.hostname.endsWith(`.${baseHost}`))
		);
	} catch {
		return false;
	}
}

export const INTERACTIVE_OAUTH_SCOPE_PROFILES = [
	"read",
	"member",
	"admin",
	"platform-admin",
] as const;

export type InteractiveOAuthScopeProfile =
	(typeof INTERACTIVE_OAUTH_SCOPE_PROFILES)[number];

const protocolScopes = new Set<string>(CONSENT_PROTOCOL_SCOPES);
const humanCapabilityScopes = new Set<string>([
	...HUMAN_CONNECT_CONSENT_SCOPES,
	...TEDI_MCP_SCOPES,
]);
const CONNECT_CONSENT_PROTOCOL_SCOPES = CONSENT_PROTOCOL_SCOPES.filter(
	(scope) => scope === "openid" || scope === "offline_access",
).join(" ");

/**
 * Select the permission envelope to present for human consent.
 *
 * Protected-resource metadata describes everything the server supports. It is
 * not a safe default grant: the MCP SDK requests every advertised scope when a
 * host omits `scope`, including Tedix's platform-admin capabilities. The chosen
 * profile fixes the exact request before the authorization flow begins.
 */
export function selectInteractiveOAuthScope(
	supportedScopes: readonly string[] | undefined,
	profile: InteractiveOAuthScopeProfile = "read",
): string {
	const advertised = [...new Set(supportedScopes ?? [])];
	const scopes = advertised.filter((scope) => {
		if (!scope) return false;
		if (profile === "read") return isReadConsentScope(scope);
		if (profile === "platform-admin") return true;
		if (profile === "member") return isMemberConsentScope(scope);
		// Discovery is untrusted inventory, not a permission classification.
		return protocolScopes.has(scope) || humanCapabilityScopes.has(scope);
	});
	if (scopes.length === 0) {
		throw new Error(
			`OAuth discovery returned no scopes usable by the ${profile} profile`,
		);
	}
	return scopes.join(" ");
}

/** What a person reads for a permission the organization does not offer. */
function permissionInWords(scope: string): string {
	const named: Record<string, string> = {
		"connections.read": "reading from connected apps",
		"connections.execute": "running tasks in connected apps",
		"connections.admin": "managing connected apps",
		"platform:admin": "platform administration",
	};
	return `${named[scope] ?? scope.replace(/^mcp:/, "")} (${scope})`;
}

/** Tells the person which chosen permissions this organization's sign-in goes on without. */
export function leftOutPermissionsNotice(
	leftOut: readonly string[],
	organization = "This organization",
): string {
	return `${organization} does not offer ${leftOut.map(permissionInWords).join(", ")}. The sign-in continues without ${leftOut.length === 1 ? "it" : "them"}.`;
}

/**
 * Exact scope choices are made before Descope creates its consent transaction.
 * A chosen permission the organization's gateway does not list is left out and
 * returned in `leftOut`, so the person can be told. Nothing is ever added.
 */
export function selectRequestedOAuthScope(
	supportedScopes: readonly string[] | undefined,
	requestedScopes: readonly string[],
): { scope: string; leftOut: string[] } {
	const supported = new Set(supportedScopes ?? []);
	const chosen = [...new Set(requestedScopes)];
	if (chosen.length === 0 || chosen.length !== requestedScopes.length) {
		throw new Error("Select at least one distinct OAuth permission.");
	}
	for (const scope of chosen) {
		if (
			!/^(?:mcp:[a-z0-9_-]+\.(?:read|write|admin)|connections\.(?:read|execute|admin)|platform:admin)$/.test(
				scope,
			)
		) {
			throw new Error(`${scope} is not a permission Tedix can ask for.`);
		}
	}
	const requested = chosen.filter((scope) => supported.has(scope));
	const leftOut = chosen.filter((scope) => !supported.has(scope));
	if (requested.length === 0) {
		throw new Error(
			`This organization offers none of the permissions you chose: ${leftOut.map(permissionInWords).join(", ")}. Choose others and sign in again.`,
		);
	}
	// Protocol scopes keep the refresh-backed CLI login usable. They grant no
	// additional MCP tool authority and are included only when advertised.
	for (const scope of CONSENT_PROTOCOL_SCOPES) {
		if (supported.has(scope)) requested.push(scope);
	}
	return { scope: requested.join(" "), leftOut };
}

/**
 * Connect's consent page owns the final permission choice. When discovery
 * advertises no capabilities, request only the protocol scopes needed to open
 * it; the person still approves every capability there.
 */
export function selectConnectConsentRequestScope(
	supportedScopes: readonly string[] | undefined,
	platformAdministration: boolean,
): string {
	const requested = selectConnectConsentRequestScopes(
		supportedScopes ?? [],
		platformAdministration,
	);
	if (requested.length === 0) return CONNECT_CONSENT_PROTOCOL_SCOPES;
	return selectRequestedOAuthScope(supportedScopes, requested).scope;
}

/** Constrain an untrusted insufficient_scope challenge to the same consent
 * profile used for initial login, then union it with the already issued grant. */
export function selectInteractiveOAuthChallengeScope(
	currentScope: string | undefined,
	challengedScope: string,
	profile: InteractiveOAuthScopeProfile = "read",
): string {
	const challenged = challengedScope.split(/\s+/).filter(Boolean);
	// Validate the challenge on its own so a challenge containing only forbidden
	// authority (notably platform:admin) cannot trigger a no-op reauthorization.
	selectInteractiveOAuthScope(challenged, profile);
	return selectInteractiveOAuthScope(
		[...(currentScope?.split(/\s+/).filter(Boolean) ?? []), ...challenged],
		profile,
	);
}

/** Display only issued authority, never the scopes we requested. Not an auth check. */
export function issuedOAuthScopes(credential: {
	oauthTokens?: StoredOAuthTokens;
}): string[] | null {
	const claims = decodeUnverifiedJwtClaims(
		credential.oauthTokens?.access_token ?? "",
	);
	const value = claims?.scope ?? claims?.scp ?? credential.oauthTokens?.scope;
	if (typeof value === "string")
		return [...new Set(value.split(/\s+/).filter(Boolean))];
	if (Array.isArray(value) && value.every((scope) => typeof scope === "string"))
		return [...new Set(value)];
	return null;
}

/** The Mac app signs in to run tasks; say so when the approved access can't. */
export function macTasksNotice(
	granted: readonly string[] | null,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	return env.TEDIX_DESKTOP_APP === "1" &&
		granted &&
		!granted.includes("mcp:work.write")
		? `This ${computer} can't do tasks yet, because the access you approved doesn't include Run tasks. To change that, turn on tasks for an agent in the app and choose Run tasks on both pages in your browser.`
		: undefined;
}

/** Whether a person can complete a browser consent for this process. */
export function canPromptForConsent(
	env: Record<string, string | undefined> = process.env,
	tty: { stdin?: boolean; stdout?: boolean } = {
		stdin: process.stdin.isTTY,
		stdout: process.stdout.isTTY,
	},
): boolean {
	return Boolean(tty.stdin && tty.stdout) && !env.CI;
}

export function requireHumanLogin(
	env: Record<string, string | undefined> = process.env,
	tty: { stdin?: boolean; stdout?: boolean } = {
		stdin: process.stdin.isTTY,
		stdout: process.stdout.isTTY,
	},
): void {
	// A second consent can replace the shared human grant, even in another workspace.
	const agent = [
		"CODEX_THREAD_ID",
		"CODEX_SESSION_ID",
		"CLAUDECODE",
		"CLAUDE_CODE_SESSION_ID",
		"TEDIX_AGENT_SESSION",
	].some((key) => Boolean(env[key]?.trim()));
	// The desktop app starts the login for the person who clicked Sign in. It
	// has no terminal; the login only opens the browser and waits for it.
	const fromDesktopApp = env.TEDIX_DESKTOP_APP === "1" && !env.CI;
	if (agent || !(fromDesktopApp || canPromptForConsent(env, tty))) {
		throw new Error(
			"Tedix login requires a human terminal outside an agent harness. Ask the owner to run the login command there; another consent can replace their shared CLI grant.",
		);
	}
}

/** The narrowest login profile whose consent can grant every required scope. */
export function minimalScopeProfileFor(
	required: readonly string[],
): InteractiveOAuthScopeProfile | undefined {
	if (required.length === 0) return undefined;
	for (const profile of INTERACTIVE_OAUTH_SCOPE_PROFILES) {
		try {
			const granted = new Set(
				selectInteractiveOAuthScope(required, profile).split(" "),
			);
			if (required.every((scope) => granted.has(scope))) return profile;
		} catch {
			// This profile grants none of the required scopes.
		}
	}
	return undefined;
}

/** A command needs consent that a non-interactive process cannot collect. */
export class OAuthConsentRequiredError extends Error {
	readonly code = "insufficient_scope";
	constructor(
		readonly requiredScopes: string[],
		readonly loginCommand: string,
	) {
		super(
			`This command needs additional Tedix access${
				requiredScopes.length ? ` (${requiredScopes.join(" ")})` : ""
			}. Non-interactive runs do not open a browser. Run \`${loginCommand}\` in a terminal, then retry.`,
		);
		this.name = "OAuthConsentRequiredError";
	}
}
