import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { AwsClient } from "aws4fetch";

export interface AwsCredentials {
	accessKeyId: string;
	secretAccessKey: string;
}

/** Covers aws4fetch's retries and the body read of one AWS call. */
const AWS_TIMEOUT_MS = 30_000;
/** A full GetMetricData page (100,800 data points) is a few MB of JSON. */
const AWS_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export async function awsJson(
	client: AwsClient,
	url: string,
	target: string,
	contentType: string,
	body: unknown,
): Promise<Record<string, unknown>> {
	const signal = AbortSignal.timeout(AWS_TIMEOUT_MS);
	const response = await client.fetch(url, {
		method: "POST",
		headers: { "content-type": contentType, "x-amz-target": target },
		body: JSON.stringify(body),
		signal,
	});
	const bytes = await readBytesCapped(response, AWS_MAX_RESPONSE_BYTES, signal);
	if (!bytes) throw new Error(`AWS ${target} failed: response too large`);
	const text = new TextDecoder().decode(bytes);
	if (!response.ok) {
		let code = "";
		try {
			const parsed = JSON.parse(text) as { __type?: unknown; code?: unknown };
			code = String(parsed.__type ?? parsed.code ?? "");
		} catch {
			// A non-JSON error body has no code to report.
		}
		throw new Error(
			`AWS ${target} failed: HTTP ${response.status}${code ? ` ${code.split("#").at(-1)}` : ""}`,
		);
	}
	return JSON.parse(text) as Record<string, unknown>;
}

export function cloudWatch(
	credentials: AwsCredentials,
	region: string,
	operation: "ListMetrics" | "GetMetricData",
	body: unknown,
): Promise<Record<string, unknown>> {
	const client = new AwsClient({
		...credentials,
		service: "monitoring",
		region,
		retries: 2,
	});
	return awsJson(
		client,
		`https://monitoring.${region}.amazonaws.com/`,
		`GraniteServiceVersion20100801.${operation}`,
		"application/x-amz-json-1.0",
		body,
	);
}

export function toIso(timestamp: unknown): string | null {
	const ms =
		typeof timestamp === "number"
			? timestamp * 1000
			: typeof timestamp === "string"
				? Date.parse(timestamp)
				: Number.NaN;
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function nonNegativeCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.round(value)
		: 0;
}
