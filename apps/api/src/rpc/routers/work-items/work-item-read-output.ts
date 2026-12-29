import { isRecord } from "@tedix/api-contract/utils/is-record";

/**
 * A run blocker can point at a system request addressed to a different
 * principal. Its id is for readiness evaluation. Readers discover actionable
 * request ids through the participant-scoped Work request lists.
 */
export function workItemReadOutput<T extends { metadata: unknown }>(
	item: T,
): T {
	const metadata = item.metadata;
	if (!isRecord(metadata) || !isRecord(metadata.runBlock)) return item;
	const {
		interactionId: _interactionId,
		expiryRetryOf,
		expiryClosedBy,
		...runBlock
	} = metadata.runBlock;
	return {
		...item,
		metadata: {
			...metadata,
			runBlock: {
				...runBlock,
				...(typeof expiryRetryOf === "string" ? { expiryRetried: true } : {}),
				...(typeof expiryClosedBy === "string"
					? { closedAfterRequestExpiry: true }
					: {}),
			},
		},
	};
}
