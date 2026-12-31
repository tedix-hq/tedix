/**
 * User-facing copy for the Tedix Identity journeys (login, OTP, invitation,
 * CLI consent). One module so wording cannot drift between surfaces the way
 * the continuation message once did ("Try the sign-in again." vs "…link
 * again.").
 */
export const IDENTITY_JOURNEY_COPY = {
	errors: {
		/** BYOS login screen: a provider/email interaction threw. */
		signInAdvance: "We could not continue your sign-in. Try again.",
		/** BYOS OTP screen: verify/resend threw. */
		otpVerify: "We could not verify that code. Try again.",
		/** Descope's generic flow failure, rewritten for humans. */
		flowFailed: "We couldn't complete sign-in. Please try again.",
		/** The sign-in form never became ready: its files or first answer are missing. */
		signInStalled:
			"Sign-in is taking too long. Check your internet connection, then try again.",
		/** Descope rejected the emailed link's token (expired, used, or opened elsewhere). */
		linkExpired: "This sign-in link has expired or was already used.",
		/** Post-authentication continuation (organization prepare + handoff). */
		continuation: "We could not finish signing you in. Try the sign-in again.",
		/** Invitation acceptance: token did not prove the invited identity. */
		invitedIdentity:
			"We could not verify the invited identity. Please sign in again.",
	},
	/** Page titles that `acceptTestInvitation` also reads to see how a link ended. */
	invitation: {
		/** Followed by the organization's name. */
		joined: "You have joined",
		signIn: "Finish joining your organization",
		stopped: "Unable to join",
	},
	workspaceSelection: {
		title: "Choose an organization",
		continueLabel: "Continue →",
		preparingLabel: "Preparing consent…",
	},
	permissionReview: {
		title: "Review requested access",
		description: (count: number) =>
			`This client is requesting ${count} specific Tedix capabilities. Expand a group to inspect every permission.`,
	},
} as const;
