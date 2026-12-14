import { spawnSync } from "node:child_process";
import { decodeUnverifiedJwtClaims as decodeJwtPayload } from "@tedix/auth/web";
import {
	auth,
	discoverOAuthProtectedResourceMetadata,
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
import { scopesBeyondGrant, validatedLoginTenant } from "./oauth-tenant";
import {
	readWorkspaceCredentials,
	type WorkspaceCredential,
	writeWorkspaceCredentials,
} from "./credential-store";
import { runLoopbackCapture } from "./oauth-loopback";
import {
	isMultiOrganizationMcpUrl,
	isTedixHostedMcpUrl,
	minimalScopeProfileFor,
	OAuthConsentRequiredError,
	selectConnectConsentRequestScope,
	selectInteractiveOAuthChallengeScope,
	selectInteractiveOAuthScope,
	selectRequestedOAuthScope,
	type InteractiveOAuthScopeProfile,
} from "./oauth-scope-selection";
import {
	accessTokenHash,
	renewStoredSession,
	sessionAccessTokenExpiry,
	sessionNeedsRefresh,
	sessionRefreshDeferralMessage,
	type SessionRefreshOutcome,
} from "./stored-session-renewal";

const DEFAULT_PORT = 8976;
export const TEDIX_OAUTH_CLIENT_ID = TEDIX_CLI_OAUTH_CLIENT_ID;
export const TEDIX_OAUTH_CLIENT_URI =
	process.env.TEDIX_OAUTH_CLIENT_URI?.trim() || "https://tedix.dev";
export const TEDIX_OAUTH_LOGO_URI =
	process.env.TEDIX_OAUTH_LOGO_URI?.trim() ||
	"https://os.tedix.dev/images/tedi-astronaut-waving.png";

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
				message: "Tedix couldn’t confirm and save this sign-in.",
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

	async requestAccessToken(): Promise<string | undefined> {
		const saved = this.#credential;
		if (!this.#options.persist || !saved) return this.#tokens?.access_token;
		if (
			sessionNeedsRefresh({
				...saved,
				oauthTokens: this.#tokens,
				accessTokenExpiresAtSeconds: this.#accessTokenExpiresAtSeconds,
			})
		) {
			const outcome = await (this.#proactiveRenewal ??=
				this.refreshSession().finally(() => {
					this.#proactiveRenewal = undefined;
				}));
			if (outcome !== "refreshed" && outcome !== "not-needed") {
				throw new Error(
					sessionRefreshDeferralMessage(outcome) ??
						`Stored login renewal failed (${outcome}). No MCP request was sent.`,
				);
			}
		}
		const token = this.#tokens?.access_token;
		const currentExpiry = sessionAccessTokenExpiry({
			oauthTokens: this.#tokens,
			accessTokenExpiresAtSeconds: this.#accessTokenExpiresAtSeconds,
		});
		if (
			!token ||
			(currentExpiry !== undefined && currentExpiry <= Date.now() / 1000)
		) {
			throw new Error(
				"Stored login has no usable access token. Run `tedix login` to reconnect.",
			);
		}
		return token;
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
			expectedCredential: this.#credential,
			rejectedTokenHash: rejectedAccessToken
				? accessTokenHash(rejectedAccessToken)
				: undefined,
		});
	}

	#proactiveRenewal: Promise<SessionRefreshOutcome> | undefined;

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
