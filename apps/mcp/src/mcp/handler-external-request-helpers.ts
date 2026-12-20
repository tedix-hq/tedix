import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readToolConfigExtension } from "./tool-config-extensions";

export class ExternalRequestInputError extends Error {
	override name = "ExternalRequestInputError";
}

export function expandExternalBodyTemplate(
	template: unknown,
	params: Record<string, unknown>,
): unknown {
	if (typeof template === "string") {
		const placeholder = template.match(/^\{([A-Za-z_]\w*)\}$/)?.[1];
		if (!placeholder) return template;
		const value = params[placeholder];
		if (
			value === undefined ||
			value === null ||
			(typeof value !== "string" &&
				typeof value !== "number" &&
				typeof value !== "boolean")
		) {
			throw new ExternalRequestInputError(
				`Missing scalar request-body template value: ${placeholder}`,
			);
		}
		return value;
	}
	if (Array.isArray(template)) {
		return template.map((value) => expandExternalBodyTemplate(value, params));
	}
	if (isRecord(template)) {
		return Object.fromEntries(
			Object.entries(template).map(([key, value]) => [
				key,
				expandExternalBodyTemplate(value, params),
			]),
		);
	}
	return template;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
	const normalized = name.toLowerCase();
	return Object.keys(headers).some((key) => key.toLowerCase() === normalized);
}

export function setHeaderIfMissing(
	headers: Record<string, string>,
	name: string,
	value: string,
): void {
	if (!hasHeader(headers, name)) headers[name] = value;
}

/**
 * Tedix-private `x-mcp-header`: a tool config can declare a static map of
 * custom headers forwarded on the upstream/rpc/external request. Values support
 * `{paramName}` placeholders resolved from (and consumed out of) tool input,
 * mirroring `staticHeaders`. Header names are normalized so a tool cannot
 * override Tedix-managed `X-Tedix-*`/`Authorization` headers.
 *
 * This is intentionally not SEP-2243's schema-level `x-mcp-header`, which maps
 * tool input properties to `Mcp-Param-*` request headers.
 */
export function applyMcpCustomHeaders(
	headers: Record<string, string>,
	config: ToolConfig,
	params: Record<string, unknown>,
): void {
	const raw = readToolConfigExtension(config, "x-mcp-header");
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
	for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value !== "string") continue;
		const lower = name.toLowerCase();
		// Do not let config-declared headers clobber Tedix-managed identity/auth.
		if (lower === "authorization" || lower.startsWith("x-tedix-")) continue;
		const resolved = value.replace(/\{(\w+)\}/g, (_, key: string) => {
			const v = params[key];
			if (v !== undefined && v !== null) {
				delete params[key];
				return String(v);
			}
			return "";
		});
		if (resolved) headers[name] = resolved;
	}
}

export function base64ToBytes(base64: string): Uint8Array {
	const compact = base64.replace(/\s/g, "");
	const binary = atob(compact);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	const chunkSize = 32_766; // Multiple of 3 so chunked base64 can be concatenated.
	let encoded = "";
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		const chunk = bytes.subarray(offset, offset + chunkSize);
		let binary = "";
		for (let index = 0; index < chunk.length; index++) {
			binary += String.fromCharCode(chunk[index]!);
		}
		encoded += btoa(binary);
	}
	return encoded;
}

export function parseDataUrl(
	value: string,
): { mimeType?: string; base64: string } | null {
	if (!value.startsWith("data:")) return null;
	const commaIndex = value.indexOf(",");
	if (commaIndex === -1) return null;
	const meta = value.slice(5, commaIndex);
	if (!meta.toLowerCase().includes(";base64")) return null;
	const mimeType = meta.split(";")[0] || undefined;
	return { mimeType, base64: value.slice(commaIndex + 1) };
}
