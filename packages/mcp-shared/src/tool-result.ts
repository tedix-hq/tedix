/**
 * Shared MCP result decoding for the gateway, skills and Code Mode.
 * Only Code Mode callers strip the execution envelope after decoding.
 */

import type { PrivateDraftPreview } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { readInputRequiredResult } from "./protocol";

/** Gateway-attested CMS destination, independent of provider result fields. */
export const CMS_DRAFT_PREVIEW_SITE_META_KEY = "tedix/cmsDraftPreviewSite";

/** Request metadata from a tedi in a private chat: keep the draft link out of the result. */
export const CMS_DRAFT_PREVIEW_REQUEST_META_KEY =
	"tedix/cmsDraftPreviewRequest";

/** Set by the gateway only: the draft link it kept out of the result. */
export const CMS_DRAFT_PREVIEW_META_KEY = "tedix/cmsDraftPreview";

export function readCmsDraftPreview(
	value: unknown,
): PrivateDraftPreview | null {
	if (!value || typeof value !== "object") return null;
	const { site, url, expiresAt } = value as Record<string, unknown>;
	if (
		typeof site !== "string" ||
		!site ||
		typeof url !== "string" ||
		url.length > 2_000 ||
		!/^\/(?!\/)[^\s#]*[?&]_preview=/.test(url) ||
		typeof expiresAt !== "number" ||
		!Number.isSafeInteger(expiresAt)
	)
		return null;
	return { site, url, expiresAt };
}

export const CONNECTION_RECOVERY_META_KEY = "tedix/connectionRecovery";

/**
 * Set by the gateway only when no credential was on file for the call, so the
 * provider was never called. Provider output cannot set it.
 */
export const CREDENTIAL_MISSING_META_KEY = "tedix/credentialMissing";

/** Set by the gateway only: which accounts a Code Mode execution used. */
export const CODE_MODE_RECEIPT_META_KEY = "com.tedix/receipt";

/** Providers whose personal account a Code Mode execution used, from the gateway's receipt. */
export function personalAccountProviders(
	meta: Record<string, unknown> | undefined,
): string[] {
	const receipt = meta?.[CODE_MODE_RECEIPT_META_KEY] as
		| { credentials?: unknown }
		| undefined;
	if (!Array.isArray(receipt?.credentials)) return [];
	const providers = receipt.credentials.flatMap((entry) => {
		const credential = (
			entry as {
				credential?: { scope?: unknown; providerId?: unknown };
			} | null
		)?.credential;
		return credential?.scope === "personal" &&
			typeof credential.providerId === "string"
			? [credential.providerId]
			: [];
	});
	return [...new Set(providers)];
}

/**
 * Request metadata from the workflow bridge. "park" says this run can wait for
 * a person to decide the call; "resume" says it already waited for this one.
 */
export const SKILL_CALL_APPROVAL_META_KEY = "com.tedix/skillCallApproval";

/** Set by the gateway only, when it parked a skill run's call for a decision. */
export const SKILL_CALL_APPROVAL_PENDING_META_KEY =
	"com.tedix/skillCallApprovalPending";

/** The open approval request a parked skill call waits for. */
export interface PendingSkillCallApproval {
	approvalRequestId: string;
	url: string;
}

export function readPendingSkillCallApproval(
	value: unknown,
): PendingSkillCallApproval | null {
	if (!value || typeof value !== "object") return null;
	const { approvalRequestId, url } = value as Record<string, unknown>;
	if (
		typeof approvalRequestId !== "string" ||
		!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(approvalRequestId) ||
		typeof url !== "string"
	)
		return null;
	return { approvalRequestId, url };
}

export class McpSkillCallApprovalPendingError extends Error {
	readonly code = "MCP_APPROVAL_PENDING";
	constructor(readonly approval: PendingSkillCallApproval) {
		super("MCP_APPROVAL_PENDING: this call waits for a person to approve it");
		this.name = "McpSkillCallApprovalPendingError";
	}
}

/** A canonical credential miss before any provider operation was attempted. */
export interface ConnectionRecovery {
	providerId: string;
	connectionInstanceId: string;
	scope: "tenant" | "user";
	scopes: string[];
}

export function readConnectionRecovery(
	value: unknown,
): ConnectionRecovery | null {
	if (!value || typeof value !== "object") return null;
	const row = value as Record<string, unknown>;
	if (
		typeof row.providerId !== "string" ||
		!row.providerId ||
		row.providerId.length > 200 ||
		typeof row.connectionInstanceId !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			row.connectionInstanceId,
		) ||
		(row.scope !== "tenant" && row.scope !== "user") ||
		!Array.isArray(row.scopes) ||
		row.scopes.length > 50 ||
		!row.scopes.every(
			(scope) =>
				typeof scope === "string" && scope.length > 0 && scope.length <= 300,
		)
	)
		return null;
	return {
		providerId: row.providerId,
		connectionInstanceId: row.connectionInstanceId,
		scope: row.scope,
		scopes: [...row.scopes] as string[],
	};
}

export class McpConnectionRequiredError extends Error {
	readonly code = "MCP_CONNECTION_REQUIRED";
	constructor(readonly recovery: ConnectionRecovery) {
		super(
			"MCP_CONNECTION_REQUIRED: reconnect the selected account before this operation can execute",
		);
		this.name = "McpConnectionRequiredError";
	}
}

/**
 * A `resultType: "input_required"` tools/call outcome (SEP-2322 MRTR): the
 * gateway halted the call for an approval and did NOT execute it. Surfaces
 * with no approval round-trip channel must treat this as a hard rejection —
 * otherwise the approval prose is returned as the resolved tool value and the
 * caller believes the blocked destructive call succeeded.
 */
export class McpInputRequiredError extends Error {
	readonly code = "MCP_INPUT_REQUIRED";
	constructor(toolName: string) {
		super(
			`MCP_INPUT_REQUIRED: ${toolName} requires an approval (resultType "input_required") and was NOT executed. This surface cannot resolve the approval round-trip; run this action through a surface that can approve it.`,
		);
	}
}

export class McpToolError extends Error {
	readonly code: string | undefined;
	readonly details: unknown;
	constructor(message: string, metadata: unknown) {
		super(`MCP tool error: ${message}`);
		this.name = "McpToolError";
		const meta =
			metadata && typeof metadata === "object"
				? (metadata as Record<string, unknown>)
				: undefined;
		this.code = typeof meta?.code === "string" ? meta.code : undefined;
		this.details = meta?.details;
	}
}

/**
 * Set by the gateway on a call its own checks refused: the tool was never
 * dispatched, so a refused write changed nothing. A failed result without it
 * may still have reached the provider.
 */
export const NOT_DISPATCHED_META_KEY = "tedix/notDispatched";

/**
 * Tool errors the gateway answers before the tool is dispatched, because a
 * check it needs could not run right now. Nothing executed, so a client may
 * send the same call again after `retryAfterSeconds`.
 */
export const PRE_DISPATCH_UNAVAILABLE_TOOL_ERRORS = new Set([
	"autonomous_policy_unavailable",
	"attempt_authorization_unavailable",
]);

const MAX_PRE_DISPATCH_RETRY_AFTER_SECONDS = 120;

/** A typed pre-dispatch tool error result for {@link McpToolError}. */
export function preDispatchUnavailableToolResult(
	code: string,
	text: string,
	retryAfterSeconds: number,
): {
	content: Array<{ type: "text"; text: string }>;
	isError: true;
	_meta: Record<string, unknown>;
} {
	return {
		content: [{ type: "text", text }],
		isError: true,
		_meta: { code, details: { executed: false, retryAfterSeconds } },
	};
}

/**
 * How long to wait before resending a call refused with a pre-dispatch
 * unavailable tool error, or null when the error is anything else. Only an
 * error that says nothing executed qualifies.
 */
export function preDispatchRetryAfterMs(error: unknown): number | null {
	if (!(error instanceof McpToolError)) return null;
	if (!error.code || !PRE_DISPATCH_UNAVAILABLE_TOOL_ERRORS.has(error.code))
		return null;
	const details =
		error.details && typeof error.details === "object"
			? (error.details as Record<string, unknown>)
			: null;
	const seconds = details?.retryAfterSeconds;
	if (
		details?.executed !== false ||
		typeof seconds !== "number" ||
		!Number.isFinite(seconds) ||
		seconds < 0 ||
		seconds > MAX_PRE_DISPATCH_RETRY_AFTER_SECONDS
	)
		return null;
	return Math.round(seconds * 1_000);
}

function joinedTextContent(
	content: Array<{ type?: unknown; text?: unknown }>,
): string | null {
	const parts = content.filter(
		(c) =>
			c &&
			typeof c === "object" &&
			c.type === "text" &&
			typeof c.text === "string",
	);
	if (parts.length === 0) return null;
	return parts.map((c) => c.text as string).join("\n");
}

/**
 * Check for halted or failed calls before accepting any payload, including
 * the Code Mode toolResult wrapper. Every JSON value, including null, is
 * valid structured content. Only fall back to text or media when absent.
 */
export function unwrapCallToolResult(
	result: unknown,
	toolName: string,
): unknown {
	if (!result || typeof result !== "object") return result;
	const record = result as Record<string, unknown>;
	if (readInputRequiredResult(record)) {
		throw new McpInputRequiredError(toolName);
	}
	const content = Array.isArray(record.content)
		? (record.content as Array<{ type?: unknown; text?: unknown }>)
		: null;
	if (record.isError === true) {
		const metadata =
			record._meta && typeof record._meta === "object"
				? (record._meta as Record<string, unknown>)
				: null;
		const recovery = readConnectionRecovery(
			metadata?.[CONNECTION_RECOVERY_META_KEY],
		);
		if (recovery) throw new McpConnectionRequiredError(recovery);
		const approval = readPendingSkillCallApproval(
			metadata?.[SKILL_CALL_APPROVAL_PENDING_META_KEY],
		);
		if (approval) throw new McpSkillCallApprovalPendingError(approval);
		const message = content ? joinedTextContent(content) : null;
		throw new McpToolError(message ?? "Tool call failed", record._meta);
	}
	if (record.structuredContent !== undefined) return record.structuredContent;
	if ("toolResult" in record) return record.toolResult;
	if (content && content.length > 0) {
		const text = joinedTextContent(content);
		if (text !== null && content.every((c) => c?.type === "text")) {
			try {
				return JSON.parse(text);
			} catch {
				return text;
			}
		}
		return content;
	}
	return result;
}

/**
 * Raw JSON-RPC `tools/call` response body → plain value. Fail-soft on
 * unparseable bodies (returns the raw text) but ALWAYS propagates protocol
 * errors, input_required, and tool errors.
 */
export function unwrapJsonRpcToolResult(
	text: string,
	toolName: string,
): unknown {
	let parsed: {
		result?: unknown;
		error?: { code?: number; message?: string };
	} | null;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text;
	}
	if (parsed?.error) {
		throw new Error(
			`MCP tool error ${parsed.error.code ?? "unknown"}: ${
				parsed.error.message ?? "unknown"
			}`,
		);
	}
	return unwrapCallToolResult(
		parsed?.result !== undefined ? parsed.result : parsed,
		toolName,
	);
}

/**
 * The aggregate `code` tool returns `{ executionId, result }`. Unwrap to the
 * inner `result` so a Code Mode call looks identical to a native tool call.
 * Apply ONLY on Code Mode call paths — a native tool result may legitimately
 * carry these keys.
 */
export function stripCodeModeExecutionEnvelope(value: unknown): unknown {
	if (
		value &&
		typeof value === "object" &&
		"result" in (value as Record<string, unknown>) &&
		"executionId" in (value as Record<string, unknown>)
	) {
		return (value as { result: unknown }).result;
	}
	return value;
}
