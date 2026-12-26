import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { joinToolAddress } from "@tedix/mcp-shared/tool-address";
import { isPlainRecord } from "./handler-log-redaction";
import {
	ExternalRequestInputError,
	expandExternalBodyTemplate,
	setHeaderIfMissing,
	buildMultipartBody,
	buildUrlEncodedBody,
	fileParamsFromConfig,
	stringParamsFromConfig,
	applyMcpCustomHeaders,
	consumeNamedParams,
	textExternalRequestBody,
} from "./handler-external-request";
import { connectionCredentialReceipt } from "./credential-errors";
import type { ExternalTransportTarget } from "./external-transport-target";
import { buildQueryString } from "./utils/query-params";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";
import type { ConnectionCredentialReceipt } from "./types";

interface ExternalTransportRequestParams {
	explicitQueryParams: Record<string, unknown>;
	credentialReceipt: ConnectionCredentialReceipt | undefined;
}

export function prepareExternalTransportRequest(
	{
		params,
		headers,
		delegation,
		delegatedTransportToken,
		forwardedCredential,
	}: ExternalTransportTarget,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): ExternalTransportRequestParams | RpcToolResult {
	if (config.staticHeaders) {
		const consumedParams = new Set<string>();
		for (const [name, value] of Object.entries(config.staticHeaders)) {
			const resolved = value.replace(/\{(\w+)\}/g, (_, key: string) => {
				const input = Object.hasOwn(params, key) ? params[key] : undefined;
				if (input === undefined || input === null || input === "") {
					throw new ExternalRequestInputError(
						`Missing static header input: ${key}`,
					);
				}
				consumedParams.add(key);
				return String(input);
			});
			if (resolved) headers[name] = resolved;
		}
		for (const key of consumedParams) delete params[key];
	}

	const headerParams = consumeNamedParams(
		params,
		stringParamsFromConfig(config, "headerParams"),
	);
	for (const [name, value] of Object.entries(headerParams)) {
		headers[name] = String(value);
	}
	// Tedix-private x-mcp-header: config-declared custom headers (external).
	applyMcpCustomHeaders(headers, config, params);
	// A provider header is exclusively derived from verified private metadata.
	for (const name of Object.keys(headers)) {
		if (name.toLowerCase() === "x-tedix-host-delegation") delete headers[name];
	}
	if (delegation) {
		headers["X-Tedix-Host-Delegation"] = delegation.token;
		headers[delegation.authHeader] = delegation.authTemplate.replace(
			"{token}",
			delegatedTransportToken!,
		);
	}
	applyWorkflowExecutionHeaders(headers, ctx.callerIdentity, {
		includeTedixProvenance: false,
		operationKey: ctx.operationIdempotencyKey,
	});
	const credentialReceipt = connectionCredentialReceipt(
		forwardedCredential,
		headers,
	);
	if (
		ctx.requestedConnectionInstanceId &&
		credentialReceipt?.connectionInstanceId !==
			ctx.requestedConnectionInstanceId
	)
		return {
			status: 403,
			data: {
				error:
					"Could not verify the selected account. No provider request was sent.",
			},
		};
	const explicitQueryParams = consumeNamedParams(
		params,
		stringParamsFromConfig(config, "queryParams"),
	);

	return { explicitQueryParams, credentialReceipt };
}

export async function buildExternalTransportRequest(
	{ endpoint, params, headers }: ExternalTransportTarget,
	{ explicitQueryParams }: ExternalTransportRequestParams,
	config: ToolConfig,
	method: string,
	signal: AbortSignal,
): Promise<{ url: string; fetchInit: RequestInit }> {
	const address = joinToolAddress(config.baseUrl ?? "", endpoint);
	let url: string;
	let fetchInit: RequestInit;

	if (method === "GET") {
		const queryString = buildQueryString(
			{
				...explicitQueryParams,
				...params,
			},
			config.queryArrayFormats,
		);
		url = `${address}${queryString ? `?${queryString}` : ""}`;
		fetchInit = { method, headers, signal };
	} else {
		const requestBodyParam =
			typeof config.requestBodyParam === "string"
				? config.requestBodyParam
				: null;
		if (config.requestBodyTemplate !== undefined) {
			if (!requestBodyParam) {
				throw new ExternalRequestInputError(
					"requestBodyTemplate requires requestBodyParam",
				);
			}
			if (params[requestBodyParam] !== undefined) {
				throw new ExternalRequestInputError(
					`Input must not override fixed request body: ${requestBodyParam}`,
				);
			}
			params[requestBodyParam] = expandExternalBodyTemplate(
				config.requestBodyTemplate,
				params,
			);
			for (const name of config.requestBodyTemplateParams ?? []) {
				delete params[name];
			}
		}
		const bodyParams =
			requestBodyParam && Object.hasOwn(params, requestBodyParam)
				? params[requestBodyParam]
				: params;
		if (requestBodyParam) {
			delete params[requestBodyParam];
		}
		const queryString = buildQueryString(
			{
				...explicitQueryParams,
				...(requestBodyParam ? params : {}),
			},
			config.queryArrayFormats,
		);
		url = `${address}${queryString ? `?${queryString}` : ""}`;
		const requestContentType = config.requestContentType ?? "application/json";
		let body: BodyInit;
		if (requestContentType === "multipart/form-data") {
			body = await buildMultipartBody(
				isPlainRecord(bodyParams) ? bodyParams : params,
				fileParamsFromConfig(config),
			);
		} else if (requestContentType === "application/x-www-form-urlencoded") {
			body = buildUrlEncodedBody(
				isPlainRecord(bodyParams) ? bodyParams : params,
			);
			setHeaderIfMissing(
				headers,
				"Content-Type",
				"application/x-www-form-urlencoded",
			);
		} else if (
			requestContentType === "text/markdown" ||
			requestContentType === "text/plain"
		) {
			body = textExternalRequestBody(bodyParams);
			setHeaderIfMissing(headers, "Content-Type", requestContentType);
		} else {
			body = JSON.stringify(bodyParams);
			setHeaderIfMissing(headers, "Content-Type", requestContentType);
		}
		fetchInit = {
			method,
			headers,
			body,
			signal,
		};
	}

	return { url, fetchInit };
}
