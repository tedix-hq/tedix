import { sha256Hex } from "@tedix/worker-kit/crypto";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import {
	READ_OBSERVATION_META_KEY,
	parseDocsFileObservationReceipt,
	type DocsFileObservationReceipt,
} from "@tedix/mcp-shared/read-observation-receipt";
import { readToolConfigExtension } from "./tool-config-extensions";
import { getByPath, redactByPath } from "./handlers/path-utils";
import type { ToolExecutionContext, RpcToolResult } from "./handler";
import type { McpTransportConnection } from "./mcp-transport-connect";
import type { UpstreamCallToolResult } from "./mcp-transport-call";
import { namespaceAggregateTediTaskLinkage } from "./mcp-transport-tedi-tasks";

async function verifiedDocsReadObservation(input: {
	serviceBinding: unknown;
	docsBinding: unknown;
	toolName: string;
	requestedSiteId: unknown;
	expectedOrganizationSlug: string | undefined;
	result: Record<string, unknown> | undefined;
	data: unknown;
}): Promise<DocsFileObservationReceipt | undefined> {
	if (
		!input.serviceBinding ||
		input.serviceBinding !== input.docsBinding ||
		input.toolName !== "get_docs_file"
	)
		return;
	const receipt = parseDocsFileObservationReceipt(
		input.result?._meta &&
			(input.result._meta as Record<string, unknown>)[
				READ_OBSERVATION_META_KEY
			],
	);
	const data = isRecord(input.data) ? input.data : null;
	if (!receipt || !data || typeof data.content !== "string") return;
	const bytes = new TextEncoder().encode(data.content);
	const digest = [
		...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
	]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	if (
		receipt.resource.siteId !== input.requestedSiteId ||
		!input.expectedOrganizationSlug ||
		receipt.resource.organizationSlug !== input.expectedOrganizationSlug ||
		receipt.resource.path !== data.path ||
		receipt.evidence.observedGitRevision !== data.revision ||
		receipt.evidence.contentSha256 !== digest ||
		receipt.evidence.byteLength !== bytes.byteLength ||
		data.contentSha256 !== digest ||
		data.byteLength !== bytes.byteLength
	)
		return;
	return receipt;
}

/**
 * Shapes a successful upstream CallToolResult: content normalization,
 * response path and redaction, evaluation read boundary checks, tedi task
 * linkage, and verified Docs read observations.
 */
export async function shapeMcpTransportResult(
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	connection: McpTransportConnection,
	rpcResult: { result: UpstreamCallToolResult },
): Promise<RpcToolResult> {
	const {
		mcpServerUrl,
		mcpToolName,
		serviceBinding,
		params,
		usesInternalTediServiceBinding,
		forwardLabel,
		credentialReceipt,
	} = connection;
	// Transform MCP content array to our result format
	const content = Array.isArray(rpcResult.result?.content)
		? rpcResult.result.content
		: [];
	const textParts = content.filter((c) => c.type === "text").map((c) => c.text);
	const textContent = textParts.join("\n");

	if (rpcResult.result?.isError) {
		return {
			data: { error: textContent || "Remote MCP tool returned an error" },
			...(credentialReceipt ? { credentialReceipt } : {}),
			// Site Builder strips this attestation from tenant tool responses.
			...(serviceBinding === ctx.env.CMS &&
			ctx.env.CMS &&
			isRecord(rpcResult.result._meta) &&
			rpcResult.result._meta.credentialFailureBeforeDispatch === true
				? { cmsCredentialFailureBeforeDispatch: true as const }
				: {}),
			status: 500,
		};
	}

	// Normalize the upstream CallToolResult through the shared host/client
	// boundary. Preserve the proxy's explanatory-text envelope for plain
	// prose while allowing canonical JSON spread across text blocks.
	const resultRecord = rpcResult.result as Record<string, unknown> | undefined;
	const hasStructuredContent = resultRecord?.structuredContent !== undefined;
	const normalizedResult = unwrapCallToolResult(rpcResult.result, mcpToolName);

	let data: unknown;
	if (
		hasStructuredContent ||
		(textParts.length > 0 &&
			content.every((part) => part.type === "text") &&
			typeof normalizedResult !== "string")
	) {
		data = normalizedResult;
	} else {
		data = { content, text: textContent };
	}

	// Extract via responsePath if configured
	if (config.responsePath && data != null && typeof data === "object") {
		data = getByPath(data, config.responsePath) ?? data;
	}

	// Optional response-side redaction. config.responseRedact is a list of
	// dotted/bracketed paths into the response object whose string values
	// are replaced with "<redacted>". Supports `[*]` wildcard for arrays.
	// Used to scrub credential leaks from upstream MCP responses (e.g.
	// firecrawl_browser_list returning tokenized session URLs even for
	// destroyed sessions).
	const redactPaths = readToolConfigExtension(config, "responseRedact");
	if (Array.isArray(redactPaths) && data != null && typeof data === "object") {
		for (const path of redactPaths) {
			if (typeof path === "string") {
				redactByPath(data as Record<string, unknown>, path);
			}
		}
	}

	if (
		usesInternalTediServiceBinding &&
		mcpToolName === "artifact_read_file" &&
		params.evaluationInstructions === true
	) {
		const expectedTediId = readToolConfigExtension(config, "_aggregateTediId");
		const boundary =
			isRecord(data) && isRecord(data.evaluationReadBoundary)
				? data.evaluationReadBoundary
				: null;
		const boundaryText = (value: unknown) =>
			typeof value === "string" && value.length <= 128 ? value : null;
		const boundaryFlag = (value: unknown) =>
			typeof value === "boolean" ? value : null;
		const evaluationTransportReceipt = {
			version: 1,
			gatewaySource: String(ctx.env.GIT_SHA || "unknown"),
			environment: String(ctx.env.ENVIRONMENT || "unknown"),
			toolId: ctx.toolId,
			toolInputSchemaSha256: await sha256Hex(
				JSON.stringify(ctx.toolInputSchema ?? null),
			),
			configuredTarget: {
				origin: new URL(mcpServerUrl).origin,
				path: new URL(mcpServerUrl).pathname,
			},
			transport: "TEDI_SERVICE",
			evaluationInstructions: true,
			runtime: boundary
				? {
						version: boundary.version === 1 ? 1 : null,
						runtimeSource: boundaryText(boundary.runtimeSource),
						environment: boundaryText(boundary.environment),
						tediId: boundaryText(boundary.tediId),
						slug: boundaryText(boundary.slug),
						evaluationInstructionsPresent: boundaryFlag(
							boundary.evaluationInstructionsPresent,
						),
						evaluationInstructions: boundaryFlag(
							boundary.evaluationInstructions,
						),
					}
				: null,
		};
		if (
			!isRecord(data) ||
			data.source !== "effective_evaluation_instructions" ||
			boundary?.evaluationInstructionsPresent !== true ||
			boundary?.evaluationInstructions !== true ||
			(typeof expectedTediId === "string" &&
				boundary?.tediId !== expectedTediId)
		)
			return {
				status: 502,
				data: {
					ok: false,
					// Code Mode and the workflow bridge retain error text, not arbitrary
					// structured failure fields. Only this allowlisted receipt goes there.
					error: JSON.stringify({
						code: "EVALUATION_READ_BOUNDARY_UNCONFIRMED",
						message: "Evaluation instruction read boundary was not confirmed",
						evaluationTransportReceipt,
					}),
					evaluationTransportReceipt,
				},
			};
		data = { ...data, evaluationTransportReceipt };
	}

	// Aggregate tedi tools (e.g. `cto.run_tedi_turn`) emit a tedi-run task
	// linkage (`task: { id: runId, pollWith: "tasks/get" }`). A bare tedi-run
	// id is indistinguishable from a kernel run at the aggregate, so namespace
	// it with the owning tedi (`tedi:<tediId>:<runId>`) — the aggregate's
	// tasks/get then routes it to the per-tedi run projection.
	data = namespaceAggregateTediTaskLinkage(data, config);

	const meta = (rpcResult.result as Record<string, unknown> | undefined)
		?._meta as Record<string, unknown> | undefined;
	const usage = meta?.usage as { totalTokens?: number } | undefined;
	const readObservation = await verifiedDocsReadObservation({
		serviceBinding,
		docsBinding: ctx.env.DOCS,
		toolName: mcpToolName,
		requestedSiteId: params.siteId,
		// Match Docs auth routing: header first, then the server-configured
		// URL tenant. The enclosing app may be an aggregate; the exact docs
		// binding (not an app alias) attests the provider identity.
		expectedOrganizationSlug:
			forwardLabel ??
			new URL(mcpServerUrl).searchParams.get("org") ??
			undefined,
		result: resultRecord,
		data,
	});
	return {
		data,
		status: 200,
		tokensUsed: usage?.totalTokens,
		...(credentialReceipt ? { credentialReceipt } : {}),
		...(readObservation ? { readObservation } : {}),
		...(serviceBinding &&
		serviceBinding === ctx.env.CMS &&
		mcpToolName === "read_theme_artifact_file" &&
		hasStructuredContent &&
		!config.responsePath
			? { cmsThemeSource: true as const }
			: {}),
	};
}
