import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	boundMcpResponse,
	ResponseTooLargeError,
} from "@tedix/mcp-shared/bounded-mcp-response";
import { guardedFetch, SsrfBlockedError } from "@tedix/ssrf-guard";
import type {
	CatalogMcpPrompt,
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	ServerContext,
} from "../server-context";
import { isTedixManagedMcpUrl } from "../managed-mcp-auth";
import {
	jsonContent,
	resourceNotFound,
	type ResourceReadContent,
	type ResourceReadResult,
} from "./resource-template-helpers";

async function fetchCatalogConnectionToken(
	agent: ServerContext,
	connectionId: string,
	scope: "tenant" | "user",
	scopes: string[] | null | undefined,
): Promise<string | null> {
	const organizationId =
		agent.callerIdentity?.organizationId ?? agent.app.organizationId;
	if (!organizationId) return null;

	const fetcher = serviceBindingFetch(agent.env.API_SERVICE);

	const rpcInput: Record<string, unknown> = {
		organizationId,
		providerId: connectionId,
		scope,
	};
	if (scopes?.length) rpcInput.scopes = scopes;
	if (agent.callerIdentity?.userId) {
		rpcInput.userId = agent.callerIdentity.userId;
	}

	try {
		const data = await callRpc<{ accessToken?: string }>(
			"connections/fetchOrgToken",
			rpcInput,
			{
				apiUrl: "https://api",
				fetch: fetcher,
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": organizationId,
				},
			},
		);
		return data.accessToken ?? null;
	} catch {
		return null;
	}
}

const UPSTREAM_CATALOG_TIMEOUT_MS = 10_000;

async function readCatalogResponseJson(response: Response): Promise<unknown> {
	const contentType = response.headers.get("Content-Type")?.split(";", 1)[0];
	if (contentType?.trim().toLowerCase() !== "text/event-stream") {
		return response.json();
	}

	const text = await response.text();
	// A POST stream can send notifications before its final JSON-RPC reply.
	const events = text.replace(/\r\n?/g, "\n").split("\n\n");
	for (const event of events.reverse()) {
		const data = Array.from(
			event.matchAll(/(?:^|\n)data(?:: ?([^\n]*))?(?=\n|$)/g),
			(field) => field[1] ?? "",
		);
		if (data.length) return JSON.parse(data.join("\n"));
	}
	return null;
}

/**
 * POST one upstream MCP request and parse its JSON or event-stream reply,
 * bounded in time and size. A timeout, caller cancellation or oversize body
 * throws `failure(reason)`. A body without parseable JSON yields `json: null`.
 */
export async function postUpstreamCatalogJson<T>(
	endpoint: string,
	init: RequestInit,
	options: { allowHttp: boolean; allowInternalHosts: boolean },
	callerSignal: AbortSignal | undefined,
	failure: (reason: string) => Error,
): Promise<{ response: Response; json: T | null }> {
	const timeout = AbortSignal.timeout(UPSTREAM_CATALOG_TIMEOUT_MS);
	const signal = callerSignal
		? AbortSignal.any([timeout, callerSignal])
		: timeout;
	const abortReason = () =>
		failure(
			timeout.aborted
				? `Upstream MCP server did not answer within ${UPSTREAM_CATALOG_TIMEOUT_MS}ms`
				: "Request was cancelled",
		);
	const tooLarge = (error: ResponseTooLargeError) => failure(error.message);

	let response: Response;
	try {
		response = await boundMcpResponse(
			await guardedFetch(endpoint, { ...init, signal }, options),
		);
	} catch (error) {
		if (error instanceof ResponseTooLargeError) throw tooLarge(error);
		if (signal.aborted) throw abortReason();
		throw error;
	}

	const aborted = new Promise<never>((_, reject) => {
		if (signal.aborted) return reject(signal.reason);
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
	aborted.catch(() => {});
	try {
		const json = await Promise.race([
			readCatalogResponseJson(response).catch((error: unknown) => {
				if (error instanceof ResponseTooLargeError) throw error;
				return null;
			}),
			aborted,
		]);
		return { response, json: json as T | null };
	} catch (error) {
		void response.body?.cancel(error).catch(() => {});
		if (error instanceof ResponseTooLargeError) throw tooLarge(error);
		if (signal.aborted) throw abortReason();
		throw error;
	}
}

export async function buildCatalogResourceHeaders(
	agent: ServerContext,
	resource: CatalogMcpResource | CatalogMcpResourceTemplate | CatalogMcpPrompt,
): Promise<Record<string, string>> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	const connectionId =
		resource.connectionProviderId ?? resource.catalogMcp?.scanConnectionId;
	if (!connectionId) return headers;

	const requestedScope = resource.connectionScope ?? "tenant";
	const scopes = resource.connectionScopes ?? null;
	const scopeOrder =
		requestedScope === "hybrid"
			? (["user", "tenant"] as const)
			: ([requestedScope] as const);
	for (const scope of scopeOrder) {
		const token = await fetchCatalogConnectionToken(
			agent,
			connectionId,
			scope,
			scopes,
		);
		if (token) {
			const header =
				resource.catalogMcp?.scanConnectionHeader ?? "Authorization";
			const template =
				resource.catalogMcp?.scanConnectionTemplate ?? "Bearer {token}";
			headers[header] = template.replace("{token}", token);
			break;
		}
	}
	return headers;
}

export async function readUpstreamCatalogResource(
	agent: ServerContext,
	resource: CatalogMcpResource | CatalogMcpResourceTemplate,
	uri: URL,
	signal?: AbortSignal,
): Promise<ResourceReadResult> {
	const endpoint =
		resource.catalogMcp?.mcpEndpointNormalized ?? resource.catalogMcp?.baseUrl;
	if (!endpoint) {
		return jsonContent(uri, {
			uri: uri.toString(),
			name: "name" in resource ? resource.name : null,
			title: resource.title,
			description: resource.description,
			mimeType: resource.mimeType,
			sourceAppSlug: resource.sourceAppSlug,
			error: "No upstream MCP endpoint is stored for this catalog resource.",
		});
	}

	const headers = await buildCatalogResourceHeaders(agent, resource);
	// SSRF guard: the endpoint is a D1-sourced URL and the headers can carry a
	// Token Vault credential. Managed `*.mcp.tedix.dev`-style origins are
	// same-org config, so they keep working (allowInternalHosts), but private
	// IPs, localhost, and http downgrades stay blocked outside local dev.
	const isDev = agent.env.ENVIRONMENT === "development";
	type ReadJson = {
		result?: { contents?: unknown[]; _meta?: Record<string, unknown> };
		error?: { message?: string; code?: number };
	};
	let response: Response;
	let json: ReadJson | null;
	try {
		({ response, json } = await postUpstreamCatalogJson<ReadJson>(
			endpoint,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: crypto.randomUUID(),
					method: "resources/read",
					params: { uri: uri.toString() },
				}),
			},
			{
				allowHttp: isDev,
				allowInternalHosts: isDev || isTedixManagedMcpUrl(endpoint),
			},
			signal,
			(reason) =>
				new ProtocolError(ProtocolErrorCode.InternalError, reason, {
					reason: "upstream_resource_read_failed",
					resourceUri: uri.toString(),
					sourceAppSlug: resource.sourceAppSlug,
				}),
		));
	} catch (error) {
		if (error instanceof SsrfBlockedError) {
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				`Upstream MCP endpoint blocked by SSRF protection: ${error.reason}`,
				{
					reason: "upstream_endpoint_blocked",
					resourceUri: uri.toString(),
					sourceAppSlug: resource.sourceAppSlug,
				},
			);
		}
		throw error;
	}
	if (!response.ok || json?.error || !json?.result?.contents) {
		throw new ProtocolError(
			response.status === 404
				? ProtocolErrorCode.InvalidParams
				: ProtocolErrorCode.InternalError,
			json?.error?.message ??
				`Upstream resource read failed (${response.status})`,
			{
				reason: "upstream_resource_read_failed",
				resourceUri: uri.toString(),
				sourceAppSlug: resource.sourceAppSlug,
				status: response.status,
				upstreamCode: json?.error?.code,
			},
		);
	}
	const contents = json.result.contents.flatMap(
		(content): ResourceReadContent[] => {
			if (!content || typeof content !== "object" || Array.isArray(content)) {
				return [];
			}
			const record = content as Record<string, unknown>;
			const contentUri =
				typeof record.uri === "string" ? record.uri : uri.toString();
			const mimeType =
				typeof record.mimeType === "string" ? record.mimeType : undefined;
			const meta =
				record._meta &&
				typeof record._meta === "object" &&
				!Array.isArray(record._meta)
					? (record._meta as Record<string, unknown>)
					: undefined;
			if (typeof record.text === "string") {
				return [{ uri: contentUri, text: record.text, mimeType, _meta: meta }];
			}
			if (typeof record.blob === "string") {
				return [{ uri: contentUri, blob: record.blob, mimeType, _meta: meta }];
			}
			return [];
		},
	);
	if (contents.length === 0) resourceNotFound(uri);
	return {
		contents,
		...(json.result._meta ? { _meta: json.result._meta } : {}),
	};
}
