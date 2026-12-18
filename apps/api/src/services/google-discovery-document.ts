import { isRecord } from "@tedix/api-contract/utils/is-record";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface GoogleDiscoveryServiceConfig {
	name: string;
	version: string;
	discoveryUrl?: string;
}

export interface GoogleDiscoveryDocument {
	name?: string;
	version?: string;
	revision?: string;
	rootUrl?: string;
	baseUrl?: string;
	servicePath?: string;
	schemas?: Record<string, Record<string, unknown>>;
	resources?: Record<string, GoogleResource>;
	methods?: Record<string, GoogleMethod>;
}

interface GoogleResource {
	resources?: Record<string, GoogleResource>;
	methods?: Record<string, GoogleMethod>;
}

interface GoogleMethod {
	id?: string;
	path?: string;
	httpMethod?: string;
	description?: string;
	parameters?: Record<string, GoogleParameter>;
	request?: { $ref?: string };
	response?: { $ref?: string };
	scopes?: string[];
	supportsMediaUpload?: boolean;
	mediaUpload?: unknown;
	supportsMediaDownload?: boolean;
}

export interface GoogleParameter {
	type?: string;
	format?: string;
	description?: string;
	required?: boolean;
	repeated?: boolean;
	enum?: string[];
	location?: string;
	default?: unknown;
}

export interface GoogleOperation {
	service: string;
	version: string;
	revision?: string;
	methodId: string;
	httpMethod: HttpMethod;
	path: string;
	method: GoogleMethod;
	doc: GoogleDiscoveryDocument;
}

export function discoveryUrlFor(service: GoogleDiscoveryServiceConfig): string {
	return (
		service.discoveryUrl ??
		`https://www.googleapis.com/discovery/v1/apis/${encodeURIComponent(
			service.name,
		)}/${encodeURIComponent(service.version)}/rest`
	);
}

export const GOOGLE_DISCOVERY_FETCH_TIMEOUT_MS = 15_000;
const MAX_GOOGLE_DISCOVERY_BYTES = 5 * 1024 * 1024;

async function readDiscoveryText(
	response: Response,
	label: string,
): Promise<string> {
	const declaredBytes = Number(response.headers.get("content-length"));
	if (
		Number.isFinite(declaredBytes) &&
		declaredBytes > MAX_GOOGLE_DISCOVERY_BYTES
	) {
		await response.body?.cancel();
		throw new Error(
			`Google Discovery document for ${label} is ${declaredBytes} bytes; maximum is ${MAX_GOOGLE_DISCOVERY_BYTES}`,
		);
	}
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error(`Google Discovery response for ${label} has no body`);
	}
	const decoder = new TextDecoder();
	let receivedBytes = 0;
	let text = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		receivedBytes += value.byteLength;
		if (receivedBytes > MAX_GOOGLE_DISCOVERY_BYTES) {
			await reader.cancel();
			throw new Error(
				`Google Discovery document for ${label} exceeded ${MAX_GOOGLE_DISCOVERY_BYTES} bytes while downloading`,
			);
		}
		text += decoder.decode(value, { stream: true });
	}
	return text + decoder.decode();
}

export async function fetchDiscoveryDocument(
	service: GoogleDiscoveryServiceConfig,
): Promise<GoogleDiscoveryDocument> {
	const label = `${service.name} ${service.version}`;
	let text: string;
	try {
		const response = await fetch(discoveryUrlFor(service), {
			signal: AbortSignal.timeout(GOOGLE_DISCOVERY_FETCH_TIMEOUT_MS),
		});
		if (!response.ok) {
			throw new Error(
				`Google Discovery fetch failed for ${label}: HTTP ${response.status}`,
			);
		}
		text = await readDiscoveryText(response, label);
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "TimeoutError" || error.name === "AbortError")
		) {
			throw new Error(
				`Google Discovery fetch timed out for ${label} after ${GOOGLE_DISCOVERY_FETCH_TIMEOUT_MS}ms`,
			);
		}
		throw error;
	}
	const body = JSON.parse(text) as unknown;
	if (!isRecord(body)) {
		throw new Error(
			`Google Discovery document must be an object for ${service.name}`,
		);
	}
	return body as GoogleDiscoveryDocument;
}

export function collectOperations(
	doc: GoogleDiscoveryDocument,
	service: GoogleDiscoveryServiceConfig,
): GoogleOperation[] {
	const operations: GoogleOperation[] = [];
	const visit = (resource: GoogleResource | GoogleDiscoveryDocument) => {
		for (const method of Object.values(resource.methods ?? {})) {
			if (!method.id || !method.path || !method.httpMethod) continue;
			const httpMethod = method.httpMethod.toUpperCase();
			if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(httpMethod)) {
				continue;
			}
			operations.push({
				service: service.name,
				version: service.version,
				revision: doc.revision,
				methodId: method.id,
				httpMethod: httpMethod as HttpMethod,
				path: method.path,
				method,
				doc,
			});
		}
		for (const child of Object.values(resource.resources ?? {})) {
			visit(child);
		}
	};
	visit(doc);
	return operations;
}
