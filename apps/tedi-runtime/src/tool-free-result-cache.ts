export const TOOL_FREE_RESULT_PREFIX = "pi:tool-free-result:";
// Per facet. Completed admitted turns can also replay from their terminal receipt.
export const TOOL_FREE_RESULT_LIMIT = 8;
const PRUNED_BEFORE_KEY = "pi:tool-free-result-pruned-before";

export function readToolFreeResult<Result>(
	storage: DurableObjectStorage,
	operationId: string,
	input: string,
): Result | undefined {
	const cached = storage.kv.get<{ input: string; result: Result }>(
		TOOL_FREE_RESULT_PREFIX + operationId,
	);
	if (cached && cached.input !== input)
		throw new Error("Admitted tool-free run input changed");
	return cached?.result;
}

export function saveToolFreeResult<Result extends { turnCount: number }>(
	storage: DurableObjectStorage,
	operationId: string,
	input: string,
	result: Result,
	answerId: number,
): void {
	storage.transactionSync(() => {
		const key = TOOL_FREE_RESULT_PREFIX + operationId;
		storage.kv.put(key, { input, result });
		const entries = Array.from(
			storage.kv.list<{ result: { turnCount: number } }>({
				prefix: TOOL_FREE_RESULT_PREFIX,
			}),
		);
		if (entries.length <= TOOL_FREE_RESULT_LIMIT) return;
		entries.sort(([, a], [, b]) => b.result.turnCount - a.result.turnCount);
		for (const [oldKey] of entries.slice(TOOL_FREE_RESULT_LIMIT)) {
			storage.kv.delete(oldKey);
		}
		storage.kv.put(
			PRUNED_BEFORE_KEY,
			Math.max(answerId, storage.kv.get<number>(PRUNED_BEFORE_KEY) ?? 0),
		);
	});
}

/** An older native answer without a result may have aged out. Do not count it
 * as a new turn or allow Pi's request-ID deduplication to bypass the input check. */
export async function assertToolFreeResultNotPruned(
	storage: DurableObjectStorage,
	readAnswerId: () => Promise<number | undefined>,
): Promise<void> {
	const prunedBefore = storage.kv.get<number>(PRUNED_BEFORE_KEY);
	if (prunedBefore === undefined) return;
	const answerId = await readAnswerId();
	if (answerId !== undefined && answerId < prunedBefore)
		throw new Error("Tool-free result is outside the replay window");
}
