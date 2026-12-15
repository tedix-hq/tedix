import {
	refreshAuthorization,
	type FetchLike,
} from "@modelcontextprotocol/client";
import { decodeUnverifiedJwtClaims as decodeJwtPayload } from "@tedix/auth/web";
import {
	redactValue,
	scrubKnownSecrets,
	scrubText,
} from "@tedix/context-core/trace-safety";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, renameSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { acquireCredentialLock, type CredentialLock } from "./credential-lock";
import {
	CredentialWriteConflictError,
	credentialDirectory,
	readWorkspaceCredentials,
	type WorkspaceCredential,
	writeWorkspaceCredentials,
} from "./credential-store";
import {
	isInheritedConnectSignIn,
	isValidSelectedOrganizations,
	scopesBeyondGrant,
	validatedLoginTenant,
} from "./oauth-tenant";
import { CLI_VERSION, selfCommand } from "./shared";
import { laneCommand } from "./lane-command";
import type { WorkspaceOAuthProvider } from "./oauth-provider";
import {
	isMultiOrganizationMcpUrl,
	isTedixHostedMcpUrl,
} from "./oauth-scope-selection";

export const SESSION_REFRESH_TIMEOUT_MS = 60_000;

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

export function accessTokenHash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export function sessionAccessTokenExpiry(
	credential: Pick<
		WorkspaceCredential,
		"accessTokenExpiresAtSeconds" | "oauthTokens"
	>,
): number | undefined {
	const token = credential.oauthTokens?.access_token;
	const exp = token ? decodeJwtPayload(token)?.exp : undefined;
	return typeof exp === "number" && Number.isFinite(exp)
		? exp
		: credential.accessTokenExpiresAtSeconds;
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
	if (!credential.oauthTokens.access_token) return true;
	if (
		rejectedTokenHash &&
		accessTokenHash(credential.oauthTokens.access_token) === rejectedTokenHash
	)
		return true;
	// A missing/zero expiry is unknown, not fresh — renew rather than gamble.
	const expiresAt = sessionAccessTokenExpiry(credential);
	return !expiresAt || expiresAt - nowSeconds <= SESSION_REFRESH_SKEW_SECONDS;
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
	if (state.status !== 0 || /\bGraphics\b/.test(state.stdout)) return false;
	// A display that went dark on a Mac that cannot sleep also lacks Graphics.
	// The supervisor holds a sleep assertion, which only applies on AC power.
	const [assertions, power] = await Promise.all([
		laneCommand("/usr/bin/pmset", ["-g", "assertions"], {
			encoding: "utf8",
			timeout: 2_000,
		}),
		laneCommand("/usr/bin/pmset", ["-g", "ps"], {
			encoding: "utf8",
			timeout: 2_000,
		}),
	]);
	// A probe that failed or timed out under load proves nothing: like the
	// system-state read above, an unknown state is not a dark wake.
	if (assertions.status !== 0 || power.status !== 0) return false;
	const sleepPrevented =
		/^\s*PreventSystemSleep\s+[1-9]/m.test(assertions.stdout) &&
		/AC Power/.test(power.stdout);
	return !sleepPrevented;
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
		expectedCredential?: WorkspaceCredential;
	} = {},
): Promise<SessionRefreshOutcome> {
	const workspace = options.workspace ?? provider.workspace;
	if (!workspace) return refreshStoredSession(provider, options);
	const loadCredential = () => {
		const stored = readWorkspaceCredentials(workspace);
		const expected = options.expectedCredential;
		// A long-running MCP connection must not adopt a different sign-in
		// saved under the same workspace name.
		if (
			expected &&
			(stored?.loginId !== expected.loginId ||
				stored?.mcpUrl !== expected.mcpUrl ||
				stored?.org !== expected.org)
		)
			return null;
		provider.reloadCredential(stored ?? undefined);
		return stored;
	};
	let stored = loadCredential();
	if (!stored) return "unavailable";
	if (stored.oauthRefreshInvalidated) return "invalidated";
	if (stored.oauthRefreshPending) {
		// Pending can belong to a live sibling. Wait for its save before deciding
		// the rotation was lost; do not launch another renewer just to read a fence.
		const lock = await acquireCredentialLock(workspace);
		if (!lock) return "failed";
		try {
			stored = loadCredential();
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
	if (
		(outcome === "refreshed" || outcome === "not-needed") &&
		!loadCredential()
	)
		return "unavailable";
	return outcome as SessionRefreshOutcome;
}
