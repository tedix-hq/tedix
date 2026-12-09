import {
	CONSENT_PROTOCOL_SCOPES,
	HUMAN_CONNECT_CONSENT_SCOPES,
	isMemberConsentScope,
	isReadConsentScope,
	selectConnectConsentRequestScopes,
} from "@tedix/mcp-shared/auth/consent-scopes";
import { TEDI_MCP_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import {
	isInheritedConnectSignIn,
	isValidSelectedOrganizations,
	scopesBeyondGrant,
	validatedLoginTenant,
} from "./oauth-tenant";
import { CLI_VERSION, selfCommand } from "./shared";
import {
	redactValue,
	scrubKnownSecrets,
	scrubText,
} from "@tedix/context-core/trace-safety";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import { laneCommand } from "./lane-command";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, renameSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
	auth,
	discoverOAuthProtectedResourceMetadata,
	refreshAuthorization,
	type FetchLike,
	type OAuthClientInformationContext,
	type OAuthClientMetadata,
	type OAuthClientProvider,
	type OAuthDiscoveryState,
	type StoredOAuthClientInformation,
	type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import {
	TEDIX_CLI_OAUTH_CLIENT_ID,
	TEDIX_CLI_OAUTH_REDIRECT_URI,
	encodeTedixCliOAuthRelayState,
} from "@tedix/auth/oauth-client-registration";
import { acquireCredentialLock, type CredentialLock } from "./credential-lock";
import {
	CredentialWriteConflictError,
	credentialDirectory,
	readWorkspaceCredentials,
	type WorkspaceCredential,
	writeWorkspaceCredentials,
} from "./credential-store";
import { runLoopbackCapture } from "./oauth-loopback";

const DEFAULT_PORT = 8976;
export const TEDIX_OAUTH_CLIENT_ID = TEDIX_CLI_OAUTH_CLIENT_ID;
export const DEFAULT_TEDIX_CONNECT_MCP_URL =
	"https://connect.mcp.tedix.dev/mcp";
// Self-hosted installations point the CLI at their own connect surface; the
// env var is the product hostname's operator-facing override.
export const TEDIX_CONNECT_MCP_URL =
	process.env.TEDIX_CONNECT_MCP_URL?.trim() || DEFAULT_TEDIX_CONNECT_MCP_URL;
export function isMultiOrganizationMcpUrl(value: string): boolean {
	return value === TEDIX_CONNECT_MCP_URL;
}
export const TEDIX_OAUTH_CLIENT_URI =
	process.env.TEDIX_OAUTH_CLIENT_URI?.trim() || "https://tedix.dev";
export const TEDIX_OAUTH_LOGO_URI =
	process.env.TEDIX_OAUTH_LOGO_URI?.trim() ||
	"https://os.tedix.dev/images/tedi-astronaut-waving.png";
export const SESSION_REFRESH_TIMEOUT_MS = 60_000;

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

/** Exact scope choices are made before Descope creates its consent transaction. */
export function selectRequestedOAuthScope(
	supportedScopes: readonly string[] | undefined,
	requestedScopes: readonly string[],
): string {
	const supported = new Set(supportedScopes ?? []);
	const requested = [...new Set(requestedScopes)];
	if (requested.length === 0 || requested.length !== requestedScopes.length) {
		throw new Error("Select at least one distinct OAuth permission.");
	}
	for (const scope of requested) {
		if (
			!/^(?:mcp:[a-z0-9_-]+\.(?:read|write|admin)|connections\.(?:read|execute|admin)|platform:admin)$/.test(
				scope,
			) ||
			!supported.has(scope)
		) {
			throw new Error(
				`The selected OAuth permission ${scope} is not supported by this MCP resource.`,
			);
		}
	}
	// Protocol scopes keep the refresh-backed CLI login usable. They grant no
	// additional MCP tool authority and are included only when advertised.
	for (const scope of CONSENT_PROTOCOL_SCOPES) {
		if (supported.has(scope)) requested.push(scope);
	}
	return requested.join(" ");
}

/**
 * Connect's consent page owns the final permission choice. When discovery
 * advertises no capabilities, request only the protocol scopes needed to open
 * it; the person still approves every capability there.
 */
function selectConnectConsentRequestScope(
	supportedScopes: readonly string[] | undefined,
	platformAdministration: boolean,
): string {
	const requested = selectConnectConsentRequestScopes(
		supportedScopes ?? [],
		platformAdministration,
	);
	if (requested.length === 0) return CONNECT_CONSENT_PROTOCOL_SCOPES;
	return selectRequestedOAuthScope(supportedScopes, requested);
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

function decodeJwtPayload(token: string): Record<string, unknown> | null {
	return decodeUnverifiedJwtClaims(token);
}

export function openBrowser(url: string): void {
	// The desktop app shows the address to copy in case no browser opens.
	if (process.env.TEDIX_DESKTOP_APP === "1") console.error(url);
	try {
		let result: ReturnType<typeof spawnSync>;
		if (process.platform === "darwin") {
			result = spawnSync("open", [url], { stdio: "ignore" });
		} else if (process.platform === "win32") {
			result = spawnSync("cmd", ["/c", "start", url], { stdio: "ignore" });
		} else {
			result = spawnSync("xdg-open", [url], { stdio: "ignore" });
		}
		if (result.status !== 0) console.error(`Open this URL to log in:\n${url}`);
	} catch {
		console.error(`Open this URL to log in:\n${url}`);
	}
}

function expiry(
	token: string | undefined,
	fallback?: number,
): number | undefined {
	const exp = token ? decodeJwtPayload(token)?.exp : undefined;
	return typeof exp === "number" && Number.isFinite(exp) ? exp : fallback;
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

export interface WorkspaceOAuthProviderOptions {
	workspace?: string;
	scopeProfile?: InteractiveOAuthScopeProfile;
	requestedScopes?: readonly string[];
	/** Fresh Connect login: show optional choices; the browser selects reads. */
	offerConsentChoices?: boolean;
	mcpUrl: string;
	tenant?: string;
	staticClientId?: string;
	persist?: boolean;
	timeoutMs?: number;
	port?: number;
	credential?: WorkspaceCredential;
	loadStored?: boolean;
	/**
	 * False when nobody can complete a browser consent (no TTY, CI). Ordinary
	 * commands then fail fast with the exact login command instead of opening a
	 * browser and waiting for a callback. `tedix login` leaves it unset.
	 */
	consentPrompt?: boolean;
	openAuthorization?: (url: string) => void;
	captureCallback?: (
		authorizationUrl: URL,
		expectedState: string,
	) => Promise<URLSearchParams>;
}

export function prepareTedixCliAuthorization(input: {
	authorizationUrl: URL;
	expectedState: string;
	loopbackPort: number;
}): { authorizationUrl: URL; expectedState: string } {
	const authorizationUrl = new URL(input.authorizationUrl);
	const expectedState = encodeTedixCliOAuthRelayState(
		input.expectedState,
		input.loopbackPort,
	);
	authorizationUrl.searchParams.set("state", expectedState);
	authorizationUrl.searchParams.set(
		"redirect_uri",
		TEDIX_CLI_OAUTH_REDIRECT_URI,
	);
	return { authorizationUrl, expectedState };
}

/** Workspace-scoped persistence and browser UX for the SDK OAuth engine. */
export class WorkspaceOAuthProvider implements OAuthClientProvider {
	readonly #options: WorkspaceOAuthProviderOptions;
	#credential: WorkspaceCredential | undefined;
	#tokens: StoredOAuthTokens | undefined;
	#accessTokenExpiresAtSeconds: number | undefined;
	#client: StoredOAuthClientInformation | undefined;

	#scopeProfile: InteractiveOAuthScopeProfile;
	#interactive = false;

	get workspace(): string | undefined {
		return this.#options.workspace;
	}

	get scopeProfile(): InteractiveOAuthScopeProfile {
		return this.#scopeProfile;
	}

	/** One transaction owns exchange, tenant validation, durable save and browser completion. */
	async authorizeInteractive(
		options: Parameters<typeof auth>[1],
		commit?: (credential: WorkspaceCredential) => void | Promise<void>,
	): Promise<void> {
		if (this.#options.consentPrompt === false) {
			throw new OAuthConsentRequiredError(
				options.scope?.split(/\s+/).filter(Boolean) ?? [],
				this.#loginCommand(options.scope),
			);
		}
		this.#interactive = true;
		try {
			// A transport challenge must never fall back to the SDK's all-scopes default.
			const supportedScopes = options.scope
				? undefined
				: (
						await discoverOAuthProtectedResourceMetadata(
							this.#options.mcpUrl,
							undefined,
							options.fetchFn,
						)
					).scopes_supported;
			const scope = options.scope
				? selectInteractiveOAuthChallengeScope(
						this.#tokens?.scope,
						options.scope,
						this.#scopeProfile,
					)
				: this.#options.requestedScopes
					? selectRequestedOAuthScope(
							supportedScopes,
							this.#options.requestedScopes,
						)
					: this.#options.offerConsentChoices &&
						  isMultiOrganizationMcpUrl(this.#options.mcpUrl)
						? selectConnectConsentRequestScope(
								supportedScopes,
								this.#scopeProfile === "platform-admin",
							)
						: selectInteractiveOAuthScope(supportedScopes, this.#scopeProfile);
			const authOptions = { ...options, scope };
			if ((await auth(this, authOptions)) === "REDIRECT") {
				const callback = await this.waitForCallback();
				const result = await auth(this, {
					...authOptions,
					authorizationCode: callback.get("code") ?? undefined,
					iss: callback.get("iss") ?? undefined,
				});
				if (result !== "AUTHORIZED")
					throw new Error("OAuth authorization did not complete");
			}
			const credential = this.credential();
			const tokenClaims = decodeJwtPayload(
				credential.oauthTokens?.access_token ?? "",
			);
			const tenant = validatedLoginTenant({
				isTedixHosted: isTedixHostedMcpUrl(this.#options.mcpUrl),
				multiOrganizationResource: isMultiOrganizationMcpUrl(
					this.#options.mcpUrl,
				),
				expectedResource: this.#options.mcpUrl,
				expectedTenant: this.#options.tenant ?? this.#credential?.org,
				tokenClaims,
			});
			if (
				scopesBeyondGrant(credential.oauthTokens?.scope, { tokenClaims })
					.length > 0
			) {
				throw new Error(
					"Tedix OAuth issued an access token broader than its granted scopes. Credentials were not saved.",
				);
			}
			if (tenant) credential.org = tenant;
			if (commit) await commit(credential);
			else if (this.#options.persist && this.#options.workspace) {
				writeWorkspaceCredentials(
					this.#options.workspace,
					credential,
					undefined,
					this.#credential,
				);
			}
			this.#credential = credential;
			this.completeBrowserLogin({ ok: true });
		} catch (error) {
			this.reloadCredential(this.#credential);
			this.completeBrowserLogin({
				ok: false,
				message:
					"CLI authorization could not be completed. Return to the terminal for details.",
			});
			throw error;
		} finally {
			this.#interactive = false;
		}
	}

	#loginCommand(requiredScope: string | undefined): string {
		const parts = ["tedix login"];
		if (this.#options.workspace)
			parts.push(`--workspace ${this.#options.workspace}`);
		if (
			!isMultiOrganizationMcpUrl(this.#options.mcpUrl) &&
			this.#options.tenant
		)
			parts.push(
				`--url ${this.#options.mcpUrl}`,
				`--org ${this.#options.tenant}`,
			);
		const profile = minimalScopeProfileFor(
			requiredScope?.split(/\s+/).filter(Boolean) ?? [],
		);
		if (profile && profile !== "read") parts.push(`--scope-profile ${profile}`);
		return parts.join(" ");
	}

	async authorizeScopeChallenge(requiredScope: string): Promise<void> {
		await this.authorizeInteractive({
			serverUrl: this.#options.mcpUrl,
			scope: requiredScope,
			forceReauthorization: true,
		});
	}

	/** Reload the authoritative store without writing a stale snapshot back. */
	reloadCredential(credential: WorkspaceCredential | undefined): void {
		this.#credential = credential;
		this.#tokens = credential?.oauthTokens;
		this.#accessTokenExpiresAtSeconds = credential?.accessTokenExpiresAtSeconds;
		this.#client =
			credential?.oauthClientInformation ??
			(this.#options.staticClientId
				? { client_id: this.#options.staticClientId }
				: undefined);
		this.#discovery = credential?.oauthDiscoveryState;
		this.#resourceUrl = credential?.oauthResourceUrl;
		this.#scopeProfile =
			this.#options.scopeProfile ?? credential?.oauthScopeProfile ?? "read";
	}
	#discovery: OAuthDiscoveryState | undefined;
	#verifier = "";
	#state = "";
	#callback: Promise<URLSearchParams> | undefined;
	#resourceUrl: string | undefined;
	#activePort: number | undefined;
	#completeBrowser:
		| ((result: { ok: boolean; message?: string }) => void)
		| undefined;

	constructor(options: WorkspaceOAuthProviderOptions) {
		this.#options = options;
		this.#credential =
			options.credential ??
			(options.workspace && options.loadStored !== false
				? (readWorkspaceCredentials(options.workspace) ?? undefined)
				: undefined);
		this.#scopeProfile =
			options.scopeProfile ?? this.#credential?.oauthScopeProfile ?? "read";
		this.#tokens = this.#credential?.oauthTokens;
		this.#accessTokenExpiresAtSeconds =
			this.#credential?.accessTokenExpiresAtSeconds;
		this.#client =
			this.#credential?.oauthClientInformation ??
			(options.staticClientId
				? { client_id: options.staticClientId }
				: undefined);
		this.#discovery = this.#credential?.oauthDiscoveryState;
		this.#resourceUrl = this.#credential?.oauthResourceUrl;
	}

	get redirectUrl(): URL {
		if (this.#options.staticClientId === TEDIX_CLI_OAUTH_CLIENT_ID) {
			return new URL(TEDIX_CLI_OAUTH_REDIRECT_URI);
		}
		return new URL(
			`http://localhost:${this.#activePort ?? this.#options.port ?? DEFAULT_PORT}/callback`,
		);
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: `tedix-cli${this.#options.workspace ? ` ${this.#options.workspace}` : ""}`,
			client_uri: TEDIX_OAUTH_CLIENT_URI,
			logo_uri: TEDIX_OAUTH_LOGO_URI,
			redirect_uris: [this.redirectUrl.toString()],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
	}

	state(): string {
		// The MCP OAuth engine may read the provider state more than once while it
		// assembles one authorization request. Keep one nonce for that transaction;
		// rotating it on every read makes the loopback validator expect a different
		// value from the one sent to the authorization server.
		if (!this.#state) {
			this.#activePort = undefined;
			this.#state = crypto.randomUUID();
		}
		return this.#state;
	}

	clientInformation(
		ctx?: OAuthClientInformationContext,
	): StoredOAuthClientInformation | undefined {
		if (
			ctx?.issuer &&
			this.#client?.issuer &&
			this.#client.issuer !== ctx.issuer
		) {
			return undefined;
		}
		if (ctx?.issuer && this.#client && !this.#client.issuer) {
			this.#client = { ...this.#client, issuer: ctx.issuer };
		}
		return this.#client;
	}

	async saveClientInformation(
		client: StoredOAuthClientInformation,
	): Promise<void> {
		this.#client = client;
		await this.#persist();
	}

	tokens(ctx?: OAuthClientInformationContext): StoredOAuthTokens | undefined {
		if (
			ctx?.issuer &&
			this.#tokens?.issuer &&
			this.#tokens.issuer !== ctx.issuer
		) {
			return undefined;
		}
		if (ctx?.issuer && this.#tokens && !this.#tokens.issuer) {
			this.#tokens = { ...this.#tokens, issuer: ctx.issuer };
		}
		return this.#tokens;
	}

	/** SDK refresh retries must repeat only the issuer-reported grant. */
	scopeForRefresh(tokens: StoredOAuthTokens): string | undefined {
		return tokens.scope?.trim() || undefined;
	}

	async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
		await this.saveRenewedTokens(tokens);
	}

	async saveRenewedTokens(
		tokens: StoredOAuthTokens,
		expectedCredential?: WorkspaceCredential,
		workspace?: string,
	): Promise<void> {
		this.#tokens = tokens;
		const duration = tokens.expires_in;
		const fallback =
			typeof duration === "number" && Number.isFinite(duration) && duration >= 0
				? Math.floor(Date.now() / 1000) + duration
				: undefined;
		this.#accessTokenExpiresAtSeconds = expiry(tokens.access_token, fallback);
		if (workspace) {
			// A stored refresh must save the rotation even for a read-only provider.
			const credential = {
				...expectedCredential,
				...this.credential(),
				oauthRefreshPending: undefined,
			};
			writeWorkspaceCredentials(
				workspace,
				credential,
				undefined,
				expectedCredential,
			);
			this.reloadCredential(credential);
		} else await this.#persist(expectedCredential);
	}

	/**
	 * Defining this hook replaces the SDK's default public-client authentication,
	 * so it must also retain the ordinary `client_id` parameter.
	 */
	readonly addClientAuthentication = (
		_headers: Headers,
		params: URLSearchParams,
	): void => {
		const clientId = this.#client?.client_id ?? this.#options.staticClientId;
		if (clientId) params.set("client_id", clientId);
	};

	async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
		// Backstop for any SDK path that reaches the browser directly.
		if (this.#options.consentPrompt === false) {
			const scope = authorizationUrl.searchParams.get("scope") ?? undefined;
			throw new OAuthConsentRequiredError(
				scope?.split(/\s+/).filter(Boolean) ?? [],
				this.#loginCommand(scope),
			);
		}
		if (this.#options.tenant) {
			authorizationUrl.searchParams.set("tenant", this.#options.tenant);
			authorizationUrl.searchParams.set("prompt", "consent");
		}
		if (isMultiOrganizationMcpUrl(this.#options.mcpUrl)) {
			authorizationUrl.searchParams.set("prompt", "consent");
		}
		if (!this.#state) {
			this.#state = authorizationUrl.searchParams.get("state") ?? "";
		}
		// The SDK can request the redirect more than once while resolving one OAuth
		// challenge. One provider transaction owns one loopback listener; starting a
		// second capture races the first and opens duplicate consent tabs.
		// waitForCallback clears this guard when the transaction finishes so a
		// later authorization can start normally.
		if (this.#callback) return;
		this.#callback = this.#options.captureCallback
			? this.#options.captureCallback(authorizationUrl, this.#state)
			: runLoopbackCapture({
					authorizeUrl: authorizationUrl.toString(),
					expectedState: this.#state,
					openBrowser: this.#options.openAuthorization ?? openBrowser,
					port: this.#options.port,
					onRedirectUrl: (redirectUrl) => {
						this.#activePort = Number(redirectUrl.port);
					},
					...(this.#options.staticClientId === TEDIX_CLI_OAUTH_CLIENT_ID
						? {
								prepareAuthorization: ({
									authorizationUrl,
									expectedState,
									loopbackRedirectUrl,
								}) => {
									const prepared = prepareTedixCliAuthorization({
										authorizationUrl,
										expectedState,
										loopbackPort: Number(loopbackRedirectUrl.port),
									});
									this.#state = prepared.expectedState;
									return prepared;
								},
							}
						: {}),
					timeoutMs: this.#options.timeoutMs ?? 300_000,
					deferBrowserCompletion: true,
				}).then((result) => {
					this.#completeBrowser = result.completeBrowser;
					return result.callbackParams;
				});
	}

	completeBrowserLogin(result: { ok: boolean; message?: string }): void {
		this.#completeBrowser?.(result);
		this.#completeBrowser = undefined;
	}

	saveCodeVerifier(verifier: string): void {
		this.#verifier = verifier;
	}

	codeVerifier(): string {
		return this.#verifier;
	}

	async invalidateCredentials(
		scope: "all" | "client" | "tokens" | "verifier" | "discovery",
	): Promise<void> {
		if (scope === "all" || scope === "client") this.#client = undefined;
		if (scope === "all" || scope === "tokens") {
			this.#tokens = undefined;
			this.#accessTokenExpiresAtSeconds = undefined;
		}
		if (scope === "all" || scope === "verifier") this.#verifier = "";
		if (scope === "all" || scope === "discovery") this.#discovery = undefined;
		await this.#persist();
	}

	saveDiscoveryState(state: OAuthDiscoveryState): void {
		this.#discovery = state;
	}

	discoveryState(): OAuthDiscoveryState | undefined {
		return this.#discovery;
	}

	saveResourceUrl(url: string): void {
		this.#resourceUrl = url;
	}

	resourceUrl(): string | undefined {
		return this.#resourceUrl;
	}

	async waitForCallback(): Promise<URLSearchParams> {
		if (!this.#callback) throw new Error("OAuth authorization was not started");
		const callback = this.#callback;
		try {
			return await callback;
		} finally {
			// A later authorization on the same provider is a new transaction and
			// therefore receives a fresh CSRF nonce.
			this.#callback = undefined;
			this.#state = "";
		}
	}

	/**
	 * Renew this provider's session from its refresh token. Exposed as a method so
	 * a transport can retry an expired-token failure without importing the
	 * concrete provider (see TedixHomeClient.callTool).
	 */
	async refreshSession(
		rejectedAccessToken?: string,
	): Promise<SessionRefreshOutcome> {
		return renewStoredSession(this, {
			workspace: this.#options.workspace,
			rejectedTokenHash: rejectedAccessToken
				? accessTokenHash(rejectedAccessToken)
				: undefined,
		});
	}

	credential(): WorkspaceCredential {
		const tokens = this.#tokens;
		if (!tokens?.access_token)
			throw new Error("OAuth did not return an access token");
		return {
			oauthScopeProfile: this.#scopeProfile,
			loginId:
				typeof decodeJwtPayload(tokens.access_token)?.sub === "string"
					? String(decodeJwtPayload(tokens.access_token)?.sub)
					: (this.#credential?.loginId ?? ""),
			accessTokenExpiresAtSeconds: this.#accessTokenExpiresAtSeconds,
			mcpUrl: this.#resourceUrl ?? this.#options.mcpUrl,
			...(this.#resourceUrl ? { oauthResourceUrl: this.#resourceUrl } : {}),
			...(this.#options.tenant ? { org: this.#options.tenant } : {}),
			oauthTokens: tokens,
			...(this.#client ? { oauthClientInformation: this.#client } : {}),
			...(this.#discovery ? { oauthDiscoveryState: this.#discovery } : {}),
			...(this.#credential?.connectSelection
				? { connectSelection: this.#credential.connectSelection }
				: {}),
		};
	}

	async #persist(expectedCredential?: WorkspaceCredential): Promise<void> {
		if (this.#interactive || !this.#options.persist || !this.#options.workspace)
			return;
		expectedCredential ??= this.#credential;
		if (this.#tokens) {
			const credential = this.credential();
			writeWorkspaceCredentials(
				this.#options.workspace,
				credential,
				undefined,
				expectedCredential,
			);
			this.#credential = credential;
			return;
		}
		if (!this.#credential) return;
		const cleared: WorkspaceCredential = {
			...this.#credential,
			accessTokenExpiresAtSeconds: undefined,
			oauthTokens: undefined,
			...(this.#client
				? {
						oauthClientInformation: this.#client,
					}
				: { oauthClientInformation: undefined }),
			oauthDiscoveryState: this.#discovery,
		};
		writeWorkspaceCredentials(
			this.#options.workspace,
			cleared,
			undefined,
			expectedCredential,
		);
		this.#credential = cleared;
	}
}

export async function beginSdkOAuthLogin(
	provider: WorkspaceOAuthProvider,
	mcpUrl: string,
	options: {
		fetchFn?: FetchLike;
		commit?: (credential: WorkspaceCredential) => void | Promise<void>;
	} = {},
): Promise<void> {
	await provider.authorizeInteractive(
		{ serverUrl: mcpUrl, fetchFn: options.fetchFn, forceReauthorization: true },
		options.commit,
	);
}

/**
 * How long before `accessTokenExpiresAtSeconds` a stored session is treated as already stale.
 *
 * Access tokens are minted with `expires_in: 600`, so the usable window is ten
 * minutes. The refresh token's lifetime is not set here: the Connect MCP
 * resource's Descope session settings fix it, counted from login (520 weeks
 * today). Without that override, Descope applies the project's much shorter
 * refresh expiry. Refresh tokens also rotate, so a lost renewal reply ends the
 * login early. Nothing was
 * refreshing proactively, and an expired access token does NOT surface as a
 * transport 401 the SDK would retry — the MCP edge forwards it and
 * `apps/api/src/rpc/orpc.ts` rejects it as an oRPC UNAUTHORIZED inside an
 * otherwise successful tool call. The command simply failed, and `tedix login`
 * appeared to be the fix only because it happens to mint a fresh token.
 *
 * The skew has to cover the whole request, not just its start: a token with
 * twenty seconds left passes a naive check and still expires in flight.
 */
export const SESSION_REFRESH_SKEW_SECONDS = 120;

function accessTokenHash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** Whether a stored session is expired or close enough that it should be renewed first. */
export function sessionNeedsRefresh(
	credential: Pick<
		WorkspaceCredential,
		| "accessTokenExpiresAtSeconds"
		| "oauthTokens"
		| "oauthRefreshInvalidated"
		| "oauthRefreshPending"
	>,
	nowSeconds: number = Math.floor(Date.now() / 1000),
	rejectedTokenHash?: string,
): boolean {
	if (credential.oauthRefreshInvalidated || credential.oauthRefreshPending)
		return true;
	if (!credential.oauthTokens?.refresh_token) return false;
	if (
		rejectedTokenHash &&
		credential.oauthTokens.access_token &&
		accessTokenHash(credential.oauthTokens.access_token) === rejectedTokenHash
	)
		return true;
	// A missing/zero expiry is unknown, not fresh — renew rather than gamble.
	if (!credential.accessTokenExpiresAtSeconds) return true;
	return (
		credential.accessTokenExpiresAtSeconds - nowSeconds <=
		SESSION_REFRESH_SKEW_SECONDS
	);
}

export type SessionRefreshOutcome =
	| "refreshed"
	| "not-needed"
	| "deferred-dark-wake"
	| "deferred-offline"
	| "unavailable"
	| "invalidated"
	| "uncertain"
	| "scope-expanded"
	| "failed";

export function sessionRefreshDeferralMessage(
	outcome: SessionRefreshOutcome,
): string | undefined {
	if (outcome === "deferred-dark-wake")
		return "Stored login renewal deferred (deferred-dark-wake). Retry after waking the Mac fully.";
	if (outcome === "deferred-offline")
		return "Stored login renewal deferred (deferred-offline). Retry once the sign-in server is reachable.";
}

/**
 * Descope invalidates an entire refresh-token FAMILY when it sees a rotated
 * token reused. Several Tedix sessions share one ~/.tedix/credentials.json, so
 * a second process refreshing from a copy the first already rotated kills the
 * credential for everyone. Nothing but a fresh login recovers it, so it is
 * worth naming rather than reporting as a generic failure.
 */
const REFRESH_FAMILY_INVALIDATED =
	/E064006|(?:refresh[- ]token )?family(?: ID| was)? invalidated/i;

/**
 * A sleeping Mac wakes in the dark (no display) every few minutes, and
 * background agents keep running then. A renewal in that window can freeze
 * after the issuer rotates the token but before we save its replacement.
 */
export async function inDarkWake(): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	const state = await laneCommand("/usr/bin/pmset", ["-g", "systemstate"], {
		encoding: "utf8",
		timeout: 2_000,
	});
	return state.status === 0 && !/\bGraphics\b/.test(state.stdout);
}

function hasRenewalNetwork(input: Parameters<FetchLike>[0]): boolean {
	const url = new URL(input instanceof Request ? input.url : input);
	// A local issuer remains reachable without an external interface.
	if (/^(localhost|\[::1\]|127\.\d+\.\d+\.\d+)$/.test(url.hostname))
		return true;
	return Object.values(networkInterfaces()).some((addresses) =>
		addresses?.some(
			({ address, internal }) =>
				!internal && !/^(169\.254\.|fe[89ab][\da-f]:)/i.test(address),
		),
	);
}

// Failures before a connection exists: no request byte reached the server.
// Resets, TLS and timeouts are excluded because the request may have been sent.
const CONNECTION_NEVER_OPENED = new Set([
	"ENOTFOUND",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ENETDOWN",
	"ConnectionRefused",
	"FailedToOpenSocket",
]);

function connectionNeverOpened(error: unknown): boolean {
	for (let value = error, depth = 0; value && depth < 3; depth++) {
		const code = (value as { code?: unknown }).code;
		if (typeof code === "string" && CONNECTION_NEVER_OPENED.has(code))
			return true;
		value = (value as { cause?: unknown }).cause;
	}
	return false;
}

const RENEWAL_JOURNAL_BYTES = 1_000_000;

/**
 * One line per renewal in `renewals.log`, without secrets. The phase a failed
 * renewal reached is what tells a lost rotation (`sent` or `received`) from a
 * harmless one, and `caller` names the command that started it.
 */
function journalRenewal(entry: Record<string, unknown>): void {
	try {
		const path = join(credentialDirectory(), "renewals.log");
		try {
			if (statSync(path).size > RENEWAL_JOURNAL_BYTES)
				renameSync(path, `${path}.1`);
		} catch {}
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch {}
}

/**
 * Renew the stored access token from the refresh token, without any browser
 * step. Uses the SDK's `refreshAuthorization` rather than `auth()` on purpose:
 * `auth()` falls back to a full authorization when refresh fails, which would
 * open a consent tab in a non-interactive agent session.
 *
 * Failed renewal returns a bounded outcome; callers require explicit login.
 * No refresh request is sent without an acquired workspace lock.
 */
export async function refreshStoredSession(
	provider: WorkspaceOAuthProvider,
	options: {
		fetchFn?: FetchLike;
		timeoutMs?: number;
		workspace?: string;
		rejectedTokenHash?: string;
		isDarkWake?: () => boolean | Promise<boolean>;
		hasNetwork?: (input: Parameters<FetchLike>[0]) => boolean;
	} = {},
): Promise<SessionRefreshOutcome> {
	// Serialise renewal across processes, then re-read. Refresh tokens ROTATE, so
	// two processes renewing at once means the slower one presents a token the
	// faster one already superseded — which the authorization server treats as
	// replay and answers by invalidating the whole family, logging every process
	// on the machine out at once.
	//
	// The lock and the re-read are BOTH required and neither is sufficient.
	// Re-reading alone still lets two processes read the same token and both
	// renew. Locking alone still lets the second process renew from the token it
	// loaded before the first one rotated it. Taking the lock and only then
	// reading is what makes the second process observe the first one's result.
	const workspace = options.workspace ?? provider.workspace;
	let lock: CredentialLock | null = null;
	const started = Date.now();
	let lockWaitMs = 0;
	let outcome = "failed" as SessionRefreshOutcome;
	let phase: "lock" | "not-sent" | "sent" | "received" | "saved" = "lock";
	let darkWake: boolean | undefined;
	let deferred: "deferred-dark-wake" | "deferred-offline" | undefined;
	let correlationId: string | undefined;
	let httpStatus: number | undefined;
	let oauthError: string | undefined;
	let responsePreview: string | undefined;
	let unconfirmedResponse = false;
	let terminalResponse = false;
	let failure:
		| "timeout"
		| "connection-not-opened"
		| "exchange-error"
		| "unconfirmed-response"
		| "oauth-error"
		| undefined;
	let expectedCredential: WorkspaceCredential | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const finish = (value: SessionRefreshOutcome) => {
		outcome = value;
		return value;
	};
	try {
		if (workspace) {
			lock = await acquireCredentialLock(workspace);
			lockWaitMs = Date.now() - started;
			if (!lock) return finish("failed");
			const stored = readWorkspaceCredentials(workspace);
			provider.reloadCredential(stored ?? undefined);
			expectedCredential = stored ?? undefined;
			if (!stored) return finish("unavailable");
			if (stored.oauthRefreshInvalidated) return finish("invalidated");
			if (stored.oauthRefreshPending) return finish("uncertain");
			if (!sessionNeedsRefresh(stored, undefined, options.rejectedTokenHash))
				return finish("not-needed");
		}
		const tokens = provider.tokens();
		const refreshToken = tokens?.refresh_token;
		const grantedScope = tokens ? provider.scopeForRefresh(tokens) : undefined;
		const clientInformation = provider.clientInformation();
		const authorizationServerUrl =
			provider.discoveryState()?.authorizationServerUrl;
		if (!refreshToken || !clientInformation || !authorizationServerUrl)
			return finish("unavailable");
		phase = "not-sent";
		const resource = provider.resourceUrl();
		const fetchFn = options.fetchFn ?? fetch;
		// One deadline for the whole exchange, response body included: a body that
		// stalls after the server rotated the token must not hold the lock forever.
		const controller = new AbortController();
		let refreshSent = false;
		timer = setTimeout(
			() => controller.abort(new Error("OAuth session refresh timed out")),
			options.timeoutMs ?? SESSION_REFRESH_TIMEOUT_MS,
		);
		const boundedFetch: FetchLike = async (input, init) => {
			const upstreamSignal = init?.signal;
			const forwardAbort = () => controller.abort(upstreamSignal?.reason);
			if (upstreamSignal?.aborted) forwardAbort();
			else
				upstreamSignal?.addEventListener("abort", forwardAbort, { once: true });
			try {
				const body = init?.body;
				const submitsRefresh =
					body instanceof URLSearchParams &&
					body.get("grant_type") === "refresh_token";
				if (submitsRefresh && refreshSent)
					throw new Error("Refresh token already submitted");
				let response: Response;
				for (let attempt = 0; ; attempt++) {
					// Discovery and a pre-connect retry can both straddle a sleep.
					// Recheck before every fetch, before writing a refresh fence.
					if (deferred) throw new Error(deferred);
					darkWake = await (options.isDarkWake ?? inDarkWake)();
					if (darkWake) deferred = "deferred-dark-wake";
					else if (!(options.hasNetwork ?? hasRenewalNetwork)(input))
						deferred = "deferred-offline";
					if (deferred) throw new Error(deferred);
					controller.signal.throwIfAborted();
					if (submitsRefresh) {
						if (workspace && expectedCredential) {
							// Persist the fence before the POST: the issuer may rotate the
							// token even if we never get to read or save its response.
							const pending = {
								...expectedCredential,
								oauthRefreshPending: true,
							};
							writeWorkspaceCredentials(
								workspace,
								pending,
								undefined,
								expectedCredential,
							);
							expectedCredential = pending;
						}
						refreshSent = true;
						phase = "sent";
					}
					try {
						response = await fetchFn(input, {
							...init,
							body,
							signal: controller.signal,
						});
						break;
					} catch (error) {
						// Clear the fence before checking whether we can retry. A
						// timeout or reset without proof of non-delivery keeps it.
						if (!connectionNeverOpened(error)) throw error;
						if (submitsRefresh) {
							if (workspace && expectedCredential) {
								const unsent = {
									...expectedCredential,
									oauthRefreshPending: undefined,
								};
								writeWorkspaceCredentials(
									workspace,
									unsent,
									undefined,
									expectedCredential,
								);
								expectedCredential = unsent;
							}
							phase = "not-sent";
						}
						if (attempt > 0 || controller.signal.aborted) {
							deferred = "deferred-offline";
							failure = "connection-not-opened";
							throw error;
						}
					}
				}
				const requestId =
					response.headers.get("x-descope-request-id") ??
					response.headers.get("x-request-id");
				if (requestId && /^[a-zA-Z0-9._:-]{1,128}$/.test(requestId))
					correlationId = requestId;
				if (submitsRefresh) {
					phase = "received";
					httpStatus = response.status;
					unconfirmedResponse =
						response.status >= 500 || response.status === 429;
					// Inspect before the SDK turns a non-OAuth reply into server_error.
					// An HTTP failure does not prove that the issuer left the token unused.
					const raw = await response.clone().text();
					let parsed: unknown;
					try {
						parsed = JSON.parse(raw);
					} catch {}
					if (
						parsed &&
						typeof parsed === "object" &&
						"error" in parsed &&
						typeof parsed.error === "string" &&
						/^[a-zA-Z0-9_]{1,64}$/.test(parsed.error)
					)
						oauthError = parsed.error;
					// Descope can also report family invalidation in its native error shape.
					const invalidatedFamily =
						parsed &&
						typeof parsed === "object" &&
						"errorCode" in parsed &&
						parsed.errorCode === "E064006";
					terminalResponse =
						!unconfirmedResponse &&
						response.status >= 400 &&
						response.status < 500 &&
						(!!oauthError || !!invalidatedFamily);
					const tokenResponse =
						parsed && typeof parsed === "object" && "access_token" in parsed;
					unconfirmedResponse ||=
						!terminalResponse && !oauthError && !tokenResponse;
					if (!oauthError && (!response.ok || unconfirmedResponse)) {
						const secrets = [
							refreshToken,
							tokens?.access_token ?? "",
							"client_secret" in clientInformation
								? (clientInformation.client_secret ?? "")
								: "",
						];
						const redacted =
							parsed === undefined
								? scrubText(scrubKnownSecrets(raw, secrets))
								: JSON.stringify(redactValue(parsed, secrets));
						responsePreview = new TextDecoder().decode(
							Buffer.from(redacted).subarray(0, 120),
							{ stream: true },
						);
					}
					if (unconfirmedResponse)
						throw new Error("Unconfirmed OAuth exchange response");
				}
				return response;
			} finally {
				upstreamSignal?.removeEventListener("abort", forwardAbort);
			}
		};
		// Hand over the authorization-server metadata we already stored at login.
		// Without it `refreshAuthorization` re-discovers the server on every
		// renewal, which measured ~3.3s on top of an otherwise ~3.7s command.
		const metadata = provider.discoveryState()?.authorizationServerMetadata;
		const renewed = await refreshAuthorization(authorizationServerUrl, {
			clientInformation,
			refreshToken,
			scope: grantedScope,
			...(metadata ? { metadata } : {}),
			addClientAuthentication: provider.addClientAuthentication,
			...(resource ? { resource: new URL(resource) } : {}),
			fetchFn: boundedFetch,
		});
		const renewedScope = renewed.scope?.trim() || grantedScope;
		const renewedClaims = decodeJwtPayload(renewed.access_token);
		if (
			scopesBeyondGrant(grantedScope, {
				responseScope: renewedScope,
				tokenClaims: renewedClaims,
			}).length > 0
		) {
			console.error(
				"[tedix] Stored session renewal returned broader scopes than the saved grant. " +
					"Credentials were not updated; run `tedix login` to review access again.",
			);
			return finish("scope-expanded");
		}
		// Renewal must satisfy the same resource, token-type and tenant checks as
		// login, or a refreshed token for another resource or tenant would be
		// stored under this workspace's label.
		const stored = expectedCredential ?? provider.credential();
		const renewalResource = resource ?? stored.mcpUrl;
		const markAccountMismatch = () => {
			if (workspace && expectedCredential?.oauthRefreshPending)
				writeWorkspaceCredentials(
					workspace,
					{
						...expectedCredential,
						oauthRefreshPending: undefined,
						oauthRefreshInvalidated: true,
						oauthRefreshFailure: "account-mismatch",
					},
					undefined,
					expectedCredential,
				);
			return finish("failed");
		};
		try {
			const tenant = validatedLoginTenant({
				isTedixHosted: isTedixHostedMcpUrl(renewalResource ?? ""),
				multiOrganizationResource: isMultiOrganizationMcpUrl(
					renewalResource ?? "",
				),
				expectedResource: renewalResource,
				expectedTenant: stored.org,
				tokenClaims: renewedClaims,
			});
			if (stored.org && tenant && tenant !== stored.org)
				throw new Error("tenant changed");
			const previousSubject = decodeJwtPayload(tokens?.access_token ?? "")?.sub;
			if (
				typeof previousSubject === "string" &&
				renewedClaims?.sub !== previousSubject
			)
				throw new Error("account changed");
		} catch {
			console.error(
				"[tedix] Stored session renewal returned a token for a different resource or organization. Credentials were not updated; run `tedix login` to review access again.",
			);
			return markAccountMismatch();
		}
		if (isMultiOrganizationMcpUrl(renewalResource ?? "")) {
			const beforeClaims = decodeJwtPayload(tokens?.access_token ?? "");
			const before = beforeClaims?.tedixSelectedOrganizations;
			const after = renewedClaims?.tedixSelectedOrganizations;
			// A skipped-consent sign-in names no organizations before or after;
			// it must keep the same consent and person.
			const inherited =
				isInheritedConnectSignIn(beforeClaims) &&
				isInheritedConnectSignIn(renewedClaims) &&
				beforeClaims?.dci === renewedClaims?.dci;
			// Organization order has no authorization meaning; unique membership does.
			if (
				!inherited &&
				(!isValidSelectedOrganizations(before) ||
					!isValidSelectedOrganizations(after) ||
					before.length !== after.length ||
					before.some((id) => !after.includes(id)))
			) {
				console.error(
					"[tedix] Stored session renewal changed the selected organizations. Credentials were not updated; run `tedix login` to review access again.",
				);
				return markAccountMismatch();
			}
		}
		await provider.saveRenewedTokens(
			{
				...renewed,
				...(renewedScope ? { scope: renewedScope } : {}),
				// The authorization server may omit a rotated refresh token; keeping the
				// prior one is what stops a successful renewal from stranding the next.
				refresh_token: renewed.refresh_token ?? refreshToken,
				// `refreshAuthorization` returns plain OAuth tokens, which carry no
				// issuer. tokens() uses issuer to reject a credential minted by a
				// different authorization server, so the prior one has to be carried
				// across or the renewed session stops matching its own context.
				...(tokens?.issuer ? { issuer: tokens.issuer } : {}),
			},
			expectedCredential,
			workspace,
		);
		phase = "saved";
		return finish("refreshed");
	} catch (error) {
		if (deferred) return finish(deferred);
		if (error instanceof CredentialWriteConflictError) return finish("failed");
		const detail = error instanceof Error ? error.message : String(error);
		failure = unconfirmedResponse
			? "unconfirmed-response"
			: terminalResponse
				? "oauth-error"
				: /timed out|timeout|abort/i.test(detail)
					? "timeout"
					: connectionNeverOpened(error)
						? "connection-not-opened"
						: "exchange-error";
		// A complete HTTP reply can still come from an intermediary after rotation.
		// Only a proven pre-connect failure above can release the refresh fence.
		if (
			terminalResponse ||
			(!unconfirmedResponse && REFRESH_FAMILY_INVALIDATED.test(detail))
		) {
			if (workspace && expectedCredential) {
				try {
					writeWorkspaceCredentials(
						workspace,
						{
							...expectedCredential,
							oauthRefreshPending: undefined,
							oauthRefreshInvalidated: true,
						},
						undefined,
						expectedCredential,
					);
				} catch {
					return finish("failed");
				}
			}
			// Actionable and not a secret: without it the caller falls through to a
			// full authorization, which in a non-interactive agent session simply
			// hangs until the 300s callback deadline and then reports a timeout —
			// telling the operator nothing about what actually happened.
			console.error(
				"[tedix] Stored session could not be renewed: the authorization server rejected the refresh token. Run `tedix login` to recover.",
			);
			return finish("invalidated");
		}
		return finish(
			expectedCredential?.oauthRefreshPending ? "uncertain" : "failed",
		);
	} finally {
		clearTimeout(timer);
		lock?.release();
		const entry = {
			at: new Date().toISOString(),
			startedAt: new Date(started).toISOString(),
			version: CLI_VERSION,
			pid: process.pid,
			ppid: process.ppid,
			workspace: workspace ?? (process.env.NODE_ENV === "test" ? "test" : null),
			result: outcome,
			phase,
			darkWake,
			lockWaitMs,
			elapsedMs: Date.now() - started,
			correlationId,
			failure,
			httpStatus,
			oauthError,
			responsePreview,
			caller: process.env.TEDIX_RENEWAL_CALLER,
		};
		// An inherited fence is already recorded by the original exchange. Do not
		// bury that cause under thousands of identical observations.
		if (
			phase !== "lock" ||
			(outcome !== "not-needed" && outcome !== "uncertain")
		)
			journalRenewal(entry);
		if (process.env.TEDIX_DEBUG)
			console.error("[tedix] OAuth refresh", JSON.stringify(entry));
	}
}

const SESSION_REFRESH_OUTCOMES = new Set<string>([
	"refreshed",
	"not-needed",
	"deferred-dark-wake",
	"deferred-offline",
	"unavailable",
	"invalidated",
	"uncertain",
	"scope-expanded",
	"failed",
]);

/** Marks the `auth renew` process that only hands the renewer to launchd. */
export const RENEWAL_HANDOFF_ENV = "TEDIX_RENEWAL_HANDOFF";
export const RENEWAL_REJECTED_TOKEN_ENV = "TEDIX_RENEWAL_REJECTED_TOKEN_HASH";

/**
 * Start the real `auth renew` in its own process group and return, so this
 * process can exit and leave the renewer without a parent to be killed
 * through. It inherits stdout and stderr, so the caller of
 * renewStoredSession still reads the outcome when the renewer finishes.
 */
export function handOffRenewal(workspace: string): void {
	const [command, prefix] = selfCommand();
	const { [RENEWAL_HANDOFF_ENV]: _handoff, ...env } = process.env;
	const renewer = spawn(
		command,
		[...prefix, "auth", "renew", "--workspace", workspace],
		{ detached: true, stdio: ["ignore", "inherit", "inherit"], env },
	);
	renewer.once("error", () => {});
	renewer.unref();
}

/** Covers the renewer's lock wait, its bounded request and process start. */
export const DETACHED_RENEWAL_WAIT_MS = 105_000;

/**
 * Renew in a detached `tedix auth renew` process, then adopt its result from
 * disk. Hosts and hooks kill CLI process groups on deadlines (hook reads send
 * SIGKILL 100 ms after SIGTERM). A process killed after the authorization
 * server rotated the refresh token but before it saved the new one loses the
 * only valid token; the next renewal presents the superseded one and the whole
 * family is invalidated for every session on the machine. That is what logged
 * out the night shift on 2026-10-13: a prompt-context hook was cancelled while
 * renewing. The lock already serialises renewals; the renewer's own process
 * group is what lets the rotation survive the caller.
 *
 * A process group is not enough on its own: Claude Code kills a timed-out
 * hook's descendants by parent PID, whatever their group. The child started
 * here is only a handoff (see handOffRenewal): it starts the real renewer and
 * exits at once, which hands the renewer to launchd first. No shell is
 * involved, so the command path and workspace stay plain arguments.
 */
export async function renewStoredSession(
	provider: WorkspaceOAuthProvider,
	options: {
		workspace?: string;
		command?: [string, string[]];
		waitMs?: number;
		rejectedTokenHash?: string;
	} = {},
): Promise<SessionRefreshOutcome> {
	const workspace = options.workspace ?? provider.workspace;
	if (!workspace) return refreshStoredSession(provider, options);
	let stored = readWorkspaceCredentials(workspace);
	provider.reloadCredential(stored ?? undefined);
	if (!stored) return "unavailable";
	if (stored.oauthRefreshInvalidated) return "invalidated";
	if (stored.oauthRefreshPending) {
		// Pending can belong to a live sibling. Wait for its save before deciding
		// the rotation was lost; do not launch another renewer just to read a fence.
		const lock = await acquireCredentialLock(workspace);
		if (!lock) return "failed";
		try {
			stored = readWorkspaceCredentials(workspace);
			provider.reloadCredential(stored ?? undefined);
			if (!stored) return "unavailable";
			if (stored.oauthRefreshInvalidated) return "invalidated";
			if (stored.oauthRefreshPending) return "uncertain";
		} finally {
			lock.release();
		}
	}
	if (!sessionNeedsRefresh(stored, undefined, options.rejectedTokenHash))
		return "not-needed";
	const [command, prefix] = options.command ?? selfCommand();
	const windows = process.platform === "win32";
	const child = spawn(
		command,
		[...prefix, "auth", "renew", "--workspace", workspace],
		{
			detached: !windows,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				[RENEWAL_REJECTED_TOKEN_ENV]: options.rejectedTokenHash ?? "",
				...(windows ? {} : { [RENEWAL_HANDOFF_ENV]: "1" }),
				TEDIX_RENEWAL_CALLER: [
					process.pid,
					...process.argv
						.slice(2)
						.filter((arg) => !arg.startsWith("-"))
						.slice(0, 3)
						.map((arg) => arg.slice(0, 32)),
				].join(" "),
			},
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk;
	});
	const exited = await new Promise<boolean>((resolve) => {
		const timer = setTimeout(
			() => resolve(false),
			options.waitMs ?? DETACHED_RENEWAL_WAIT_MS,
		);
		child.once("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
		child.once("close", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
	// A renewer that outlives the wait keeps running and saves its result.
	child.unref();
	child.stdout.destroy();
	child.stderr.destroy();
	if (stderr) process.stderr.write(stderr);
	const outcome = stdout.trim();
	if (!exited || !SESSION_REFRESH_OUTCOMES.has(outcome)) return "failed";
	if (outcome === "refreshed" || outcome === "not-needed")
		provider.reloadCredential(readWorkspaceCredentials(workspace) ?? undefined);
	return outcome as SessionRefreshOutcome;
}
