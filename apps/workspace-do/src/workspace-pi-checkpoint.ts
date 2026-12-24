const CHUNK_CHARS = 32_000;

/** A plan may contain many messages, each safely below SQLite's row limit. */
export function writePiCheckpoint(
	storage: DurableObjectStorage,
	key: string,
	value: unknown,
) {
	const json = JSON.stringify(value);
	storage.transactionSync(() => {
		const previous = storage.kv.get<number>(key) ?? 0;
		const chunks = Math.ceil(json.length / CHUNK_CHARS);
		for (let index = 0; index < chunks; index++) {
			const start = index * CHUNK_CHARS;
			storage.kv.put(`${key}:${index}`, json.slice(start, start + CHUNK_CHARS));
		}
		for (let index = chunks; index < previous; index++)
			storage.kv.delete(`${key}:${index}`);
		storage.kv.put(key, chunks);
	});
}

export function readPiCheckpoint<T>(
	storage: DurableObjectStorage,
	key: string,
): T | undefined {
	const chunks = storage.kv.get<number>(key);
	if (chunks === undefined) return undefined;
	const json = Array.from({ length: chunks }, (_, index) =>
		storage.kv.get<string>(`${key}:${index}`),
	).join("");
	return JSON.parse(json) as T;
}

export const piCheckpointKey = (turnId: string) =>
	`workspace-pi-checkpoint:${turnId}`;

export function deletePiCheckpoint(storage: DurableObjectStorage, key: string) {
	const chunks = storage.kv.get<number>(key);
	if (chunks === undefined) return;
	storage.transactionSync(() => {
		for (let index = 0; index < chunks; index++)
			storage.kv.delete(`${key}:${index}`);
		storage.kv.delete(key);
	});
}
