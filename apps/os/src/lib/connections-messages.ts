/** The message the /oauth/callback popup posts back to its opener. */
export const CONNECTION_COMPLETE_MESSAGE = "tedix:connection-complete";

/** The message a failed /oauth/callback popup posts back to its opener. */
export const CONNECTION_FAILED_MESSAGE = "tedix:connection-failed";

export const CONNECT_POPUP_ABANDONED_REASON =
	"The connection window closed before the provider finished connecting.";

/** Popup-local correlation survives provider navigation without entering URLs. */
export const CONNECT_FLOW_KEY = "tedix:oauth-flow";

/**
 * Where the callback route should return to when consent had to run as a
 * top-level navigation (popup blocked). Session-scoped so a stale entry cannot
 * outlive the tab that wrote it.
 */
export const CONNECT_RETURN_TO_KEY = "tedix:oauth-return-to";

/** Convert callback reason codes into actionable, user-safe copy. */
export function connectionFailureMessage(reason?: string): string {
	switch (reason) {
		case "reauth_required":
			return "Your sign-in needs refreshing before this provider can be connected.";
		case "account_mismatch":
			return "Your central Tedix sign-in is a different person. Sign in there as the account shown in this workspace, then retry.";
		case "identity_required":
			return "We could not confirm your workspace identity. Refresh, sign in again, and retry.";
		case "issuer_validation_failed":
			return "The provider returned an authorization-server identity that did not match its registered metadata.";
		case "token_exchange_failed":
			return "The provider returned authorization, but Tedix could not exchange it for a token.";
		case "vault_upload_failed":
			return "The provider token could not be saved to this organization's credential vault.";
		case "consent_denied":
			return "The provider authorization was cancelled or denied.";
		case "settle_rejected":
			return "This connection could not be completed from your sign-in: it was started by someone else, or took too long. Start it again from your workspace.";
		case "ticket_missing":
			return "This connection was not started from your own sign-in, so it was not completed. Start the connection again from your workspace.";
		case "ticket_rejected":
			return "This connection could not be completed from your sign-in: it was started by someone else, already completed, or took too long. Start it again.";
		case "grant_unverified":
			return "Tedix could not verify a working connection for this account. Start again and choose the account you want to connect.";
		case "account_identity_mismatch":
			return "The provider returned a different account. Reconnect with the original account or add a separate account.";
		default:
			return "The provider could not be connected.";
	}
}
