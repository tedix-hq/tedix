const CHUNK_CHARS = 32_000;

/** Shown in the chat whose turn it ends. */
export class UnreadablePiCheckpointError extends Error {
	constructor() {
		super(
			"This reply stopped because its saved progress could not be read. Check the steps above, then send your message again.",
		);
	}
}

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

/** Throws `UnreadablePiCheckpointError` when the saved text no longer parses. */
export function readPiCheckpoint<T>(
	storage: DurableObjectStorage,
	key: string,
): T | undefined {
	const chunks = storage.kv.get<number>(key);
	if (chunks === undefined) return undefined;
	const json = Array.from({ length: chunks }, (_, index) =>
		storage.kv.get<string>(`${key}:${index}`),
	).join("");
	try {
		return JSON.parse(json) as T;
	} catch {
		// The parser's own message quotes the chat.
		throw new UnreadablePiCheckpointError();
	}
}

const TURN_CHECKPOINT = "workspace-pi-checkpoint:";
/** The turn a chat's own object works on, or worked on last. */
export const ACTIVE_PI_TURN = "workspace-pi-turn";

export const piCheckpointKey = (turnId: string) => TURN_CHECKPOINT + turnId;

export const hasPiCheckpoint = (storage: DurableObjectStorage, key: string) =>
	storage.kv.get(key) !== undefined;

export function deletePiCheckpoint(storage: DurableObjectStorage, key: string) {
	const chunks = storage.kv.get<number>(key);
	if (chunks === undefined) return;
	storage.transactionSync(() => {
		for (let index = 0; index < chunks; index++)
			storage.kv.delete(`${key}:${index}`);
		storage.kv.delete(key);
	});
}

const isCheckpoint = (key: string) =>
	key === ACTIVE_PI_TURN || key.startsWith(TURN_CHECKPOINT);
const CHUNK_KEY = /:\d+$/;
const isChunk = (key: string) =>
	CHUNK_KEY.test(key) && isCheckpoint(key.replace(CHUNK_KEY, ""));

/** The saved pieces of a checkpoint; none for any other record. */
export function piCheckpointChunks(
	storage: DurableObjectStorage,
	key: string,
): Array<[key: string, text: string]> {
	if (!isCheckpoint(key)) return [];
	return Array.from(
		{ length: storage.kv.get<number>(key) ?? 0 },
		(_, index) => [
			`${key}:${index}`,
			storage.kv.get<string>(`${key}:${index}`) ?? "",
		],
	);
}

export type PiCheckpointState = "none" | "readable" | "unreadable";

export function piCheckpointState(
	storage: DurableObjectStorage,
	key: string,
): PiCheckpointState {
	try {
		return readPiCheckpoint(storage, key) === undefined ? "none" : "readable";
	} catch (error) {
		if (error instanceof UnreadablePiCheckpointError) return "unreadable";
		throw error;
	}
}

/** The turns whose progress the workspace keeps while they run. */
export const piCheckpointKeys = (storage: DurableObjectStorage) =>
	Array.from(
		storage.kv.list({ prefix: TURN_CHECKPOINT }),
		([key]) => key,
	).filter((key) => !isChunk(key));

/**
 * The key-value records of a store with each checkpoint as the one value it
 * is. A chunk is a cut piece of JSON: whoever changes it as text, such as the
 * clean-up of quoted billing answers, leaves a turn that no longer parses.
 */
export function wholeRecords(storage: DurableObjectStorage) {
	const { kv } = storage;
	const read = (key: string, value: unknown) => {
		if (!isCheckpoint(key)) return value;
		// An unreadable turn is ended by its chat; there is no value to clean.
		return piCheckpointState(storage, key) === "readable"
			? readPiCheckpoint(storage, key)
			: null;
	};
	return {
		*list(options?: {
			startAfter?: string;
		}): Generator<readonly [string, unknown]> {
			for (const [key, value] of kv.list(options))
				if (!isChunk(key)) yield [key, read(key, value)];
		},
		get: (key: string) => read(key, kv.get(key)),
		put(key: string, value: unknown) {
			if (isCheckpoint(key)) writePiCheckpoint(storage, key, value);
			else kv.put(key, value);
		},
	};
}
