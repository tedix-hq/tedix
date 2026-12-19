import { gateDecisionMetadata } from "./gate-decision";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	checkAnnotationAssertion,
	type ExpectedAnnotations,
} from "@tedix/api-contract/utils/skill-tool-policy";
import { emitMcpAuditEvent, type McpEvent } from "./utils/analytics";
import type { ApprovalContext, ApprovalTool } from "./governance";

/**
 * `_meta` key carried on `tools/call` so a skill workflow runner can declare
 * the tool-annotation assertion from its CapabilityManifest. The gateway
 * fails closed with ANNOTATION_VIOLATION if the invoked tool's annotations
 * contradict the assertion.
 */
export const EXPECTED_ANNOTATIONS_META_KEY =
	"com.tedix/expectedAnnotations" as const;

function annotationViolation(toolId: string, reason: string): CallToolResult {
	return {
		content: [
			{
				type: "text",
				text: `ANNOTATION_VIOLATION: ${toolId} — ${reason}`,
			},
		],
		isError: true,
	};
}

/**
 * Parse `expectedAnnotations` carried on a `tools/call` `_meta` envelope.
 * Returns null when the key is absent and "malformed" for an invalid assertion.
 */
export function readExpectedAnnotationsFromMeta(
	meta: Record<string, unknown> | undefined,
): ExpectedAnnotations | "malformed" | null {
	if (!meta || !Object.hasOwn(meta, EXPECTED_ANNOTATIONS_META_KEY)) return null;
	const raw = meta[EXPECTED_ANNOTATIONS_META_KEY];
	if (!raw || typeof raw !== "object") return "malformed";
	const prototype = Object.getPrototypeOf(raw);
	if (prototype !== Object.prototype && prototype !== null) return "malformed";

	const assertion = raw as Record<string, unknown>;
	for (const key of Reflect.ownKeys(raw)) {
		if (
			(key !== "destructive" && key !== "readOnly") ||
			typeof assertion[key] !== "boolean"
		) {
			return "malformed";
		}
	}
	return assertion;
}

/**
 * Check the workflow-declared annotation assertion against the tool's actual
 * annotations. Returns a CallToolResult with isError=true on violation, or
 * null when the call is allowed to proceed.
 */
export function enforceExpectedAnnotations(
	agent: ApprovalContext,
	tool: ApprovalTool,
	annotations: ToolAnnotations | null | undefined,
	extra: { _meta?: Record<string, unknown> } | undefined,
): CallToolResult | null {
	const expected = readExpectedAnnotationsFromMeta(extra?._meta);
	if (expected === null) return null;
	const reason =
		expected === "malformed"
			? "malformed expectedAnnotations"
			: checkAnnotationAssertion(expected, annotations ?? null);
	if (!reason) return null;

	// Audit: record the fail-closed denial under the existing governance bus.
	if (agent.env && agent.ctx && agent.appId) {
		const event: McpEvent = {
			timestamp: new Date().toISOString(),
			eventType: "tool_call",
			appId: agent.appId,
			appSlug: agent.appSlug,
			organizationId: agent.app?.organizationId,
			toolName: tool.toolId,
			userId: agent.callerIdentity?.userId,
			clientId: agent.callerIdentity?.clientId,
			authType: agent.callerIdentity?.authType,
			traceId: agent.traceId,
			success: false,
			errorCode: "ANNOTATION_VIOLATION",
			metadata: {
				...gateDecisionMetadata(
					"annotation_assertion",
					"deny",
					"annotation_violation",
				),
				governance: "annotation_violation",
				reason,
				...(expected === "malformed"
					? {}
					: { expected: JSON.stringify(expected) }),
				actual: JSON.stringify({
					destructiveHint: annotations?.destructiveHint ?? false,
					readOnlyHint: annotations?.readOnlyHint ?? false,
				}),
			},
		};
		emitMcpAuditEvent(agent.env, event, agent.ctx.waitUntil.bind(agent.ctx));
	}
	console.warn(`[governance] ANNOTATION_VIOLATION ${tool.toolId}: ${reason}`);
	return annotationViolation(tool.toolId, reason);
}
