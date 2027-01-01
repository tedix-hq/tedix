import { hasSkillConsentCredential } from "./tenant-policy-credential";
import {
	GMAIL_PRIVATE_READ_ENDPOINT,
	reviewedPersonalResourceReadScopes,
} from "@tedix/api-contract/utils/personal-resource-tool-binding";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { WORKSPACE_VIEWER_META_KEY } from "@tedix/auth/workspace-viewer-token";
import { readConnectionRecovery } from "@tedix/mcp-shared/tool-result";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import { tediToolCeilingDenial } from "../tedi-tool-ceiling";
import {
	connectorAccountSelectionAvailable,
	readRequestedConnectorAccount,
} from "./connector-account";
import { selectedConnectionInstanceId } from "./credential-identity";
import { fetchOrgConnectionToken } from "./credential-token-lookup";
import { readResponseFields } from "./field-selection";
import { executeCodeTransport } from "./handler-code-transport";
import { fetchConnectionToken } from "./handler-connection-credentials";
import { buildStructuredContent, buildTextContent } from "./handler-content";
import { checkSecretEgress } from "./handler-egress";
import { toolConfigInvalid } from "./handler-errors";
import { executeExternalTransport } from "./handler-external-transport";
import { executeInternalTransport } from "./handler-internal-transport";
import { executeMcpTransport } from "./handler-mcp-transport";
import {
	executeCatalogTransport,
	executeProjectionTransport,
} from "./handler-native-transport";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { readToolConfigExtension } from "./tool-config-extensions";
import { recordWorkflowReturnedReferences } from "./workflow-returned-references";

/** Runs shared request checks before dispatching configured and built-in tools. */
export class ToolHandler {
	readonly type = "rpc";

	async execute(
		input: Record<string, unknown>,
		ctx: ToolExecutionContext<ToolConfig>,
	): Promise<RpcToolResult> {
		const result = await this.executeTool(input, ctx);
		if (result.status >= 200 && result.status < 300)
			await recordWorkflowReturnedReferences(result.data, ctx);
		return result;
	}

	private async executeTool(
		input: Record<string, unknown>,
		ctx: ToolExecutionContext<ToolConfig>,
	): Promise<RpcToolResult> {
		readResponseFields(input);
		const requestedConnectionInstanceId = readRequestedConnectorAccount(input);
		const { _fields, _tedixAccount, ...upstreamInput } = input;
		input = upstreamInput;
		const config = ctx.config;
		// Home reads take `view` for the gateway only; the API never sees it.
		const homeReadProjection = readToolConfigExtension(
			config,
			"_homeReadProjection",
		);
		let compactHomeRead =
			readToolConfigExtension(config, "_compactHomeRead") === true;
		if (homeReadProjection !== undefined && "view" in input) {
			const { view, ...apiInput } = input;
			compactHomeRead ||= view === "compact";
			input = apiInput;
		}
		if (requestedConnectionInstanceId) {
			const caller = ctx.callerIdentity;
			// User scope prevents organization fallback. Without a verified private
			// sender the API denies access after checking the proof and ownership.
			const chatRead =
				caller?.tediId &&
				(caller.authType === "tedi" || caller.authType === "service") &&
				typeof ctx.requestMeta?.[WORKSPACE_VIEWER_META_KEY] === "string" &&
				config.transport === "mcp" &&
				config.mcpServerUrl === GMAIL_PRIVATE_READ_ENDPOINT &&
				config.auth?.connectionId === "google-gmail" &&
				(config.auth.credentialScope ?? config.auth.scope) === "user" &&
				reviewedPersonalResourceReadScopes(
					config.auth.connectionId,
					config.mcpToolName,
				);
			const direct =
				caller &&
				!caller.tediId &&
				["oauth", "user", "external_agent"].includes(caller.authType);
			if (
				!connectorAccountSelectionAvailable(config) ||
				!caller ||
				caller.skillRunId ||
				(!direct && !chatRead)
			)
				return {
					status: 403,
					data: {
						error: "This call does not support selecting a connected account",
					},
				};
		}
		ctx.requestedConnectionInstanceId = requestedConnectionInstanceId;
		// Arguments leave Tedix through any external or upstream-MCP transport,
		// not only tools an owner flagged `publicEgress` (a GitHub search carried
		// a token pattern unscanned on 7 Nov 2026). The flag stays for tools
		// whose own transport is internal but forwards to the public internet.
		// A call to one of the organization's own tedis stays inside Tedix, so
		// neither the transport nor a URL slug that looks like a key makes it
		// egress. A tool an owner flagged `publicEgress` is still scanned.
		const secretEgressDenial = await checkSecretEgress(input, ctx);
		ctx.signal?.throwIfAborted();
		if (secretEgressDenial) return secretEgressDenial;
		// Discovery shard rows have no schema or execution contract.
		if (isDiscoveryShardTool(config)) {
			return {
				status: 409,
				data: {
					error:
						"This tool was loaded for discovery only. Call it from a program that names its namespace directly.",
				},
			};
		}
		const expectedConfig = ctx.requestMeta?.["tedix/expectedToolConfig"];
		if (
			expectedConfig !== undefined &&
			expectedConfig !== (await sha256Hex(JSON.stringify(config)))
		) {
			return {
				status: 409,
				data: { error: "Reviewed tool configuration changed" },
			};
		}
		const expectedRaw = ctx.requestMeta?.["tedix/expectedConnection"];
		if (expectedRaw !== undefined) {
			const expected = readConnectionRecovery(expectedRaw);
			const auth = config.auth;
			if (
				!expected ||
				auth?.type !== "connection" ||
				expected.providerId !== auth.connectionId ||
				expected.connectionInstanceId !== selectedConnectionInstanceId(ctx) ||
				expected.scope !== (auth.credentialScope ?? auth.scope ?? "tenant") ||
				JSON.stringify([...expected.scopes].sort()) !==
					JSON.stringify([...(auth.scopes ?? [])].sort())
			) {
				return {
					status: 409,
					data: {
						error:
							"Selected account or scopes changed while awaiting reconnect; start a new reviewed run",
					},
				};
			}
		}
		const endpoint = config.endpoint;
		const transport = config.transport ?? "rpc";
		if (
			ctx.requestMeta?.["tedix/expectedDefaultWorkspaceAccount"] !==
				undefined &&
			(!["mcp", "external"].includes(transport) ||
				config.auth?.type !== "connection" ||
				(config.auth.credentialScope ?? config.auth.scope ?? "tenant") !==
					"tenant" ||
				selectedConnectionInstanceId(ctx))
		)
			return {
				status: 403,
				data: { error: "The reviewed default account route changed" },
			};
		if (
			(ctx.expectedPolicyCredential || ctx.expectedPolicyProbe) &&
			transport !== "mcp" &&
			!(
				transport === "external" &&
				!ctx.expectedPolicyProbe &&
				hasSkillConsentCredential(ctx.expectedPolicyCredential)
			)
		)
			return {
				status: 403,
				data: {
					error:
						"Policy credential verification is unavailable for this transport",
				},
			};
		if (ctx.callerIdentity?.tediId) {
			const denial = tediToolCeilingDenial(
				ctx.callerIdentity.mcpEndpoints,
				transport,
				endpoint,
			);
			if (denial) return { status: 403, data: { error: denial } };
		}

		if (
			(config.auth?.type === "connection" ||
				selectedConnectionInstanceId(ctx)) &&
			!["mcp", "external"].includes(transport)
		) {
			return {
				status: 403,
				data: {
					error: "Connection credentials are unsupported for this transport",
				},
			};
		}

		if (transport === "projection") {
			return executeProjectionTransport(input, ctx, config);
		}
		if (transport === "catalog") {
			return executeCatalogTransport(input, ctx, config);
		}
		if (transport === "mcp") {
			return executeMcpTransport(input, ctx, config, { fetchConnectionToken });
		}
		if (transport === "code") {
			return executeCodeTransport(input, ctx, config);
		}

		if (
			endpoint === undefined ||
			endpoint === null ||
			(endpoint === "" && transport !== "external")
		) {
			return toolConfigInvalid("No endpoint configured");
		}

		// Reject traversal in endpoints used to construct HTTP routes.
		if (endpoint.includes("..")) {
			return { data: { error: "Invalid endpoint path" }, status: 400 };
		}

		if (transport === "external") {
			return executeExternalTransport(input, ctx, config, endpoint, {
				fetchConnectionToken,
				fetchOrgConnectionToken,
			});
		}

		return executeInternalTransport(input, ctx, config, endpoint, transport, {
			projection: homeReadProjection,
			compact: compactHomeRead,
		});
	}

	buildStructuredContent(
		result: RpcToolResult,
		ctx: ToolExecutionContext<ToolConfig>,
	): Record<string, unknown> {
		return buildStructuredContent(result, ctx);
	}

	buildTextContent(
		result: RpcToolResult,
		ctx: ToolExecutionContext<ToolConfig>,
	): string {
		return buildTextContent(
			result,
			ctx,
			this.buildStructuredContent.bind(this),
		);
	}
}

export function createToolHandler(): ToolHandler {
	return new ToolHandler();
}
