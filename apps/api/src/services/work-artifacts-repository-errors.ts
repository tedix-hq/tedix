export function artifactErrorCode(error: unknown): string | null {
	return typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string"
		? error.code
		: null;
}

export class WorkAttemptRepositoryReadError extends Error {
	readonly code: "unavailable" | "not_found";
	constructor(
		code: "unavailable" | "not_found",
		message: string,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = "WorkAttemptRepositoryReadError";
		this.code = code;
	}
}
