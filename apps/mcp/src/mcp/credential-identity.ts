import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { delegatedMachineScopes } from "@tedix/mcp-shared/auth/scopes";
import {
	WORKSPACE_VIEWER_HEADER,
	WORKSPACE_VIEWER_META_KEY,
} from "@tedix/auth/workspace-viewer-token";
import type { ToolExecutionContext } from "./handler-types";
import { readToolConfigExtension } from "./tool-config-extensions";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";

/**
 * Return the verified human whose personal credential may be resolved.
 *
 * Tedi auth can also carry a `userId`, but for AIH M2M and direct-tedi JWTs
 * that value identifies the machine's Descope client/user record. Treating it
 * as an acting human pins a user-scoped lookup to a machine identity and
 * suppresses the owner's valid connection fallback.
 */
export function credentialActingUserId<TConfig>(
	ctx: ToolExecutionContext<TConfig>,
): string | undefined {
	const caller = ctx.callerIdentity;
	if (!caller?.userId) return undefined;
	if (caller.authType === "oauth" || caller.authType === "user") {
		return caller.userId;
	}
	if (caller.authType === "service" && caller.kernel === true) {
		return caller.userId;
	}
	return undefined;
}

/** Named accounts verify the installed source tool, including calls through an aggregate. */
export function connectionToolIdentity(ctx: ToolExecutionContext<ToolConfig>) {
	const sourceAppId = readToolConfigExtension(ctx.config, "_sourceAppId");
	if (typeof sourceAppId !== "string")
		return { appId: ctx.appId, toolId: ctx.toolId };
	return {
		appId: sourceAppId,
		toolId: ctx.toolId.includes("__")
			? ctx.toolId.slice(ctx.toolId.indexOf("__") + 2)
			: ctx.toolId,
	};
}

export function credentialDelegationHeaders(
	ctx: ToolExecutionContext<ToolConfig>,
): Record<string, string> {
	const headers: Record<string, string> = {
		"X-Tedix-Mcp-Tool-Id": connectionToolIdentity(ctx).toolId,
	};
	const caller = ctx.callerIdentity;
	const nativeRunId = ctx.requestMeta?.["io.tedix/kernelRunId"];
	const requestRunId =
		caller?.requestRunId ??
		(caller?.tediId &&
		typeof nativeRunId === "string" &&
		nativeRunId.length <= 256
			? nativeRunId
			: undefined);
	if (requestRunId && !caller?.skillRunId)
		headers["X-Tedix-Request-Run-Id"] = requestRunId;
	if (caller?.requestRootRunId)
		headers["X-Tedix-Request-Root-Run-Id"] = caller.requestRootRunId;
	if (caller?.requestWorkItemId)
		headers["X-Tedix-Request-Work-Item-Id"] = caller.requestWorkItemId;
	if (caller?.scopes?.length) {
		// Delegate the caller's MCP scopes plus their machine-scope
		// translations (mcp:tedis.read → tedis:read, ...): the apps/api
		// two-plane guards speak the machine vocabulary, and an untranslated
		// delegation forbidden-failed every M2M caller on machine-fenced tools.
		headers["X-Tedix-Tedi-Scopes"] = [
			...new Set([...caller.scopes, ...delegatedMachineScopes(caller.scopes)]),
		].join(" ");
	}
	if (
		caller?.tediId &&
		(caller.authType === "tedi" || caller.authType === "service")
	) {
		headers["X-Tedix-Tedi-Id"] = caller.tediId;
	}
	// A workspace chat's signed sender. The API verifies the signature before it
	// reads that person's own account.
	const workspaceViewer = ctx.requestMeta?.[WORKSPACE_VIEWER_META_KEY];
	if (caller?.tediId && typeof workspaceViewer === "string")
		headers[WORKSPACE_VIEWER_HEADER] = workspaceViewer;
	const actingUserId = credentialActingUserId(ctx);
	if (actingUserId) {
		headers["X-Tedix-End-User-Id"] = actingUserId;
		if (
			(caller?.authType === "oauth" || caller?.authType === "user") &&
			!caller.tediId &&
			!caller.externalAgentPrincipalId &&
			!caller.skillRunId &&
			!requestRunId
		)
			headers["X-Tedix-Caller-Type"] = "mcp-edge-personal-owner";
	}
	if (
		caller?.authType === "external_agent" &&
		caller.externalAgentPrincipalId &&
		caller.externalAgentSessionId &&
		caller.externalAgentClientRecordId
	) {
		headers["X-Tedix-Caller-Type"] = "mcp-edge-external-agent";
		headers["X-Tedix-External-Agent-Principal-Id"] =
			caller.externalAgentPrincipalId;
		headers["X-Tedix-External-Agent-Session-Id"] =
			caller.externalAgentSessionId;
		headers["X-Tedix-External-Agent-Client-Record-Id"] =
			caller.externalAgentClientRecordId;
	}
	applyWorkflowExecutionHeaders(headers, caller, {
		includeTedixProvenance: true,
	});
	return headers;
}
export function selectedConnectionInstanceId(
	ctx: ToolExecutionContext<ToolConfig>,
): string | undefined {
	const id =
		ctx.requestedConnectionInstanceId ??
		ctx.config.auth?.connectionInstanceId ??
		readToolConfigExtension(ctx.config, "_aggregateConnectionInstanceId");
	if (id === undefined) return undefined;
	if (
		typeof id !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
	)
		throw new Error("Invalid account binding");
	return id;
}
