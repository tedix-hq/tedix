export class FactoryBuildError extends Error {
	constructor(
		readonly code: "BAD_REQUEST" | "CONFLICT",
		message: string,
	) {
		super(message);
	}
}
