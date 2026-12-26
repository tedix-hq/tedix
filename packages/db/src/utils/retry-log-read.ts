import { isLogPartition } from "../log-stores";

/** One short retry of a single read, never of its partition fan-out. */
export async function retryLogRead<T>(
	db: object,
	read: () => PromiseLike<T>,
): Promise<T> {
	try {
		return await read();
	} catch (error) {
		let cause: unknown = error;
		let overloaded = false;
		for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
			overloaded ||= /D1_ERROR[^\n]*overloaded/i.test(cause.message);
			cause = cause.cause;
		}
		if (!isLogPartition(db) || !overloaded) throw error;
		await new Promise((resolve) =>
			setTimeout(resolve, 100 + Math.random() * 100),
		);
		return read();
	}
}
