/** A refused or failed schema rollout; `status` is the HTTP status callers report. */
export class RolloutError extends Error {
	constructor(
		message: string,
		readonly status: number = 500,
	) {
		super(message);
	}
}
