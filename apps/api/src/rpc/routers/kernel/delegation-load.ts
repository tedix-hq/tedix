import type { TediCapabilityCard } from "./tedi-capabilities";
import { DEFAULT_DELEGATION_CONCURRENCY } from "./tedi-delegation-policy";

/** Active delegated runs per target tedi id. */
export type DelegationLoad = ReadonlyMap<string, number>;

/**
 * Unsettled rows older than this no longer count as load. The orphan sweep
 * settles a dropped child and its Home run within minutes, so anything older
 * is a stale row, not work the tedi is carrying.
 */
export const DELEGATION_LOAD_WINDOW_MS = 6 * 60 * 60_000;

export interface DelegationCapacity {
	active: number;
	limit: number;
}

export function delegationCapacity(
	card: TediCapabilityCard,
	load: DelegationLoad,
): DelegationCapacity {
	return {
		active: load.get(card.tediId) ?? 0,
		limit: card.delegationConcurrency ?? DEFAULT_DELEGATION_CONCURRENCY,
	};
}
