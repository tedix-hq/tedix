/** workerd can reject a join without settling the original promise. */
export function isAbandonedRequestPromise(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message.startsWith(
			"This promise was created by a request that has since ended, so it can never settle.",
		)
	);
}

/** Retry the join's read once, using the current request's I/O. */
export async function retryAbandonedLoad<T>(
	join: () => Promise<T>,
	restart: () => Promise<T>,
): Promise<T> {
	try {
		return await join();
	} catch (error) {
		if (!isAbandonedRequestPromise(error)) throw error;
		return restart();
	}
}

export function joinOrStartLoad<K, V>(
	loads: Map<K, Promise<V>>,
	key: K,
	start: () => Promise<V>,
	wait: (pending: Promise<V>) => Promise<V> = (pending) => pending,
): Promise<V> {
	const pending = loads.get(key);
	if (!pending) return start();
	return retryAbandonedLoad(
		() => wait(pending),
		() => {
			if (loads.get(key) === pending) loads.delete(key);
			const replacement = loads.get(key);
			return replacement ? wait(replacement) : start();
		},
	);
}
