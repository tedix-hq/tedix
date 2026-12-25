/**
 * Put on a read's `meta` to have it read again when the server says something
 * changed (see `lib/live-changes.ts`). Such a read needs no polling interval.
 */
export const LIVE_QUERY_META = { live: true } as const;
