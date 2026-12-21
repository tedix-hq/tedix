import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { parse as parseYaml } from "yaml";
import type { JsonObject } from "./openapi-schema-normalize";

const OPENAPI_CONFIG_OVERLAY_KEYS = ["layoutId", "layoutSpec"] as const;
export const MAX_OPENAPI_SPEC_BYTES = 5 * 1024 * 1024;
const OPENAPI_SPEC_FETCH_TIMEOUT_MS = 30_000;

export function jsonEqual(a: unknown, b: unknown): boolean {
	return stableStringify(a ?? null) === stableStringify(b ?? null);
}

export function mergeOpenApiConfigOverlay(
	generatedConfig: ToolConfig & JsonObject,
	existingConfig: unknown,
	options: { preserveWidgetProjection?: boolean } = {
		preserveWidgetProjection: true,
	},
): ToolConfig & JsonObject {
	if (!isRecord(existingConfig)) return generatedConfig;

	if (options.preserveWidgetProjection === false) return generatedConfig;

	const overlay = Object.fromEntries(
		OPENAPI_CONFIG_OVERLAY_KEYS.flatMap((key) =>
			existingConfig[key] === undefined ? [] : [[key, existingConfig[key]]],
		),
	);

	return {
		...generatedConfig,
		...overlay,
	};
}

export function annotationsForMethod(method: string): {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
} {
	const normalizedMethod = method.toUpperCase();
	return {
		readOnlyHint: normalizedMethod === "GET",
		destructiveHint: normalizedMethod === "DELETE",
		idempotentHint: ["GET", "PUT", "DELETE"].includes(normalizedMethod),
		openWorldHint: true,
	};
}

export function writeCapabilityForMethod(
	method: string,
): "read" | "write" | "destructive" {
	const normalizedMethod = method.toUpperCase();
	if (normalizedMethod === "GET") return "read";
	if (normalizedMethod === "DELETE") return "destructive";
	return "write";
}

export async function parseOpenApiSpecResponse(
	response: Response,
	signal?: AbortSignal,
): Promise<unknown> {
	const declaredBytes = Number(response.headers.get("content-length"));
	if (
		Number.isFinite(declaredBytes) &&
		declaredBytes > MAX_OPENAPI_SPEC_BYTES
	) {
		throw new Error(
			`OpenAPI spec is ${declaredBytes} bytes; maximum is ${MAX_OPENAPI_SPEC_BYTES}. Publish a service-specific or pre-filtered spec before enabling scheduled sync.`,
		);
	}

	const reader = response.body?.getReader();
	if (!reader) throw new Error("OpenAPI spec response has no body");
	const decoder = new TextDecoder();
	let receivedBytes = 0;
	let text = "";
	const abortRead = () => void reader.cancel(signal?.reason).catch(() => {});
	signal?.addEventListener("abort", abortRead, { once: true });
	try {
		while (true) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			receivedBytes += value.byteLength;
			if (receivedBytes > MAX_OPENAPI_SPEC_BYTES) {
				await reader.cancel();
				throw new Error(
					`OpenAPI spec exceeded ${MAX_OPENAPI_SPEC_BYTES} bytes while downloading. Publish a service-specific or pre-filtered spec before enabling scheduled sync.`,
				);
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		signal?.removeEventListener("abort", abortRead);
	}
	text += decoder.decode();
	const contentType = response.headers.get("content-type") ?? "";
	if (
		contentType.includes("json") ||
		response.url.endsWith(".json") ||
		text.trimStart().startsWith("{")
	) {
		return JSON.parse(text);
	}
	return parseYaml(text);
}

export async function fetchOpenApiSpec(
	specUrl: string,
	timeoutMs = OPENAPI_SPEC_FETCH_TIMEOUT_MS,
): Promise<unknown> {
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		const response = await fetch(specUrl, { signal });
		if (!response.ok) {
			throw new Error(
				`OpenAPI spec fetch failed for ${specUrl}: HTTP ${response.status}`,
			);
		}
		return await parseOpenApiSpecResponse(response, signal);
	} catch (error) {
		if (signal.aborted) {
			throw new Error(
				`OpenAPI spec fetch failed for ${specUrl}: timed out after ${timeoutMs}ms`,
			);
		}
		throw error;
	}
}
