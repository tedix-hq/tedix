/**
 * Remember accounts their provider no longer accepts.
 *
 * Only the provider's own "not accepted" answer marks an account. A timeout, a
 * rate limit or a server error says nothing about it. The mark goes when a call
 * works again or somebody connects the account again.
 */

import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { DbQueryClient } from "../query-client";
import {
	type AccountOwner,
	readAccountMarks,
	recordAccountMarks,
} from "./connection-account-marks";
import { getConnectionProviderByDescopeAppId } from "./connection-providers";
import {
	personalConnectionEntry,
	readPersonalAccountOutcomes,
} from "./personal-connection-records";

/** The account a credential belongs to, as Connections lists it. */
async function accountKey(
	db: DbQueryClient,
	credential: SelectedConnectionCredential,
): Promise<string> {
	const { providerId, connectionInstanceId, organizationId } = credential;
	if (connectionInstanceId) return connectionInstanceId;
	if (credential.scope === "tenant") return providerId;
	const [{ sharedWith }, provider] = await Promise.all([
		readPersonalAccountOutcomes(db, credential.userId),
		getConnectionProviderByDescopeAppId(db, providerId),
	]);
	return (
		sharedWith.get(providerId) ??
		personalConnectionEntry(
			providerId,
			provider?.type === "api_key" ? organizationId : undefined,
		)
	);
}

/** Record whether a provider accepted the account a call used. */
export async function noteAccountAnswer(
	db: DbQueryClient,
	credential: SelectedConnectionCredential,
	accepted: boolean,
	now = new Date().toISOString(),
): Promise<void> {
	const owner =
		credential.scope === "user"
			? { userId: credential.userId }
			: { organizationId: credential.organizationId };
	const marks = await readAccountMarks(db, "refused", owner);
	if (accepted && !marks.size) return;
	const key = await accountKey(db, credential);
	if (accepted) return clearRefusedAccounts(db, owner, [key]);
	if (!marks.has(key))
		await recordAccountMarks(
			db,
			"refused",
			owner,
			new Map([[key, { since: now }]]),
		);
}

/** The account works, was connected again or is gone. */
export async function clearRefusedAccounts(
	db: DbQueryClient,
	owner: AccountOwner,
	keys: readonly string[],
): Promise<void> {
	if (!keys.length) return;
	const marks = await readAccountMarks(db, "refused", owner);
	const refused = keys.filter((key) => marks.has(key));
	if (!refused.length) return;
	await recordAccountMarks(
		db,
		"refused",
		owner,
		new Map(refused.map((key) => [key, null])),
	);
}
