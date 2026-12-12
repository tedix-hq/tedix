/** Stable prefix for local session data written before the executor cutover. */
export const LEGACY_T3_STORAGE_NAME = "thread-host";
export const T3_EXECUTOR = "t3";

/** Local lookup name only. The original key remains bound to its server session. */
export function currentSessionKey(key: string): string {
	const prefix = `${LEGACY_T3_STORAGE_NAME}:`;
	return key.startsWith(prefix)
		? `${T3_EXECUTOR}:${key.slice(prefix.length)}`
		: key;
}

/** Project an older dispatcher receipt into the current turn format. */
export function migrateT3Turn(row: Record<string, unknown>): void {
	if (!Object.hasOwn(row, "threadHostTurn")) return;
	row.t3Turn ??= row.threadHostTurn;
	delete row.threadHostTurn;
}
