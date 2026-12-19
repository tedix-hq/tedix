export interface ApiResult {
	ok: boolean;
	status: number;
	result?: unknown;
	detail?: string;
}

export interface ApiClient {
	get(path: string): Promise<ApiResult>;
	post(path: string, body: unknown): Promise<ApiResult>;
}

export function createApiClient(
	accountBase: string,
	apiToken: string,
	fetchImplementation: typeof fetch,
): ApiClient {
	const request = async (
		method: "GET" | "POST",
		path: string,
		body?: unknown,
	): Promise<ApiResult> => {
		let response: Response;
		try {
			response = await fetchImplementation(`${accountBase}${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${apiToken}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		} catch (error) {
			return {
				ok: false,
				status: 0,
				detail: error instanceof Error ? error.message : String(error),
			};
		}
		let envelope:
			| {
					success?: boolean;
					result?: unknown;
					errors?: Array<{ code?: number; message?: string }>;
			  }
			| undefined;
		try {
			envelope = (await response.json()) as typeof envelope;
		} catch {
			envelope = undefined;
		}
		const firstError = envelope?.errors?.[0];
		return {
			ok: response.ok && envelope?.success !== false,
			status: response.status,
			result: envelope?.result,
			detail: firstError
				? `${firstError.code ?? "unknown"}: ${firstError.message ?? ""}`
				: undefined,
		};
	};
	return {
		get: (path) => request("GET", path),
		post: (path, body) => request("POST", path, body),
	};
}
