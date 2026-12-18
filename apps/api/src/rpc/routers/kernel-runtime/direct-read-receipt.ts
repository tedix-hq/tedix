import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	READ_OBSERVATION_META_KEY,
	parseDocsFileObservationReceipt,
} from "@tedix/mcp-shared/read-observation-receipt";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import { errorMessage } from "../kernel/runtime-shared";
import type { McpToolResult } from "./direct-read-mcp";

const DIRECT_READ_STALE_FENCE_MS = 120_000;

export function directReadFenceIsStale(
	createdAt: string,
	now = Date.now(),
): boolean {
	const created = Date.parse(createdAt);
	return (
		Number.isFinite(created) && now - created >= DIRECT_READ_STALE_FENCE_MS
	);
}

export function ownedHomeReadObservation(
	result: McpToolResult,
	owner: {
		organizationId: string;
		conversationId: string;
		requestEventId: string;
		idempotencyKey: string;
		actor: { type: string; id: string };
		appSlug: string;
		toolName: string;
		siteId: unknown;
		path: unknown;
	},
) {
	const meta = asRecord(result._meta);
	const receipt = parseDocsFileObservationReceipt(
		meta?.[READ_OBSERVATION_META_KEY],
	);
	return receipt &&
		owner.appSlug === "tedix-docs" &&
		owner.toolName === "get_docs_file" &&
		receipt.resource.siteId === owner.siteId &&
		receipt.resource.path === owner.path
		? { owner, receipt }
		: null;
}

export function boundedText(value: unknown): string {
	try {
		const text =
			typeof value === "string" ? value : JSON.stringify(value ?? null);
		return text.length > 4_000 ? `${text.slice(0, 3_999)}…` : text;
	} catch {
		return "[unserializable tool result]";
	}
}

export function boundedStructured(value: unknown): unknown | null {
	if (!value || typeof value !== "object") return null;
	try {
		const text = JSON.stringify(value);
		return text.length <= 12_000 ? JSON.parse(text) : null;
	} catch {
		return null;
	}
}

export function unwrapDirectReadToolResult(
	result: McpToolResult,
	toolName: string,
): unknown {
	if (result.isError === true) {
		throw baseErrorConstructors.BAD_GATEWAY({
			message: boundedText(result.content ?? result),
		});
	}
	return unwrapCallToolResult(result, toolName);
}

export function widgetMetadata(
	result: McpToolResult,
	input: {
		appSlug: string;
		toolName: string;
		arguments: Record<string, unknown>;
	},
) {
	const meta = asRecord(result._meta);
	if (!meta) return {};
	const ui = asRecord(meta.ui);
	const resourceUri =
		typeof ui?.resourceUri === "string" ? ui.resourceUri : meta.resourceUri;
	if (typeof resourceUri !== "string") return {};
	const normalized = unwrapCallToolResult(result, input.toolName);
	return {
		mcpWidget: {
			resourceUri,
			toolInput: input.arguments,
			toolResult:
				normalized &&
				typeof normalized === "object" &&
				!Array.isArray(normalized)
					? normalized
					: { result: normalized },
		},
	};
}

type DirectReadErrorKind =
	| "connection_required"
	| "connection_unavailable"
	| "policy"
	| "timeout"
	| "upstream";

export class DirectReadFailure extends Error {
	constructor(
		message: string,
		readonly kind: DirectReadErrorKind,
		readonly retryable: boolean,
		readonly connectProviderId: string | null = null,
	) {
		super(message);
	}
}

export function classifiedDirectReadFailure(error: unknown): DirectReadFailure {
	if (error instanceof DirectReadFailure) return error;
	const message = boundedText(errorMessage(error));
	if (/timeout|timed out|deadline/i.test(message)) {
		return new DirectReadFailure(message, "timeout", true);
	}
	if (/forbidden|not declared read-only|permission|scope/i.test(message)) {
		return new DirectReadFailure(message, "policy", false);
	}
	return new DirectReadFailure(message, "upstream", true);
}

export function messageFromDirectReadEvent(
	event: {
		organizationId: string;
		conversationId: string;
		runId?: string | null;
		messageId?: string | null;
		payload?: unknown;
		createdAt: string;
	},
	role: "user" | "assistant",
): HomeMessage {
	const payload = asRecord(event.payload) ?? {};
	const metadata = asRecord(payload.metadata);
	const author = asRecord(payload.author);
	return {
		id: event.messageId ?? "",
		organizationId: event.organizationId,
		conversationId: event.conversationId,
		...(event.runId ? { runId: event.runId } : {}),
		role,
		status: "completed",
		content: typeof payload.content === "string" ? payload.content : "",
		createdAt: event.createdAt,
		startedAt: event.createdAt,
		completedAt: event.createdAt,
		...(metadata || author
			? { metadata: { ...metadata, ...(author ? { author } : {}) } }
			: {}),
	};
}
