const STREAM_SETTLE_BOUND_MS = 2_000;

export async function awaitWithSettleBound<T>(
	promise: PromiseLike<T>,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(message)),
					STREAM_SETTLE_BOUND_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** An expected abort after another request wins the hedge race. */
export class HedgeLostError extends Error {
	constructor(lane?: string) {
		super(
			`[kernel] route stream${lane ? ` (${lane})` : ""} lost the hedge race`,
		);
	}
}

/**
 * The Home answer stream ended before its answer did: the model hit its
 * output limit, the step limit, or produced no text. Text streamed before that
 * (a preamble such as "I'll read the app files first") is not an answer.
 */
export class HomeAnswerIncompleteError extends Error {
	override readonly name = "HomeAnswerIncompleteError";
	readonly finishReason: string;
	constructor(finishReason: string) {
		super(`Incomplete Home answer stream (finish: ${finishReason})`);
		this.finishReason = finishReason;
	}
}

export function isHomeAnswerIncompleteError(error: unknown): boolean {
	return (
		error instanceof HomeAnswerIncompleteError ||
		(error instanceof Error && error.name === "HomeAnswerIncompleteError")
	);
}

/** The route stream ended without a single partial object. */
export class EmptyRouteStreamError extends Error {
	constructor(cause: unknown) {
		super("[kernel] route stream produced no object", { cause });
	}
}
