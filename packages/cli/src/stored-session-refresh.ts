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
import { appendFileSync, renameSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
	acquireCredentialLock,
	holdLateReply,
	type CredentialLock,
} from "./credential-lock";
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
import { CLI_VERSION } from "./shared";
import { renewalSleepCheck, type RenewalSleepCheck } from "./dark-wake";
import {
	sessionNeedsRefresh,
	type SessionRefreshOutcome,
} from "./stored-session-state";
import type { WorkspaceOAuthProvider } from "./oauth-provider";
import {
	isMultiOrganizationMcpUrl,
	isTedixHostedMcpUrl,
} from "./oauth-scope-selection";

const SESSION_REFRESH_TIMEOUT_MS = 60_000;
/** How long the renewer keeps listening after reporting a timeout. */
const LATE_REPLY_WAIT_MS = 240_000;

/**
 * Descope invalidates an entire refresh-token FAMILY when it sees a rotated
 * token reused. Several Tedix sessions share one ~/.tedix/credentials.json, so
 * a second process refreshing from a copy the first already rotated kills the
 * credential for everyone. Nothing but a fresh login recovers it, so it is
 * worth naming rather than reporting as a generic failure.
 */
const REFRESH_FAMILY_INVALIDATED =
	/E064006|(?:refresh[- ]token )?family(?: ID| was)? invalidated/i;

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
 *
 * A request that misses its deadline after it was sent reports `uncertain`, but
 * the exchange stays open in this process for `lateReplyMs`. The reply to that
 * one request is the only copy of a rotated token, and the old token must never
 * be sent again, so saving a late reply is the only recovery without a login.
 */
export function refreshStoredSession(
	provider: WorkspaceOAuthProvider,
	options: RefreshOptions = {},
): Promise<SessionRefreshOutcome> {
	return new Promise((resolve, reject) => {
		exchangeStoredSession(provider, options, () => resolve("uncertain")).then(
			resolve,
			reject,
		);
	});
}

interface RefreshOptions {
	fetchFn?: FetchLike;
	timeoutMs?: number;
	lateReplyMs?: number;
	workspace?: string;
	rejectedTokenHash?: string;
	sleepCheck?: () => RenewalSleepCheck | Promise<RenewalSleepCheck>;
	hasNetwork?: (input: Parameters<FetchLike>[0]) => boolean;
}

async function exchangeStoredSession(
	provider: WorkspaceOAuthProvider,
	options: RefreshOptions,
	reportUncertain: () => void,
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
	let lateReply: CredentialLock | undefined;
	const started = Date.now();
	let lockWaitMs = 0;
	let outcome = "failed" as SessionRefreshOutcome;
	let phase: "lock" | "not-sent" | "sent" | "received" | "saved" = "lock";
	let sleepCheck: RenewalSleepCheck | undefined;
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
	// Once the timeout is reported, the caller has closed this process's output.
	const warn = (message: string) => {
		if (!lateReply) console.error(message);
	};
	const record = () => {
		const entry = {
			at: new Date().toISOString(),
			startedAt: new Date(started).toISOString(),
			version: CLI_VERSION,
			pid: process.pid,
			ppid: process.ppid,
			workspace: workspace ?? (process.env.NODE_ENV === "test" ? "test" : null),
			result: outcome,
			phase,
			sleepCheck,
			lockWaitMs,
			elapsedMs: Date.now() - started,
			lateReply: lateReply && phase !== "sent" ? true : undefined,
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
		// Past it, a sent request keeps only the late-reply marker. The pending
		// fence stops every other renewer, and the save below is conditional on
		// that fence, so a login made in the meantime is never overwritten.
		const controller = new AbortController();
		let refreshSent = false;
		const abort = () =>
			controller.abort(new Error("OAuth session refresh timed out"));
		timer = setTimeout(() => {
			if (!workspace || !expectedCredential?.oauthRefreshPending)
				return abort();
			try {
				// Claimed before the refresh lock is released, so observers always
				// see one of the two held.
				lateReply = holdLateReply(workspace);
			} catch {
				return abort();
			}
			lock?.release();
			timer = setTimeout(abort, options.lateReplyMs ?? LATE_REPLY_WAIT_MS);
			finish("uncertain");
			failure = "timeout";
			record();
			failure = undefined;
			reportUncertain();
		}, options.timeoutMs ?? SESSION_REFRESH_TIMEOUT_MS);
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
					sleepCheck = await (options.sleepCheck ?? renewalSleepCheck)();
					if (sleepCheck.wait) deferred = "deferred-dark-wake";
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
			warn(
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
			warn(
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
				warn(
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
			warn(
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
		lateReply?.release();
		record();
	}
}
