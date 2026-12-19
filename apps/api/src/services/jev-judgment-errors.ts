/** Paid usage could not reach D1. The caller must retain its execution evidence. */
export class JevUsagePersistenceError extends Error {
	constructor(readonly executionId: string) {
		super(`Jev usage persistence failed for execution ${executionId}`);
		this.name = "JevUsagePersistenceError";
	}
}

export class JevMissingRateError extends Error {
	constructor() {
		super("Jev judgment requires a published provider rate");
		this.name = "JevMissingRateError";
	}
}
