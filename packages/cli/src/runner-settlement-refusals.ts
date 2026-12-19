import { CliReadError } from "./hooks/cli-json-read";
import type { Receipt } from "./lane-receipts";
import { transientReadFailure } from "./read-retry";
import type { SettlementHost } from "./runner-settlement-host";

/** Subject of the Interaction an owner comment opens for the live run. */
const OWNER_UPDATE_SUBJECT = "Acknowledge the owner update before closeout";

/** Push refusals caused only by a lapsed lane credential or ended Attempt. */
const LAPSED_CREDENTIAL =
	/run has ended|credential (?:expired|has not been renewed)|lane credential was no longer live/i;

export function lapsedCredentialRefusal(refusal: string | undefined) {
	return (
		!!refusal?.startsWith("Push refused:") && LAPSED_CREDENTIAL.test(refusal)
	);
}

const LAPSED_CREDENTIAL_BLOCKER =
	"Blocked on an expired lane credential. The push could not be authorized. The next Attempt can push the retained commits with a fresh session.";

/** Closeout refused because the run has not acknowledged an owner comment. */
export function ownerUpdateRefusal(error: unknown) {
	return (
		error instanceof CliReadError &&
		/acknowledge its owner-update Interactions before closeout/.test(
			error.message,
		)
	);
}

/** Retry delivery on the next settlement pass with the same Attempt key. */
async function postCredentialBlocker(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	body: string,
) {
	if (receipt.credentialBlockerPosted) return;
	try {
		await host.call([
			"work",
			"comment",
			receipt.itemId,
			"--body",
			body,
			"--idempotency-key",
			`credential-blocker:${receipt.attemptId}`,
		]);
		receipt.credentialBlockerPosted = true;
		host.save(path, receipt);
	} catch (error) {
		host.log("credential-blocker-deferred", receipt.itemId, String(error));
		host.save(path, receipt);
	}
}

export async function resolveCredentialRefusal(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	pushRefusal: string | undefined,
) {
	if (receipt.outcome === "failed" && lapsedCredentialRefusal(pushRefusal)) {
		// The change is intact; only authorization lapsed. Settle the Attempt
		// expired, not failed, so a fresh admitted session can push it.
		receipt.outcome = "expired";
		receipt.failure = {
			category: "credential_expired",
			step: "push",
			source: "tedix",
			detail: LAPSED_CREDENTIAL_BLOCKER,
		};
		host.log("credential-expired", receipt.itemId, pushRefusal!);
	}
	if (
		receipt.attemptId &&
		(receipt.outcome === "expired" ||
			(receipt.outcome === "failed" && !pushRefusal)) &&
		(receipt.failure?.category === "credential_expired" ||
			receipt.failure?.category === "provider_auth")
	) {
		receipt.outcome = "expired";
		receipt.note =
			receipt.failure.step === "push"
				? LAPSED_CREDENTIAL_BLOCKER
				: receipt.failure.category === "provider_auth"
					? "Blocked on provider authentication. The provider rejected sign-in. Retry after access is restored."
					: "Blocked on an expired credential. Retry with a fresh session.";
		await postCredentialBlocker(host, receipt, path, receipt.note);
		return receipt.credentialBlockerPosted;
	}
	return true;
}

/**
 * Answers, as this run's own session, the owner updates the agent never
 * saw, saying so. A transient read failure is retried on the next pass;
 * any other failure leaves the refusal to settle the Attempt failed.
 */
export async function acknowledgeLateOwnerUpdates(
	host: SettlementHost,
	receipt: Receipt,
) {
	const body = `Received by the runner after this run's agent had finished (Attempt ${receipt.attemptId}). The agent did not read or act on this update; the Attempt settles with the result it already had. A new run is needed to act on it.`;
	let acknowledged = 0;
	try {
		let cursor: unknown;
		for (let page = 0; page < 4; page++) {
			const listed = await host.call<{
				data?: Array<{
					request?: { id?: unknown; version?: unknown; subject?: unknown };
				}>;
				hasMore?: boolean;
				nextCursor?: unknown;
			}>(
				[
					"work",
					"interaction-list",
					"--input",
					JSON.stringify({
						workItemId: receipt.itemId,
						kinds: ["coordination"],
						subjectSearch: OWNER_UPDATE_SUBJECT,
						limit: 5,
						...(cursor ? { cursor } : {}),
					}),
				],
				receipt.session,
				receipt.executorKey,
			);
			for (const { request } of listed.data ?? []) {
				if (
					typeof request?.id !== "string" ||
					typeof request.version !== "number" ||
					request.subject !== OWNER_UPDATE_SUBJECT
				)
					continue;
				await host.call(
					[
						"work",
						"interaction-respond",
						request.id,
						"--input",
						JSON.stringify({
							expectedRequestVersion: request.version,
							responseKind: "coordination_update",
							resolvesRequest: false,
							body,
						}),
					],
					receipt.session,
					receipt.executorKey,
				);
				acknowledged++;
			}
			if (!listed.hasMore || !listed.nextCursor) break;
			cursor = listed.nextCursor;
		}
	} catch (error) {
		if (transientReadFailure(error)) throw error;
		host.log(
			"owner-update-acknowledgment-failed",
			receipt.itemId,
			String(error).slice(0, 400),
		);
	}
	host.log(
		"owner-update-acknowledged",
		receipt.itemId,
		`${acknowledged} owner update(s) arrived after the agent finished Attempt ${receipt.attemptId}; recorded as unread`,
	);
}
