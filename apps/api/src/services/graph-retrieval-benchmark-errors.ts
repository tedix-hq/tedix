export class GraphRetrievalBenchmarkServiceError extends Error {
	constructor(
		readonly reason:
			| "not_found"
			| "invalid_pair"
			| "projection_not_ready"
			| "invalid_case",
		message: string,
	) {
		super(message);
		this.name = "GraphRetrievalBenchmarkServiceError";
	}
}
