import {
	isTediMcpToolReadOnly,
	requiredTediMcpToolScope,
} from "@tedix/mcp-shared/auth/scopes";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import type { createMcpServer } from "@tedix/mcp-shared/server";
import { logTediMcpFailure } from "./mcp-failure-log";
import { canCallTediMcpTool, type TediMcpCaller } from "./mcp-authorization";
import type { AgentMcpTools } from "./mcp-mount";

export function requestTraceId(request: Request): string | undefined {
	const explicit = request.headers.get("X-Trace-Id")?.trim();
	if (explicit) return explicit;
	const traceparent = request.headers.get("traceparent")?.trim();
	if (!traceparent) return undefined;
	const match = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(
		traceparent,
	);
	if (!match) return undefined;
	const hex = match[1]!.toLowerCase();
	if (hex === "0".repeat(32)) return undefined;
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function enforceToolAuthorization(
	server: ReturnType<typeof createMcpServer>,
	caller: TediMcpCaller,
	traceId?: string,
	recordAuditEvent?: AgentMcpTools["recordMcpAuditEvent"],
): void {
	const target = server as unknown as {
		registerTool: (...args: unknown[]) => unknown;
	};
	const registerTool = target.registerTool.bind(server);
	target.registerTool = (...args: unknown[]) => {
		const [name, options, handler] = args;
		if (
			typeof name !== "string" ||
			!options ||
			typeof options !== "object" ||
			typeof handler !== "function"
		) {
			return registerTool(...args);
		}
		const readOnly =
			(options as { annotations?: { readOnlyHint?: boolean } }).annotations
				?.readOnlyHint === true;
		const scopeToolName =
			name === "code" && caller.delegatedToolName
				? caller.delegatedToolName
				: name;
		const requiredScope = requiredTediMcpToolScope(scopeToolName, readOnly);
		if (!canCallTediMcpTool(caller, scopeToolName, readOnly)) return undefined;
		const authorizedHandler = async (...handlerArgs: unknown[]) => {
			const startedAt = Date.now();
			let outcome = "error";
			let resultDigest: string | null = null;
			try {
				const result = await (handler as (...values: unknown[]) => unknown)(
					...handlerArgs,
				);
				try {
					const bytes = new TextEncoder().encode(
						(JSON.stringify(result) ?? "null").slice(0, 65_536),
					);
					const digest = await crypto.subtle.digest("SHA-256", bytes);
					resultDigest = Array.from(new Uint8Array(digest), (byte) =>
						byte.toString(16).padStart(2, "0"),
					).join("");
				} catch {
					resultDigest = null;
				}
				outcome = "success";
				return result;
			} finally {
				const durationMs = Date.now() - startedAt;
				console.info(
					JSON.stringify({
						event: "tedi.mcp.tool.completed",
						tool: name,
						principalId: caller.principalId,
						principalType: caller.principalType,
						authMethod: caller.method,
						requiredScope,
						decision: "allowed",
						outcome,
						resultDigest,
						durationMs,
						traceId: traceId ?? null,
					}),
				);
				if (recordAuditEvent) {
					try {
						await recordAuditEvent({
							action: "mcp.tool.execute",
							actorId: caller.principalId,
							actorType: caller.principalType,
							resourceId: name,
							metadata: {
								authMethod: caller.method,
								decision: "allowed",
								durationMs,
								outcome,
								requiredScope,
								resultDigest,
								traceId: traceId ?? null,
							},
						});
					} catch (error) {
						logTediMcpFailure("tedi.mcp.audit_execute_failed", error);
					}
				}
			}
		};
		return registerTool(name, options, authorizedHandler);
	};
}

export async function rejectUnauthorizedToolCall(
	request: Request,
	caller: TediMcpCaller,
	recordAuditEvent?: AgentMcpTools["recordMcpAuditEvent"],
): Promise<Response | null> {
	const declaredMethod = request.headers.get("Mcp-Method")?.trim();
	if (declaredMethod && declaredMethod !== "tools/call") return null;
	let payload: unknown;
	try {
		payload = await request.clone().json();
	} catch {
		return null;
	}
	if (!payload || typeof payload !== "object") return null;
	const rpc = payload as {
		id?: unknown;
		method?: unknown;
		params?: { name?: unknown };
	};
	if (rpc.method !== "tools/call" || typeof rpc.params?.name !== "string") {
		return null;
	}
	const toolName = rpc.params.name;
	const scopeToolName =
		toolName === "code" && caller.delegatedToolName
			? caller.delegatedToolName
			: toolName;
	const readOnly = isTediMcpToolReadOnly(scopeToolName);
	const requiredScope = requiredTediMcpToolScope(scopeToolName, readOnly);
	if (canCallTediMcpTool(caller, scopeToolName, readOnly)) return null;
	const hostname = new URL(request.url).hostname;
	console.warn(
		JSON.stringify({
			event: "tedi.mcp.tool.denied",
			tool: toolName,
			principalId: caller.principalId,
			principalType: caller.principalType,
			authMethod: caller.method,
			requiredScope,
			decision: "denied",
			traceId: requestTraceId(request) ?? null,
		}),
	);
	if (recordAuditEvent) {
		try {
			await recordAuditEvent({
				action: "mcp.tool.denied",
				actorId: caller.principalId,
				actorType: caller.principalType,
				resourceId: toolName,
				metadata: {
					authMethod: caller.method,
					decision: "denied",
					requiredScope,
					traceId: requestTraceId(request) ?? null,
				},
			});
		} catch (error) {
			logTediMcpFailure("tedi.mcp.audit_denial_failed", error);
		}
	}
	return Response.json(
		{
			jsonrpc: "2.0",
			id: rpc.id ?? null,
			error: {
				code: -32003,
				message: "Insufficient scope",
				data: { error: "insufficient_scope", required_scope: requiredScope },
			},
		},
		{
			status: 403,
			headers: {
				"WWW-Authenticate": buildWwwAuthenticate(
					hostname,
					"insufficient_scope",
					`Required scope: ${requiredScope}`,
					requiredScope,
				),
			},
		},
	);
}
