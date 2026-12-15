/** An inner tool returned an error value; keeps its code for plain refusals. */
export class FlowCallError extends Error {
	constructor(
		message: string,
		readonly reason: string,
		readonly code: string | undefined,
		readonly status: number | undefined,
	) {
		super(message);
		this.name = "FlowCallError";
	}
}

/** Turn an access denial from the API into one plain sentence for the caller. */
export function plainRefusal(verb: string, error: unknown): unknown {
	if (
		error instanceof FlowCallError &&
		(error.status === 401 ||
			error.status === 403 ||
			error.code === "FORBIDDEN" ||
			error.code === "UNAUTHORIZED")
	)
		return new Error(`${verb} refused: ${error.reason}`);
	return error;
}
