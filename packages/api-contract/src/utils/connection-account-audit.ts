export const CONNECTION_ACCOUNT_USED = "connection.account.used";
export const CONNECTION_ACCOUNT_RESOURCE = "connection_account";

/** A non-secret account slot. Organization is indexed separately by the audit store. */
export function connectionAccountAuditKey(input: {
	providerId: string;
	connectionInstanceId?: string;
	ownerUserId?: string;
}): string {
	return JSON.stringify([
		input.providerId,
		input.connectionInstanceId ?? null,
		input.ownerUserId ?? null,
	]);
}
