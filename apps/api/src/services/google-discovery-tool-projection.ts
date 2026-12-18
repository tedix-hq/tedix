import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type {
	GoogleDiscoveryDocument,
	GoogleOperation,
} from "./google-discovery-document";
import {
	inputSchemaForOperation,
	outputSchemaForOperation,
} from "./google-discovery-tool-schema";

export function normalizeToolId(methodId: string): string {
	return methodId
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/[^a-zA-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();
}

function endpointFromDiscoveryPath(path: string): string {
	return path.replace(/\{([^}]+)\}/g, ":$1").replace(/^\/+/, "");
}

function baseUrlForDocument(doc: GoogleDiscoveryDocument): string {
	const rootUrl = doc.rootUrl ?? doc.baseUrl;
	if (!rootUrl)
		throw new Error("Google Discovery document missing rootUrl/baseUrl");
	return rootUrl.replace(/\/+$/, "");
}

export function projectDiscoveryTool(
	operation: GoogleOperation,
	connection: {
		connectionProviderId: string;
		connectionScope?: "tenant" | "user" | "hybrid";
	},
) {
	const staticParams =
		operation.service === "gmail" && operation.method.parameters?.userId
			? { userId: "me" }
			: undefined;
	const inputSchema = inputSchemaForOperation(
		operation,
		new Set(Object.keys(staticParams ?? {})),
	);
	const outputSchema = outputSchemaForOperation(operation);
	const config = {
		transport: "external",
		method: operation.httpMethod,
		baseUrl: baseUrlForDocument(operation.doc),
		endpoint: endpointFromDiscoveryPath(operation.path),
		...(operation.method.request?.$ref
			? { requestBodyParam: "body", requestContentType: "application/json" }
			: {}),
		...(staticParams ? { staticParams } : {}),
		auth: {
			type: "connection",
			connectionId: connection.connectionProviderId,
			scope: connection.connectionScope ?? "user",
			credentialScope: connection.connectionScope ?? "user",
			...(connection.connectionScope === "hybrid"
				? { credentialPreference: "user-first" as const }
				: {}),
		},
		googleDiscovery: {
			service: operation.service,
			version: operation.version,
			revision: operation.revision,
			methodId: operation.methodId,
			scopes: operation.method.scopes ?? [],
			supportsMediaUpload: Boolean(operation.method.supportsMediaUpload),
			supportsMediaDownload: Boolean(operation.method.supportsMediaDownload),
			mediaUpload: operation.method.mediaUpload ?? null,
		},
	} satisfies ToolConfig & Record<string, unknown>;
	return { inputSchema, outputSchema, config };
}
