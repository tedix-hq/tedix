const CARD_VIEW_LIMIT = 5_000;
const FIRST_VIEW_PREFIX = "tedix:card-first-view:";
const DETAILS_PREFIX = "tedix:card-details:";
const OPENED = "opened";
const OPENED_PREFIX = `${OPENED}:`;

const firstViews = new Map<string, number>();
const detailsViews = new Set<string>();
let checkedStoredViews = false;

function pruneStoredViews(storage: Storage, currentKey: string) {
	if (storage.length < CARD_VIEW_LIMIT) return;
	const otherKeys = Object.keys(storage).filter(
		(key) =>
			key !== currentKey &&
			(key.startsWith(FIRST_VIEW_PREFIX) || key.startsWith(DETAILS_PREFIX)),
	);
	const excess = otherKeys.length - (CARD_VIEW_LIMIT - 1);
	if (excess <= 0) return;

	// Storage key order isn't chronological. Legacy details markers have no date.
	const oldest = otherKeys
		.map((key) => {
			const value = storage.getItem(key);
			const timestamp = Number(
				value?.startsWith(OPENED_PREFIX)
					? value.slice(OPENED_PREFIX.length)
					: value,
			);
			return { key, age: Number.isFinite(timestamp) ? timestamp : 0 };
		})
		.sort((a, b) => a.age - b.age);
	for (const { key } of oldest.slice(0, excess)) storage.removeItem(key);
}

function detailsWereOpened(value: string | null): boolean {
	return value === OPENED || value?.startsWith(OPENED_PREFIX) === true;
}

function storeCardView(storageKey: string, value: string) {
	try {
		const storage = localStorage;
		const previous = storage.getItem(storageKey);
		// Clean up old installs even if the first view of this visit is unchanged.
		if (!checkedStoredViews || previous === null) {
			pruneStoredViews(storage, storageKey);
			checkedStoredViews = true;
		}
		const unchanged = storageKey.startsWith(DETAILS_PREFIX)
			? detailsWereOpened(previous)
			: previous === value;
		if (!unchanged) storage.setItem(storageKey, value);
	} catch {
		// Some browsers deny storage. Keep the in-memory view for this visit.
	}
}

export function markCardDetails(key: string) {
	if (!detailsViews.has(key) && detailsViews.size >= CARD_VIEW_LIMIT)
		detailsViews.delete(detailsViews.values().next().value!);
	detailsViews.add(key);
	storeCardView(`${DETAILS_PREFIX}${key}`, `${OPENED_PREFIX}${Date.now()}`);
}

export function cardDetailsOpened(key: string | null): boolean {
	if (!key) return false;
	if (detailsViews.has(key)) return true;
	try {
		return detailsWereOpened(localStorage.getItem(`${DETAILS_PREFIX}${key}`));
	} catch {
		return false;
	}
}

export function readCardFirstView(
	key: string,
	now = Date.now(),
): number | undefined {
	const inMemory = firstViews.get(key);
	if (inMemory && inMemory <= now) return inMemory;
	try {
		const stored = Number(localStorage.getItem(`${FIRST_VIEW_PREFIX}${key}`));
		if (Number.isFinite(stored) && stored > 0 && stored <= now) return stored;
	} catch {
		// An embedded browser may deny storage; the current visit still has an in-memory clock.
	}
	return undefined;
}

/** Persist the first view across navigation and reloads, scoped to person and source version. */
export function cardFirstView(key: string, now = Date.now()): number {
	const first = readCardFirstView(key, now) ?? now;
	if (!firstViews.has(key) && firstViews.size >= CARD_VIEW_LIMIT)
		firstViews.delete(firstViews.keys().next().value!);
	firstViews.set(key, first);
	storeCardView(`${FIRST_VIEW_PREFIX}${key}`, String(first));
	return first;
}

export function cardDecisionTiming(
	key: string | null,
	decidedAt = Date.now(),
): { firstViewedAt?: number; elapsedMs?: number } {
	const firstViewedAt = key ? readCardFirstView(key, decidedAt) : undefined;
	return firstViewedAt === undefined
		? {}
		: { firstViewedAt, elapsedMs: Math.max(0, decidedAt - firstViewedAt) };
}
