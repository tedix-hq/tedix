type InboxWakeReceipt = {
	runId: string;
	rowIds: string[];
	/** Failed turns since the conversation's last acknowledged wake. */
	failures?: number;
};

export function inboxWakeReceiptKey(
	organizationId: string,
	conversationId: string,
) {
	return `inbox-wake-receipt:${organizationId}:${conversationId}`;
}

/**
 * Wake rows a wake turn left pending because their direct parent stayed open,
 * keyed by wake-row id. Each retry waits longer; after the last one the row is
 * acknowledged and the reconcile sweep keeps owning the parent.
 */
type InboxWakeHolds = Record<string, { attempts: number; notBefore: number }>;

export function inboxWakeHoldKey(
	organizationId: string,
	conversationId: string,
) {
	return `inbox-wake-hold:${organizationId}:${conversationId}`;
}

export function readInboxWakeReceipt(kv: SyncKvStorage, key: string) {
	return kv.get<InboxWakeReceipt>(key);
}

export function readInboxWakeHolds(kv: SyncKvStorage, key: string) {
	return kv.get<InboxWakeHolds>(key);
}
